"""Which registered Claude processes are sessions, and their tmux panes: python3 -m unittest discover -s tests"""
import json
import os
import tempfile
import unittest
from unittest import mock

from ccprobe import sessions


class Registry(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.home = t.name
        self.usage = os.path.join(t.name, "cache", "ccprobe")
        os.makedirs(self.usage)
        os.makedirs(os.path.join(t.name, "sessions"))
        for k, v in (("CLAUDE", t.name), ("USAGE_DIR", self.usage)):
            p = mock.patch.object(sessions, k, v)
            p.start()
            self.addCleanup(p.stop)

    def add(self, pid, cwd, entry):
        with open(os.path.join(self.home, "sessions", f"{pid}.json"), "w") as f:
            json.dump({"pid": pid, "sessionId": f"s{pid}", "cwd": cwd, "status": "idle", "statusUpdatedAt": 1, "entrypoint": entry}, f)

    def test_the_usage_fetch_is_no_session(self):
        self.add(1, "/code/ccprobe", "cli")
        self.add(2, self.usage, "sdk-cli")          # plan_usage.py's own
        self.add(3, "/code/other", "sdk-cli")       # a headless run of yours elsewhere still shows
        self.add(4, self.usage, "cli")              # and one you open in that folder yourself
        self.assertEqual(sorted(s["pid"] for s in sessions.read_registry()), [1, 3, 4])


class Busy(unittest.TestCase):
    """A tmux or ps that gives no answer in time changes nothing: a hidden session does not show for a moment."""

    def test_tmux_keeps_its_panes(self):
        t = sessions.Tmux(ttl=0)
        with mock.patch.object(sessions, "_run", return_value="10\tmain\t0.0\t0\ttitle\n"):
            self.assertEqual(t.get()[10]["attached"], 0)
        with mock.patch.object(sessions, "_run", return_value=None):
            self.assertEqual(t.get()[10]["attached"], 0)
        with mock.patch.object(sessions, "_run", return_value=""):      # no tmux server: really none
            self.assertEqual(t.get(), {})

    def test_ps_keeps_its_parents(self):
        with mock.patch.object(sessions, "_run", return_value="20 10\n"):
            self.assertEqual(sessions.parent_pids(), {20: 10})
        with mock.patch.object(sessions, "_run", return_value=None):
            self.assertEqual(sessions.parent_pids(), {20: 10})

    def test_a_timeout_is_no_answer(self):
        self.assertIsNone(sessions._run(["sleep", "5"], timeout=.05))
        self.assertEqual(sessions._run(["/no/such/program"]), "")


if __name__ == "__main__":
    unittest.main()
