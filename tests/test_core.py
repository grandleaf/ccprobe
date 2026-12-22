"""Unit tests on synthetic transcripts: python3 -m unittest discover -s tests"""
import json
import os
import shutil
import tempfile
import time
import unittest

from ccprobe import alerts
from ccprobe.agents import Transcript, agent_state, lead_state, is_watch
from ccprobe.model import _anchor, _holder, _holds, _label_of_meta, _review_state, _role_of_meta, _task_of_meta, _unique_ids
from ccprobe.redact import clip, redact
from ccprobe.tail import Tailer


def iso(t):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t))


class Writer:
    """Appends JSONL entries to a temp transcript."""

    def __init__(self, path):
        self.path = path
        open(path, "w").close()

    def add(self, *entries):
        with open(self.path, "a") as f:
            for e in entries:
                f.write(json.dumps(e, separators=(",", ":")) + "\n")


def tool_use(t, tid, name, inp, stop=None):
    return {"type": "assistant", "timestamp": iso(t), "message": {"model": "claude-opus-5-5", "stop_reason": stop,
            "usage": {"input_tokens": 10, "cache_read_input_tokens": 1000},
            "content": [{"type": "tool_use", "id": tid, "name": name, "input": inp}]}}


def text(t, s, stop=None):
    return {"type": "assistant", "timestamp": iso(t), "message": {"stop_reason": stop, "content": [{"type": "text", "text": s}]}}


def result(t, tid, err=False, extra=None):
    d = {"type": "user", "timestamp": iso(t), "message": {"content": [{"type": "tool_result", "tool_use_id": tid, "is_error": err, "content": "ok"}]}}
    if extra:
        d["toolUseResult"] = extra
    return d


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.path = os.path.join(self.dir, "t.jsonl")
        self.w = Writer(self.path)
        self.now = time.time()

    def tearDown(self):
        shutil.rmtree(self.dir)

    def tr(self):
        t = Transcript(self.path, 1 << 20)
        t.update()
        return t


class TailerTests(Base):
    def test_partial_line_waits_for_its_end(self):
        tl = Tailer(self.path, 1 << 20)
        with open(self.path, "a") as f:
            f.write('{"type":"user","a":1}\n{"type":"us')
        self.assertEqual(len(tl.read()), 1)
        with open(self.path, "a") as f:
            f.write('er","a":2}\n')
        got = tl.read()
        self.assertEqual(got[0]["a"], 2)

    def test_truncation_restarts(self):
        tl = Tailer(self.path, 1 << 20)
        self.w.add({"type": "user", "a": 1}, {"type": "user", "a": 2})
        self.assertEqual(len(tl.read()), 2)
        Writer(self.path).add({"type": "user", "a": 3})
        self.assertEqual([d["a"] for d in tl.read()], [3])

    def test_backfill_drops_the_first_partial_line(self):
        self.w.add(*[{"type": "user", "pad": "x" * 100, "i": i} for i in range(50)])
        got = Tailer(self.path, 1000).read()
        self.assertTrue(0 < len(got) < 50)
        self.assertEqual(got[-1]["i"], 49)

    def test_skipped_types_and_api_request(self):
        with open(self.path, "w") as f:
            f.write('{"type":"api-request-blob","x":1}\n{"type":"api-request","timestamp":"2026-10-22T10:00:00.000Z"}\n')
        got = Tailer(self.path, 1 << 20).read()
        self.assertEqual([d["type"] for d in got], ["api-request"])


class StateTests(Base):
    def test_handback_result_is_not_news(self):  # audit B1
        t = self.now - 400
        self.w.add(tool_use(t, "h1", "SubagentHandback", {"message": "done"}), result(t + 1, "h1"))
        st = agent_state(self.tr(), self.now, row_open=True)
        self.assertEqual((st["key"], st["sub"]), ("ended", "waiting"))

    def test_a_call_beside_the_handback_answers_after_it(self):
        # one message: write the state file, then hand back; the write's result lands after the hand-back
        t = self.now - 1600
        self.w.add(tool_use(t, "b1", "Bash", {"command": "echo done > state"}), tool_use(t + 15, "h1", "SubagentHandback", {"message": "done"}),
                   result(t + 16, "b1"), result(t + 16, "h1"))
        st = agent_state(self.tr(), self.now, row_open=False)
        self.assertEqual((st["key"], st["sub"]), ("ended", "done"))      # not "stuck? silent 26m"
        # a new call after it is new work again
        self.w.add(tool_use(self.now - 10, "b2", "Read", {"file_path": "a"}), result(self.now - 9, "b2"))
        self.assertEqual(agent_state(self.tr(), self.now)["key"], "thinking")

    def test_midturn_text_is_not_an_end(self):  # audit B1
        self.w.add(text(self.now - 5, "Let me check."))
        self.assertEqual(agent_state(self.tr(), self.now)["key"], "thinking")
        self.w.add(text(self.now - 1, "All done.", stop="end_turn"))
        tr = self.tr()
        self.assertEqual(agent_state(tr, self.now)["key"], "ended")

    def test_pending_tool_runs_then_clears(self):
        self.w.add(tool_use(self.now - 70, "b1", "Bash", {"command": "make"}))
        tr = self.tr()
        self.assertEqual(agent_state(tr, self.now)["key"], "running")
        self.w.add(result(self.now - 1, "b1"))
        tr.update()
        self.assertEqual(agent_state(tr, self.now)["key"], "thinking")

    def test_lead_running_bash(self):   # lead_state reads a pending Bash call with no lock names (a whole session failed)
        self.w.add(tool_use(self.now - 70, "b1", "Bash", {"command": "make"}))
        self.assertEqual(lead_state(self.tr(), {"alive": True, "status": "busy"}, self.now)["key"], "running")

    def test_quiet_ladder(self):
        self.w.add(result(self.now - 2000, "x"), tool_use(self.now - 900, "b1", "Read", {"file_path": "a"}), result(self.now - 899, "b1"))
        self.assertEqual(agent_state(self.tr(), self.now)["key"], "stuck")

    def test_api_request_counts_as_activity(self):
        self.w.add(tool_use(self.now - 900, "b1", "Read", {"file_path": "a"}), result(self.now - 899, "b1"),
                   {"type": "api-request", "timestamp": iso(self.now - 30)})
        st = agent_state(self.tr(), self.now)
        self.assertEqual((st["key"], st["label"]), ("thinking", "thinking"))

    def test_lock_loop_waits_unless_holder(self):  # audit M1
        cmd = "until mkdir .autopilot/app.lock 2>/dev/null; do sleep 30; done; echo \"art-advisor round0 $(date)\" > .autopilot/app.lock/who; capture"
        self.w.add(tool_use(self.now - 60, "b1", "Bash", {"command": cmd}))
        tr = self.tr()
        self.assertEqual(agent_state(tr, self.now, lock_names=("app.lock",))["key"], "waiting_window")
        self.assertEqual(agent_state(tr, self.now, lock_names=("app.lock",), is_holder=True)["key"], "running")
        self.assertEqual(list(tr.who_writes)[-1][1], "art-advisor round0")

    def test_background_job_cleared_by_origin_entry(self):  # audit B2
        self.w.add(tool_use(self.now - 50, "toolu_bg1", "Bash", {"command": "sleep 99", "run_in_background": True}),
                   result(self.now - 49, "toolu_bg1"), tool_use(self.now - 40, "h", "SubagentHandback", {"message": "x"}))
        tr = self.tr()
        self.assertEqual(agent_state(tr, self.now)["key"], "ended_bg")
        self.w.add({"type": "user", "timestamp": iso(self.now - 5), "origin": {"kind": "task-notification"},
                    "message": {"content": "<task-notification><tool-use-id>toolu_bg1</tool-use-id></task-notification>"}})
        tr.update()
        self.assertFalse(tr.bg_pending)

    def test_peer_message_received(self):
        self.w.add({"type": "user", "timestamp": iso(self.now - 5), "message": {"content": "hi"},
                    "origin": {"kind": "peer", "from": "worker", "senderTaskId": "abc", "handback": True}})
        tr = self.tr()
        self.assertEqual(tr.received[-1]["sender"], "abc")
        self.assertTrue(tr.received[-1]["handback"])

    def test_sendmessage_resolves_revived_id(self):  # audit M5
        self.w.add(tool_use(self.now - 5, "s1", "SendMessage", {"to": "worker", "summary": "go"}),
                   result(self.now - 4, "s1", extra={"resumedAgentId": "a1c2d"}))
        self.assertEqual(self.tr().messages[-1]["to_id"], "a1c2d")

    def test_lead_waits_for_user_after_turn_end(self):  # audit B3
        self.w.add(text(self.now - 300, "Here it is.", stop="end_turn"),
                   {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 299)})
        st = lead_state(self.tr(), {"alive": True, "status": "busy"}, self.now)
        self.assertEqual(st["key"], "idle")

    def test_a_lead_whose_build_runs_after_its_turn_is_at_work(self):   # the user, 2026-11-28: "the lead is busy, but the status shows idle"
        self.w.add(tool_use(self.now - 120, "toolu_bg1", "Bash", {"command": "WHO=lead tools/build.sh /tmp/b.log", "run_in_background": True}),
                   result(self.now - 119, "toolu_bg1"), text(self.now - 110, "The build is running.", stop="end_turn"),
                   {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 109)})
        reg = {"alive": True, "status": "shell", "startedAt": (self.now - 3600) * 1000}
        st = lead_state(self.tr(), reg, self.now)
        self.assertEqual((st["key"], st["label"]), ("ended_bg", "waiting on build · 2m"))
        resumed = dict(reg, startedAt=(self.now - 60) * 1000)       # a --resume since: that job died with the old process
        self.assertEqual(lead_state(self.tr(), resumed, self.now)["key"], "idle")
        self.w.add({"type": "user", "timestamp": iso(self.now - 5), "origin": {"kind": "task-notification"},
                    "message": {"content": "<task-notification><tool-use-id>toolu_bg1</tool-use-id></task-notification>"}},
                   text(self.now - 3, "Built.", stop="end_turn"), {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 2)})
        self.assertEqual(lead_state(self.tr(), reg, self.now)["key"], "idle")   # its end noticed: idle again

    def test_a_lead_with_only_a_watcher_running_is_idle(self):   # the user, 2026-12-10: "only run a script to montior the weekly usage"
        self.w.add(tool_use(self.now - 7200, "toolu_w1", "Bash", {"command": "cd ~/p; .autopilot/usage_watch.sh", "run_in_background": True,
                                                                  "description": "Run the usage watcher (exits at week 90% or Fable 99%)"}),
                   result(self.now - 7199, "toolu_w1"), text(self.now - 7190, "Watching.", stop="end_turn"),
                   {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 7189)})
        reg = {"alive": True, "status": "shell", "startedAt": (self.now - 9000) * 1000}
        st = lead_state(self.tr(), reg, self.now)
        self.assertEqual((st["key"], st["label"]), ("idle", "idle"))
        self.assertIn("usage watcher", st["detail"])
        # a build started beside it is work again
        self.w.add(tool_use(self.now - 60, "toolu_b2", "Bash", {"command": "tools/build.sh", "run_in_background": True}),
                   result(self.now - 59, "toolu_b2"), text(self.now - 50, "Building.", stop="end_turn"),
                   {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 49)})
        self.assertEqual(lead_state(self.tr(), reg, self.now)["key"], "ended_bg")
        for cmd, desc, want in (("scratchpad/fable_watch.sh", "", True), ("x", "Watch the weekly usage meters in the background", True),
                                ("x", "Monitor the deploy", True), ("tools/build.sh", "Build the app", False),
                                ("x", "Run the stopwatch tests", False), ("npm test", "", False),
                                ("cd ~/src/monitoring && make", "Build the app", False)):
            self.assertEqual(is_watch(cmd, desc), want, (cmd, desc))

    def test_a_shell_session_reads_idle(self):   # the user, 2026-11-19: Claude Code's "shell" showed a cyan dot, not idle
        self.w.add(text(self.now - 300, "Here it is.", stop="end_turn"),
                   {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 299)})
        shell = {"alive": True, "status": "shell", "statusUpdatedAt": (self.now - 299) * 1000}
        self.assertEqual(lead_state(self.tr(), shell, self.now)["key"], "idle")
        self.assertEqual(lead_state(None, shell, self.now)["label"], "idle")
        self.w.add(tool_use(self.now - 70, "b1", "Bash", {"command": "make"}))     # at work in a tool: the transcript says so
        self.assertEqual(lead_state(self.tr(), shell, self.now)["key"], "running")

    def test_lead_waits_for_user_only_on_a_question(self):
        self.w.add(tool_use(self.now - 300, "toolu_q1", "AskUserQuestion", {"questions": []}))
        st = lead_state(self.tr(), {"alive": True, "status": "busy"}, self.now)
        self.assertEqual((st["key"], st["detail"]), ("waiting_user", "a question for you"))

    def test_registry_waiting_is_waiting_for_you(self):   # a permission prompt leaves nothing in the transcript but a pending call
        self.w.add(tool_use(self.now - 20, "toolu_b1", "Bash", {"command": "ls"}))
        st = lead_state(self.tr(), {"alive": True, "status": "waiting", "waitingFor": "input needed",
                                    "statusUpdatedAt": (self.now - 19) * 1000}, self.now)
        self.assertEqual((st["key"], st["detail"], st["since"]), ("waiting_user", "an approval or answer in its terminal", self.now - 19))

    def test_registry_idle_wins_over_an_unanswered_prompt(self):
        self.w.add({"type": "user", "timestamp": iso(self.now - 900), "message": {"content": "exit"}})
        tr = self.tr()
        self.assertEqual(lead_state(tr, {"alive": True, "status": "idle", "statusUpdatedAt": (self.now - 890) * 1000}, self.now)["key"], "idle")
        self.assertEqual(lead_state(tr, {"alive": True, "status": "busy", "statusUpdatedAt": (self.now - 890) * 1000}, self.now)["key"], "stuck")

    def test_a_notice_filed_after_the_turn_is_no_prompt(self):   # the user, 2026-12-21: idle, but the hex still moved
        self.w.add(text(self.now - 600, "It matches.", stop="end_turn"),
                   {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 599)},
                   {"type": "user", "timestamp": iso(self.now - 599), "message": {"content": "<task-notification>done</task-notification>"}})
        tr = self.tr()
        self.assertEqual(lead_state(tr, {"alive": True, "status": "shell", "statusUpdatedAt": (self.now - 599) * 1000}, self.now)["key"], "idle")
        self.assertNotEqual(lead_state(tr, {"alive": True, "status": "busy", "statusUpdatedAt": (self.now - 599) * 1000}, self.now)["key"], "idle")

    def test_a_build_still_running_shows_after_a_late_notice(self):   # the notice of another job, filed after the turn, hid it
        self.w.add(tool_use(self.now - 300, "toolu_b1", "Bash", {"command": "tools/build.sh", "run_in_background": True}),
                   result(self.now - 299, "toolu_b1"), text(self.now - 290, "Building.", stop="end_turn"),
                   {"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 289)},
                   {"type": "user", "timestamp": iso(self.now - 200), "origin": {"kind": "task-notification"},
                    "message": {"content": "<task-notification><tool-use-id>toolu_x</tool-use-id></task-notification>"}})
        reg = {"alive": True, "status": "shell", "startedAt": (self.now - 3600) * 1000, "statusUpdatedAt": (self.now - 199) * 1000}
        self.assertEqual(lead_state(self.tr(), reg, self.now)["key"], "ended_bg")
        self.assertEqual(lead_state(self.tr(), dict(reg, status="idle"), self.now)["key"], "ended_bg")
        resumed = dict(reg, startedAt=(self.now - 250) * 1000)      # that build died with the old process: idle
        self.assertEqual(lead_state(self.tr(), resumed, self.now)["key"], "idle")

    def test_a_silent_agent_marked_finished_is_over(self):   # 2026-12-21: "stuck? silent 2h 18m", yet no such task ran
        from ccprobe.model import _cut_off
        self.w.add({"type": "user", "timestamp": iso(self.now - 8000), "message": {"content": "a background job is done"}})
        st = agent_state(self.tr(), self.now)
        self.assertEqual(st["key"], "stuck")
        self.assertEqual(_cut_off(st, {}), st)                      # no mark: really stuck, and says so
        over = _cut_off(st, {"finished": True})
        self.assertEqual((over["key"], over["sub"], over["since"]), ("ended", "done", st["since"]))
        self.assertEqual(_cut_off(st, {"stoppedByUser": True})["sub"], "stopped")
        self.w.add(tool_use(self.now - 20, "b9", "Bash", {"command": "make"}))   # revived and at work: never hidden
        live = agent_state(self.tr(), self.now)
        self.assertEqual(_cut_off(live, {"finished": True}), live)
        self.assertEqual(live["key"], "running")

    def test_a_hung_reply_says_so(self):   # the user, 2026-11-14: "stuck? silent 25m" read as maybe busy; it was a hung request
        self.w.add({"type": "user", "timestamp": iso(self.now - 1560), "message": {"content": "explain 321"}},
                   {"type": "api-request", "timestamp": iso(self.now - 1560)})
        st = lead_state(self.tr(), {"alive": True, "status": "busy", "statusUpdatedAt": (self.now - 2000) * 1000}, self.now)
        at = time.strftime("%H:%M", time.localtime(self.now - 1560))
        self.assertEqual((st["key"], st["label"], st["long"]), ("stuck", "no reply · 26m", f"no reply to your {at} message · 26m"))
        al = alerts.compute([{"id": "L", "project": "demo", "lead": {"state": st}, "agents": []}], self.now, alerts.Memory())
        self.assertEqual(al[0]["title"], f"demo lead: no reply to your {at} message · 26m")
        self.assertIn("Esc", al[0]["detail"])
        self.assertEqual(al[0]["sig"], f"demo lead: no reply to your {at} message")   # the running time stays out
        self.w.add({"type": "user", "timestamp": iso(self.now - 1500), "origin": {"kind": "human"}, "message": {"content": "and 322?"}})
        st = lead_state(self.tr(), {"alive": True, "status": "busy"}, self.now + 100)      # a prompt as Claude Code marks one now
        self.assertEqual(st["long"], f"no reply to your {time.strftime('%H:%M', time.localtime(self.now - 1500))} message · 26m")

    def test_a_request_that_failed_for_good_stops_the_agent(self):   # the user, 2026-11-15: helpers at the weekly limit read "stuck?"
        lim = {"type": "assistant", "timestamp": iso(self.now - 1000), "isApiErrorMessage": True, "error": "rate_limit",
               "apiErrorStatus": 429, "apiErrorParams": {"rate_limit_info": {"status": "rejected", "rateLimitType": "seven_day"}},
               "message": {"role": "assistant", "model": "<synthetic>", "stop_reason": "stop_sequence",
                           "content": [{"type": "text", "text": "You've hit your weekly limit · resets Nov 19 at 7am"}]}}
        self.w.add(tool_use(self.now - 1010, "toolu_r1", "Read", {"file_path": "/x"}), result(self.now - 1009, "toolu_r1"),
                   {"type": "api-request", "timestamp": iso(self.now - 1009)}, lim)
        st = agent_state(self.tr(), self.now)
        self.assertEqual((st["key"], st["sub"], st["label"], st["api_error"]), ("ended", "stopped", "stopped: weekly limit", "weekly limit"))
        self.assertIn("weekly limit", st["detail"])
        self.assertEqual(lead_state(self.tr(), {"alive": True, "status": "busy"}, self.now)["key"], "idle")   # a lead: its turn is over
        self.assertNotEqual(self.tr().model, "<synthetic>")
        # a lead's transcript ends the turn right after (turn_duration): the error still says why
        lead_tr = self.tr()
        lead_tr.apply({"type": "system", "subtype": "turn_duration", "timestamp": iso(self.now - 999)})
        self.assertIn("weekly limit", lead_state(lead_tr, {"alive": True, "status": "busy"}, self.now)["detail"])
        # a row in progress whose agent stopped so: one alert that says why, not "stuck? silent"
        a = {"id": "w1", "label": "HP 5", "state": st, "qstate": []}
        w = {"root": "/r", "groups": {"HP": [{"n": 5, "kind": "active", "agent": "w1", "title": "t", "status": "in progress"}]}}
        al = alerts.compute([{"id": "S", "project": "demo", "lead": {}, "agents": [a], "wts": w}], self.now, alerts.Memory())
        self.assertEqual([x["title"] for x in al], ["Row 5 says in progress, but HP 5 stopped: weekly limit"])
        # another error: its status; a later reply puts it back to work
        self.w.add(dict(lim, timestamp=iso(self.now - 900), error="overloaded", apiErrorStatus=529, apiErrorParams={}))
        self.assertEqual(agent_state(self.tr(), self.now)["label"], "stopped: API error 529")
        self.w.add(tool_use(self.now - 10, "toolu_r2", "Read", {"file_path": "/y"}))
        self.assertEqual(agent_state(self.tr(), self.now)["key"], "running")

    def test_idle_compaction_is_not_a_prompt(self):
        self.w.add(text(self.now - 1900, "Done.", stop="end_turn"),
                   {"type": "system", "subtype": "compact_boundary", "timestamp": iso(self.now - 1800), "compactMetadata": {"trigger": "auto"}},
                   {"type": "user", "timestamp": iso(self.now - 1800), "isCompactSummary": True, "isVisibleInTranscriptOnly": True,
                    "message": {"role": "user", "content": "This session is being continued from a previous conversation…"}})
        st = lead_state(self.tr(), {"alive": True, "status": "idle"}, self.now)
        self.assertEqual(st["key"], "idle")

    def test_local_command_output_returns_to_the_user(self):
        self.w.add({"type": "user", "timestamp": iso(self.now - 1200), "message": {"content": "<command-name>/model</command-name>"}},
                   {"type": "user", "timestamp": iso(self.now - 1199), "message": {"content": "<local-command-stdout>Set model to Opus</local-command-stdout>"}})
        st = lead_state(self.tr(), {"alive": True, "status": "idle"}, self.now)
        self.assertEqual(st["key"], "idle")

    def test_taskstop_recorded_unless_it_failed(self):
        self.w.add(tool_use(self.now - 60, "toolu_s1", "TaskStop", {"task_id": "agent123"}), result(self.now - 59, "toolu_s1"),
                   tool_use(self.now - 30, "toolu_s2", "TaskStop", {"task_id": "agent456"}), result(self.now - 29, "toolu_s2", err=True))
        tr = self.tr()
        self.assertIn("agent123", tr.stops)
        self.assertNotIn("agent456", tr.stops)

    def test_usage_limit_state(self):
        self.w.add({"type": "system", "subtype": "informational", "timestamp": iso(self.now - 100),
                    "content": "Usage limit reached · continuing automatically at 8am"})
        tr = self.tr()
        self.assertIsNotNone(tr.limit)
        self.w.add({"type": "system", "subtype": "informational", "timestamp": iso(self.now - 10), "content": "Usage limit reset · continuing"})
        tr.update()
        self.assertIsNone(tr.limit)


class HolderTests(Base):
    def test_holds_names_the_slot(self):
        self.assertEqual(_holds([0], 1), "holds the window")
        self.assertEqual(_holds([1], 2), "holds win1")
        self.assertEqual(_holds([0, 1], 2), "holds both windows")

    def test_holder_by_who_write_then_name(self):
        cmd = 'until mkdir x/app.lock; do sleep 5; done; echo "art-advisor round1 captures $(date)" > x/app.lock/who'
        self.w.add(tool_use(self.now - 30, "b1", "Bash", {"command": cmd}))
        tr = self.tr()
        self.assertEqual(_holder("art-advisor round1 captures Thu Oct 22", None, {"adv": tr}, {}, {}), "adv")
        self.assertEqual(_holder("worker capture Thu", None, {"w1": Transcript(self.path, 1)}, {}, {"worker": "w1"}), "w1")
        # a fresh worker per task (hp<N>): "worker …" means the current one, not an old agent named worker
        trs = {"old": Transcript(self.path, 1), "hp129": Transcript(self.path, 1)}
        self.assertEqual(_holder("worker capture Thu", None, trs, {}, {"worker": "old"}, "hp129"), "hp129")
        self.assertEqual(_holder("lead build+show 152", None, {}, {}, {}), "lead")
        self.assertEqual(_holder("MP 111 build + captures", None, {"m": tr}, {"m": 111}, {}), "m")
        self.assertEqual(_holder("hp183c capture 22:09 pid=1", None, {"c": tr}, {}, {"hp183c": "c"}), "c")   # unnamed, described "hp183c: …"
        self.assertEqual(_holder("hp183c capture 22:09 pid=1", None, {"c": tr}, {"c": 183}, {}), "c")        # else by its row


class RedactTests(unittest.TestCase):
    def test_secrets(self):
        for s in ["sk-ant-api03-abcdefghijk", "ghp_" + "a" * 30, "GITHUB_TOKEN=abcdef123", "password=hunter22", "Bearer abcdefghijklmnopq"]:
            self.assertNotIn(s.split("=")[-1].split()[-1], redact(s), s)
        self.assertEqual(redact("plain words"), "plain words")

    def test_clip_word_boundary(self):
        self.assertEqual(clip("the quick brown fox jumps", 13), "the quick…")


def agent(aid, key, since=0, **kw):
    d = {"id": aid, "label": aid, "ctx": 0, "ctx_max": 1, "finished": False, "parent": "lead", "group": None, "role": "helper",
         "state": {"key": key, "label": key, "since": since}, "qstate": []}
    d.update(kw)
    return d


def session(agents, rows, msgs=(), window=None, lead_key="waiting_user", state_file="running 153", caf=True, modes=None):
    return {"id": "s", "project": "p", "lead": {"state": {"key": lead_key}}, "agents": agents, "messages": list(msgs),
            "wts": {"root": "/r", "error": None, "state_file": state_file, "caffeinate": caf, "app": "App", "app_running": False,
                    "modes": modes or {"MP": "desk", "LP": "desk"}, "window": window or {"held": False, "waiters": []},
                    "groups": {"HP": rows, "MP": [], "LP": []}}}


class AnchorTests(unittest.TestCase):
    @staticmethod
    def send(t, a, b):
        return {"t": t, "from": a, "to": b, "kind": "send"}

    def test_a_handover_moves_the_helper_to_the_successor(self):
        # adv319 on 2026-11-13: four messages with hp319, which handed task 319 to hp319b and finished
        adv = agent("adv", "ended")
        by_id = {x["id"]: x for x in (adv, agent("w1", "ended", role="worker", finished=True), agent("w2", "thinking", role="worker"))}
        msgs = [self.send(100, "adv", "w1"), self.send(200, "w1", "adv"), self.send(300, "adv", "w1"), self.send(310, "adv", "w1"),
                self.send(400, "lead", "adv")]
        self.assertEqual(_anchor(adv, msgs, by_id), "w1")      # only the old worker has talked to it: it stays there
        msgs.append(self.send(410, "adv", "w2"))
        self.assertEqual(_anchor(adv, msgs, by_id), "w2")      # the successor's first message takes it (it was 27 minutes)
        msgs += [self.send(t, "w2", "adv") for t in (420, 430, 440)]
        self.assertEqual(_anchor(adv, msgs, by_id), "w2")      # and a tie with the old one, 4 to 4, stays there too

    def test_ties_go_to_the_latest_and_none_to_the_parent(self):
        adv = agent("adv", "thinking")
        by_id = {x["id"]: x for x in (adv, agent("x", "thinking"), agent("y", "thinking"))}
        msgs = [self.send(100, "adv", "x"), self.send(200, "adv", "y")]
        self.assertEqual(_anchor(adv, msgs, by_id), "y")
        self.assertEqual(_anchor(adv, msgs + [self.send(300, "x", "adv")], by_id), "x")             # most messages first
        self.assertEqual(_anchor(adv, [self.send(100, "adv", "gone")], by_id), "gone")             # an agent no longer listed, alone
        self.assertEqual(_anchor(adv, [self.send(100, "adv", "gone"), self.send(50, "adv", "x")], by_id), "x")
        self.assertIsNone(_anchor(adv, [self.send(100, "adv", "lead")], by_id))                     # the lead is never one
        self.assertEqual(_anchor(dict(adv, parent="w"), [], by_id), "w")


class AgTests(unittest.TestCase):
    """AG (2026-11-14): the lead's own agents, each on a row of the AG table, tied to it by the name ag<N>."""
    rows = {3: {"group": "AG"}, 4: {"group": "MP"}}

    def test_an_ag_agent_takes_its_row(self):
        meta = {"name": "ag3", "description": "AG 3: Idle placeholder"}
        self.assertEqual((_role_of_meta(meta, self.rows), _label_of_meta(meta, self.rows, "x"), _task_of_meta(meta, self.rows, True)),
                         ("ag", "AG 3", 3))
        self.assertEqual(_task_of_meta({"description": "AG 3: Idle placeholder"}, self.rows, True), 3)   # unnamed: by its description

    def test_an_unfiled_agent_stays_a_helper(self):
        self.assertEqual(_role_of_meta({"name": "idle1"}, self.rows), "helper")
        self.assertEqual(_role_of_meta({"name": "ag9"}, self.rows), "helper")       # no row 9: not filed


class UniqueIdTests(unittest.TestCase):
    def test_two_processes_on_one_conversation_get_an_id_each(self):   # the user, 2026-11-19: two cards lit at once
        regs = [{"pid": 89396, "sessionId": "a2d4", "startedAt": 200}, {"pid": 15349, "sessionId": "a2d4", "startedAt": 100},
                {"pid": 7, "sessionId": "b8aa", "startedAt": 50}, {"pid": 8, "startedAt": 60}]
        self.assertEqual([s["uid"] for s in _unique_ids(regs)], ["a2d4@89396", "a2d4", "b8aa", "8"])

    def test_a_later_process_keeps_its_id_when_the_first_goes(self):
        regs = [{"pid": 89396, "sessionId": "a2d4", "startedAt": 200}]
        self.assertEqual(_unique_ids(regs, {89396: "a2d4@89396", 15349: "a2d4"})[0]["uid"], "a2d4@89396")
        self.assertEqual(_unique_ids([{"pid": 5, "sessionId": "c1", "startedAt": 9}], {5: "a2d4"})[0]["uid"], "c1")   # resumed another


class ReviewTests(unittest.TestCase):
    """A done row the lead has not reviewed keeps its agents up, waiting for that review (2026-11-18)."""
    todo = {"kind": "done", "status": "🔍 to review 22:50"}

    def test_an_unreviewed_row_keeps_its_agent_up(self):
        for key in ("ended", "ended_bg", "unknown"):
            st = _review_state({"key": key, "since": 5}, self.todo, 389, False)
            self.assertEqual((st["key"], st["label"], st["since"]), ("review", "waiting for the lead's review", 5))

    def test_reviewed_or_open_rows_and_other_agents_keep_their_state(self):
        st = {"key": "ended", "since": 5}
        self.assertIsNone(_review_state(st, {"kind": "done", "status": "✅ done 22:50"}, 389, False))          # reviewed
        self.assertIsNone(_review_state(st, {"kind": "done", "status": "✅ done 22:50 · small fix owed"}, 389, False))
        self.assertIsNone(_review_state(st, {"kind": "closed", "status": "✅ done"}, 389, False))               # accepted
        self.assertIsNone(_review_state(st, {"kind": "active", "status": "⏩ in progress 21:00"}, 389, False))
        self.assertIsNone(_review_state(st, None, None, False))
        self.assertIsNone(_review_state(st, self.todo, 389, True))                                             # an earlier agent
        self.assertIsNone(_review_state({"key": "running", "since": 5}, self.todo, 389, False))                # still at work
        self.assertIsNone(_review_state({"key": "ended", "sub": "stopped", "since": 5}, self.todo, 389, False))
        self.assertIsNone(_review_state({"key": "ended", "api_error": "weekly limit", "since": 5}, self.todo, 389, False))
        self.assertIsNone(_review_state(st, {"kind": "done", "status": "✅ sent to review board 22:50"}, 389, False))   # words, not the mark

    def test_a_review_mark_after_the_head(self):
        self.assertEqual(_review_state({"key": "ended", "since": 5}, {"kind": "done", "status": "🔍 merged 22:50 · to review"}, 389, False)["key"], "review")


class AlertTests(unittest.TestCase):
    def keys(self, s, now=None):
        return {a["key"].split(":")[0] for a in alerts.compute([s], now or time.time(), alerts.Memory())}

    def test_a_waiting_worker_is_not_orphaned(self):  # audit M2; waiting for a message is normal (the user's call)
        now = time.time()
        rows = [{"n": 153, "kind": "active", "status": "in progress", "title": "t", "agent": "w"}]
        s = session([agent("w", "ended", now - 1200, role="worker"), agent("adv", "running", now - 5, role="helper")], rows,
                    msgs=[{"t": now - 900, "from": "w", "to": "adv", "kind": "send"}])
        self.assertNotIn("orphan-row", self.keys(s, now))
        s = session([agent("w", "ended", now - 7200, role="worker")], rows)
        self.assertNotIn("orphan-row", self.keys(s, now))
        s = session([agent("w", "dead", now - 1200, role="worker")], rows)
        self.assertIn("orphan-row", self.keys(s, now))

    def test_no_caffeinate_alert(self):   # the user, 2026-12-12: "can we disable it" (the header's chip says it)
        rows = [{"n": 1, "kind": "queued", "status": "queued", "title": "t", "agent": None}]
        self.assertNotIn("caffeinate", self.keys(session([], rows, state_file="running 1", caf=False)))

    def test_desk_waiters_do_not_alert(self):
        a = agent("m", "waiting_window", group="MP")
        a["state"]["via"] = "row"
        s = session([a], [], window={"held": False, "waiters": ["m"]})
        mem, now = alerts.Memory(), time.time()
        alerts.compute([s], now - 300, mem)
        self.assertNotIn("waiting-free", {x["key"].split(":")[0] for x in alerts.compute([s], now, mem)})

    def test_each_window_slot_is_checked(self):   # two game windows: a stale lock names its slot; a free one is no alert
        now = time.time()
        slots = [{"name": "app.lock", "held": True, "who": "w capture", "since": now - 60, "holder": "w"},
                 {"name": "app2.lock", "held": True, "who": "adv capture", "since": now - 1200, "holder": "adv"}]
        s = session([agent("w", "running", now - 5, role="worker"), agent("adv", "dead", now - 1200)], [],
                    window={"held": True, "full": True, "slots": slots, "waiters": []})
        got = [a for a in alerts.compute([s], now, alerts.Memory()) if a["key"].startswith("stale-lock")]
        self.assertEqual([(a["key"], a["title"]) for a in got], [("stale-lock:/r:app2.lock", "Stale lock on win1?")])
        slots[1] = {"name": "app2.lock", "held": False, "who": None, "since": None, "holder": None}
        self.assertNotIn("stale-lock", self.keys(s, now))

    def test_stale_row_only_when_the_write_did_not_land(self):
        now = time.time()
        hm = time.strftime("%H:%M", time.localtime(now - 60))
        a = agent("w", "running", now - 5, role="worker")
        a["qstate"] = [{"t": now - 60, "n": 5, "head": "in progress $(date +%H:%M): built", "id": "x", "error": True}]
        landed = [{"n": 5, "kind": "active", "status": f"⏩ in progress {hm}", "title": "t", "agent": "w"}]
        self.assertNotIn("stale-row", self.keys(session([a], landed), now))
        refused = [{"n": 5, "kind": "active", "status": "⏩ in progress 03:00", "title": "t", "agent": "w"}]
        self.assertIn("stale-row", self.keys(session([a], refused), now))

    def test_no_stale_row_while_paused(self):
        now = time.time()
        a = agent("l", "parked", now - 5, role="lp")
        a["qstate"] = [{"t": now - 60, "n": 77, "head": "in progress $(date +%H:%M): at the desk", "id": "x", "error": True}]
        rows = [{"n": 77, "kind": "paused", "status": "✋ paused 14:14", "title": "t", "agent": "l"}]
        self.assertNotIn("stale-row", self.keys(session([a], rows), now))

    def test_stale_row_when_a_queued_row_waits(self):   # shown as waiting (queue.py's shown_kind), but nobody put it on hold
        now = time.time()
        a = agent("l", "running", now - 5, role="lp")
        a["qstate"] = [{"t": now - 60, "n": 77, "head": "in progress $(date +%H:%M): started", "id": "x", "error": True}]
        row = {"n": 77, "kind": "parked", "status": "✋ waiting for 76", "state": "queued: after 76 is done", "title": "t", "agent": "l"}
        self.assertIn("stale-row", self.keys(session([a], [row]), now))
        self.assertNotIn("stale-row", self.keys(session([a], [dict(row, state="on hold: waits for 76")]), now))

    def test_no_context_alert(self):
        a = agent("w", "running", role="worker", ctx=950000, ctx_max=1000000)
        self.assertNotIn("ctx", self.keys(session([a], [])))


if __name__ == "__main__":
    unittest.main()
