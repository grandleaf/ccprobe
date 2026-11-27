"""Two Claude processes on one conversation, each in its own folder, write one transcript and one agents folder
(`claude --resume <id>` in one, `claude --continue` where the conversation began): each reads only its own share
(the user, 2026-11-22: "tell them apart by directory")."""
import json
import os
import shutil
import tempfile
import unittest

from ccprobe import sessions, wts
from ccprobe.agents import Router, Shared, StepLog
from ccprobe import tail
from ccprobe.model import Collector, _split_shared, _tr_key
from test_core import Base, result, text, tool_use

A, B = "/u/ClaudeTasks/alpha", "/u/Projects/beta"


def at(d, cwd, uuid=None, parent=None):
    d = dict(d, cwd=cwd)
    if uuid:
        d["uuid"] = uuid
    if parent:
        d["parentUuid"] = parent
    return d


def turn_end(t, cwd):
    return {"type": "system", "subtype": "turn_duration", "timestamp": tool_use(t, "x", "x", {})["timestamp"], "cwd": cwd}


def mine(home, homes):
    """Whether each entry is the process at `home`'s, as a Router places it."""
    r = Router(homes)
    return lambda d: [h for h, e in r.route(d) if e is d] == [home]


def call(t, cid, base=None):
    d = {"type": "api-request", "id": cid, "timestamp": tool_use(t, "x", "x", {})["timestamp"]}
    if base:
        d["base"] = base
    return d


class RouterTests(unittest.TestCase):
    def test_nearest_home_owns_an_entry(self):
        s = mine(A, (A, B, "/u"))
        self.assertTrue(s({"cwd": A + "/work/t136"}))
        self.assertFalse(s({"cwd": B}))
        self.assertFalse(s({"cwd": "/u/other"}))         # the home at /u is nearer than none: its own
        self.assertFalse(s({"cwd": A + "x"}))            # a sibling with the same start is not inside A

    def test_no_folder_goes_with_the_entry_before_and_outside_with_its_parent(self):
        s = mine(A, (A, B))
        self.assertTrue(s(at({}, A, uuid="1")))
        self.assertTrue(s({"type": "ai-title"}))         # no folder: as the entry before
        self.assertFalse(s(at({}, B, uuid="2")))
        self.assertFalse(s({"type": "ai-title"}))
        self.assertTrue(s(at({}, "/tmp/x", uuid="3", parent="1")))   # outside both homes: its parent's

    def test_nothing_placed_goes_to_nobody(self):
        r = Router((A, B))
        self.assertEqual(r.route({"type": "ai-title"}), [])           # the start of a read: neither's, not both's
        self.assertEqual(r.route(at({}, "/tmp/x", uuid="3", parent="gone")), [])

    def test_a_model_call_is_the_process_whose_reply_it_builds_on(self):
        r = Router((A, B))
        r.route(dict(at({"type": "assistant"}, A, uuid="a1"), requestRef="c1"))
        r.route(at({"type": "user"}, B, uuid="b1"))      # beta wrote last ...
        c2 = call(0, "c2", base="c1")
        self.assertEqual(r.route(c2), [(A, c2)])          # ... but the call follows on alpha's
        c3 = call(0, "c3", base="c2")
        self.assertEqual(r.route(c3), [(A, c3)])          # and the next one on that call

    def test_a_first_model_call_waits_for_its_reply(self):
        r = Router((A, B))
        r.route(at({"type": "user"}, A, uuid="a1"))
        c1 = call(0, "c1")
        self.assertEqual(r.route(c1), [])                 # nothing says whose yet: not the entry before's guess
        reply = dict(at({"type": "assistant"}, B, uuid="b1"), requestRef="c1")
        self.assertEqual(r.route(reply), [(B, c1), (B, reply)])

    def test_a_metadata_batch_is_the_process_its_newest_entry_names(self):
        r = Router((A, B))
        r.route(at({"type": "user"}, A, uuid="a1"))
        r.route(at({"type": "user"}, B, uuid="b1"))
        lp, title = {"type": "last-prompt", "leafUuid": "a1"}, {"type": "ai-title", "aiTitle": "x"}
        self.assertEqual(r.route(lp), [(A, lp)])
        self.assertEqual(r.route(title), [(A, title)])    # the rest of the batch with it


class SharedTests(Base):
    def test_each_process_reads_its_own_share(self):
        self.w.add(at(tool_use(self.now - 60, "a1", "Bash", {"command": "make"}), A, "1"),
                   at(tool_use(self.now - 30, "b1", "Read", {"file_path": B + "/x"}), B, "2"),
                   at(result(self.now - 29, "b1"), B, "3", "2"),
                   turn_end(self.now - 28, B))
        shared = Shared(self.path, 1 << 20, (A, B))
        mine, theirs = shared.part(A), shared.part(B)
        mine.update()                                     # one read gives both their share
        self.assertEqual(set(mine.pending), {"a1"})      # alpha's command still runs
        self.assertEqual(theirs.pending, {})
        self.assertEqual(theirs.last_kind, "turn_end")   # beta's turn is over
        log = StepLog(self.path, (A, B))
        log.read()
        self.assertEqual([s["tool"] for s in log.since(home=A)["steps"]], ["Bash"])
        self.assertEqual([s["tool"] for s in log.since(home=B + "/")["steps"]], ["Read"])

    def test_model_calls_and_titles_go_to_their_own_writer(self):
        self.w.add(dict(at(text(self.now - 60, "on it"), A, "a1"), requestRef="c1"),
                   at(tool_use(self.now - 50, "b1", "Read", {"file_path": B + "/x"}), B, "b2"),
                   call(self.now - 40, "c2", base="c1"),              # alpha thinks, written after beta's entry
                   {"type": "last-prompt", "leafUuid": "b2", "lastPrompt": "x"},
                   {"type": "ai-title", "aiTitle": "Beta's title", "sessionId": "s"})
        shared = Shared(self.path, 1 << 20, (A, B))
        shared.update()
        self.assertAlmostEqual(shared.part(A).last_activity, self.now - 40, delta=1)
        self.assertAlmostEqual(shared.part(B).last_activity, self.now - 50, delta=1)
        self.assertEqual(shared.part(B).title, "Beta's title")
        self.assertIsNone(shared.part(A).title)

    def test_the_collector_reads_a_shared_transcript_once(self):
        self.w.add(at(tool_use(self.now - 60, "a1", "Bash", {"command": "make"}), A, "1"))
        c = Collector()
        homes = (A, B)
        a = c.transcript(self.path, 1 << 20, 1 << 20, (A, homes))
        b = c.transcript(self.path, 1 << 20, 1 << 20, (B, homes))
        self.assertIs(a.shared, b.shared)
        self.assertIs(a.tail, b.tail)
        self.assertEqual(set(a.pending), {"a1"})
        self.assertEqual(b.pending, {})

    def test_only_sharers_in_different_folders_split(self):
        regs = [{"transcript": self.path, "cwd": A}, {"transcript": self.path, "cwd": B + "/"},
                {"transcript": os.path.join(self.dir, "other.jsonl"), "cwd": A}]
        _split_shared(regs)
        self.assertEqual(regs[0]["split"], (A, tuple(sorted((A, B)))))
        self.assertEqual(regs[1]["split"][0], B)
        self.assertNotIn("split", regs[2])
        same = [{"transcript": self.path, "cwd": A}, {"transcript": self.path, "cwd": A}]
        _split_shared(same)
        self.assertNotIn("split", same[0])               # one folder: nothing to tell them apart by

    def test_a_sharer_gone_still_owns_its_entries(self):
        seen = {}
        _split_shared([{"transcript": self.path, "cwd": A}, {"transcript": self.path, "cwd": B}], seen)
        left = [{"transcript": self.path, "cwd": A}]      # beta's process has exited: its registration is gone
        _split_shared(left, seen)
        self.assertEqual(left[0]["split"], (A, tuple(sorted((A, B)))))
        _split_shared([], seen)                           # nobody on it now: forgotten
        self.assertEqual(seen, {})


    def test_a_line_too_big_to_decode_keeps_its_folder(self):
        old, tail.MAX_DECODE = tail.MAX_DECODE, 200     # a tool result with pictures, past what is decoded
        try:
            line = json.dumps(dict(result(self.now, "b1"), pad="x" * 400, cwd=B + "/x", uuid="u9"),
                              separators=(",", ":")).encode()
            d = tail.Tailer(self.path, 1 << 20).decode(line)
        finally:
            tail.MAX_DECODE = old
        self.assertTrue(d["_big"])
        self.assertEqual(d["cwd"], B + "/x")             # so it goes to beta's reader, not whoever wrote last
        self.assertEqual(d["uuid"], "u9")                # and places its children
        self.assertFalse(mine(A, (A, B))(d))

    def test_the_reader_keeps_what_places_a_model_call_and_a_batch(self):
        t = tail.Tailer(self.path, 1 << 20)
        c = t.decode(b'{"type":"api-request","sessionId":"s","id":"c2","timestamp":"2026-11-22T20:52:15.138Z",'
                     b'"params":{"model":"m"},"base":"c1"}')
        self.assertEqual((c["id"], c["base"]), ("c2", "c1"))
        lp = t.decode(b'{"type":"last-prompt","lastPrompt":"say \\"leafUuid\\":\\"no\\"","leafUuid":"b2","sessionId":"s"}')
        self.assertEqual(lp, {"type": "last-prompt", "leafUuid": "b2"})

    def test_a_new_sharer_makes_new_readers(self):
        self.assertNotEqual(_tr_key(self.path, (A, (A, B))), _tr_key(self.path, (A, (A, B, "/u/gamma"))))


class OwnSessionFileTests(unittest.TestCase):
    """queue.py names a later process's file <id>@<pid>; ccprobe reads each process's own."""

    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp())   # read_session reads only inside the real project path
        os.makedirs(os.path.join(self.root, wts.SESSIONS))
        wts._proc_cache.clear()
        self.claude, self.old_claude = tempfile.mkdtemp(), sessions.CLAUDE   # Claude Code's registry, as queue.py reads it
        os.makedirs(os.path.join(self.claude, "sessions"))
        sessions.CLAUDE = self.claude

    def tearDown(self):
        sessions.CLAUDE = self.old_claude
        shutil.rmtree(self.root)
        shutil.rmtree(self.claude)

    def register(self, pid, sid):
        with open(os.path.join(self.claude, "sessions", f"{pid}.json"), "w") as f:
            json.dump({"pid": pid, "sessionId": sid, "cwd": self.root}, f)

    def put(self, sid, d):
        with open(wts.session_file(self.root, sid), "w") as f:
            json.dump(d, f)

    def test_each_process_its_own_limits(self):
        me = os.getpid()                                  # alive: the plain file's holder
        self.register(me, "c1")
        self.put("c1", {"pid": me, "limits": {"HP": 3}})
        self.put(f"c1@{me + 100000}", {"pid": me + 100000, "limits": {"HP": 5}})
        self.assertEqual(wts.read_own(self.root, "c1", me)["limits"]["HP"], 3)
        self.assertEqual(wts.read_own(self.root, "c1", me + 100000)["limits"]["HP"], 5)
        self.assertEqual(wts.read_own(self.root, "c1", me + 200000), {})   # the plain file is another live one's

    def test_a_dead_holder_leaves_the_plain_file(self):
        self.put("c2", {"pid": 999999, "limits": {"HP": 2}})
        self.assertEqual(wts.read_own(self.root, "c2", 4242)["limits"]["HP"], 2)

    def test_a_holder_on_another_conversation_leaves_the_plain_file(self):
        me = os.getpid()                                  # alive, but /clear moved it on (queue.py's own_session)
        self.register(me, "c9")
        self.put("c3", {"pid": me, "limits": {"HP": 4}})
        self.assertEqual(wts.read_own(self.root, "c3", me + 100000)["limits"]["HP"], 4)


if __name__ == "__main__":
    unittest.main()
