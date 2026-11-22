"""Two Claude processes on one conversation, each in its own folder, write one transcript and one agents folder
(`claude --resume <id>` in one, `claude --continue` where the conversation began): each reads only its own share
(the user, 2026-11-22: "tell them apart by directory")."""
import json
import os
import shutil
import tempfile
import unittest

from ccprobe import sessions, wts
from ccprobe.agents import Split, StepLog, Transcript
from ccprobe import tail
from ccprobe.model import _split_shared, _tr_key
from test_core import Base, result, tool_use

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


class SplitTests(unittest.TestCase):
    def test_nearest_home_owns_an_entry(self):
        s = Split(A, (A, B, "/u"))
        self.assertTrue(s({"cwd": A + "/work/t136"}))
        self.assertFalse(s({"cwd": B}))
        self.assertFalse(s({"cwd": "/u/other"}))         # the home at /u is nearer than none: its own
        self.assertFalse(s({"cwd": A + "x"}))            # a sibling with the same start is not inside A

    def test_no_folder_goes_with_the_entry_before_and_outside_with_its_parent(self):
        s = Split(A, (A, B))
        self.assertTrue(s(at({}, A, uuid="1")))
        self.assertTrue(s({"type": "api-request"}))      # no folder: as the entry before
        self.assertFalse(s(at({}, B, uuid="2")))
        self.assertFalse(s({"type": "ai-title"}))
        self.assertTrue(s(at({}, "/tmp/x", uuid="3", parent="1")))   # outside both homes: its parent's


class SharedTests(Base):
    def test_each_process_reads_its_own_share(self):
        self.w.add(at(tool_use(self.now - 60, "a1", "Bash", {"command": "make"}), A, "1"),
                   at(tool_use(self.now - 30, "b1", "Read", {"file_path": B + "/x"}), B, "2"),
                   at(result(self.now - 29, "b1"), B, "3", "2"),
                   turn_end(self.now - 28, B))
        mine = Transcript(self.path, 1 << 20, keep=Split(A, (A, B)))
        theirs = Transcript(self.path, 1 << 20, keep=Split(B, (A, B)))
        mine.update(), theirs.update()
        self.assertEqual(set(mine.pending), {"a1"})      # alpha's command still runs
        self.assertEqual(theirs.pending, {})
        self.assertEqual(theirs.last_kind, "turn_end")   # beta's turn is over
        self.assertEqual([s["tool"] for s in _steps(self.path, Split(A, (A, B)))], ["Bash"])
        self.assertEqual([s["tool"] for s in _steps(self.path, Split(B, (A, B)))], ["Read"])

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
            line = json.dumps(dict(result(self.now, "b1"), pad="x" * 400, cwd=B + "/x"), separators=(",", ":")).encode()
            d = tail.Tailer(self.path, 1 << 20).decode(line)
        finally:
            tail.MAX_DECODE = old
        self.assertTrue(d["_big"])
        self.assertEqual(d["cwd"], B + "/x")             # so it goes to beta's reader, not whoever wrote last
        self.assertFalse(Split(A, (A, B))(d))

    def test_a_new_sharer_makes_new_readers(self):
        self.assertNotEqual(_tr_key(self.path, (A, (A, B))), _tr_key(self.path, (A, (A, B, "/u/gamma"))))


def _steps(path, keep):
    log = StepLog(path, keep)
    log.read()
    return log.since()["steps"]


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
