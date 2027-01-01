"""The plan's limits, as a status line saved them, and the usage rows it fetched (ccprobe/plan.py)."""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from ccprobe import plan   # noqa: E402


class PlanTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "rate-limits.json")
        self.upath = os.path.join(self.tmp.name, "plan-usage.json")    # none unless a test saves one

    def tearDown(self):
        self.tmp.cleanup()

    def save(self, obj, path=None):
        path = path or self.path
        with open(path, "w") as f:
            f.write(obj if isinstance(obj, str) else json.dumps(obj))
        st = os.stat(path)
        os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 1000))   # a new key for the cache, even within one tick

    def read(self, path=None):
        return plan.read(path or self.path, self.upath)

    def test_windows_in_order_with_their_lengths(self):
        self.save({"rate_limits": {"seven_day_opus": {"used_percentage": 91, "resets_at": 1794495600},
                                   "seven_day": {"used_percentage": 70.4, "resets_at": 1794495600},
                                   "five_hour": {"used_percentage": 12, "resets_at": "2026-11-08T21:00:00Z"},
                                   "spend_limit": {"used_usd": 3}}})
        got = self.read()
        self.assertEqual([w["key"] for w in got["windows"]], ["five_hour", "seven_day", "seven_day_opus"])   # no figure, no row
        five, week, opus = got["windows"]
        self.assertEqual((five["label"], five["span"]), ("5-hour", 5 * 3600))
        self.assertEqual(five["resets_at"], 1794171600.0)                      # an ISO time is read too
        self.assertEqual((week["label"], week["span"], week["used"]), ("week", 7 * 86400, 70.4))
        self.assertEqual(opus["label"], "week · Opus")
        self.assertAlmostEqual(got["seen"], os.path.getmtime(self.path))

    def test_bad_input_gives_nothing(self):
        self.assertIsNone(self.read(os.path.join(self.tmp.name, "none.json")))
        for bad in ("not json", "[]", '{"rate_limits": []}', '{"rate_limits": {"seven_day": {"used_percentage": "70"}}}',
                    '{"rate_limits": {"odd_window": {"used_percentage": 5}}}'):
            self.save(bad)
            self.assertIsNone(self.read(), bad)
        self.save({"rate_limits": {"seven_day": {"used_percentage": 140, "resets_at": 1794495600123}}})
        w = self.read()["windows"][0]
        self.assertEqual((w["used"], w["resets_at"]), (100.0, 1794495600.123))   # capped; milliseconds read as such

    def test_too_big_or_not_a_file(self):
        self.save("{" + " " * (plan.MAX_BYTES + 1) + "}")
        self.assertIsNone(self.read())
        self.assertIsNone(self.read(self.tmp.name))


    def test_a_models_own_week_from_the_usage_rows(self):
        # the rows as plan_usage.py saves them (the user, 2026-11-13: "another one for the fable weekly")
        self.save({"fetched_at": 1794615441, "week_seen": 23, "limits": [
            {"kind": "weekly_all", "group": "weekly", "percent": 24, "resets_at": "2026-11-19T14:59:59.607053+00:00",
             "scope": None, "severity": "normal", "is_active": False},
            {"kind": "weekly_scoped", "group": "weekly", "percent": 40, "resets_at": "2026-11-19T14:59:59.607228+00:00",
             "scope": {"model": {"id": None, "display_name": "Fable"}, "surface": None}, "severity": "normal", "is_active": True},
            {"kind": "weekly_scoped", "percent": 5, "scope": {"model": None, "surface": {"display_name": "Claude  Code"}}},
            {"kind": "weekly_scoped", "percent": 9, "scope": None},              # scoped to nothing named: no row
            {"kind": "monthly_spend", "percent": 3}, {"kind": "weekly_all", "percent": "24"}, "odd", None]}, self.upath)
        got = self.read()                                                     # no status line file: the rows alone
        self.assertEqual([(w["key"], w["label"], w["used"], w["src"]) for w in got["windows"]],
                         [("seven_day", "week", 24.0, "usage"), ("seven_day_claude_code", "week · Claude Code", 5.0, "usage"),
                          ("seven_day_fable", "week · Fable", 40.0, "usage")])
        fable = got["windows"][2]
        self.assertEqual((fable["span"], fable["seen"], fable["resets_at"]), (7 * 86400, 1794615441, 1795100400.0))   # to the minute
        self.assertEqual(got["seen"], 1794615441)

    def test_both_files_one_reading_per_window(self):
        self.save({"rate_limits": {"seven_day": {"used_percentage": 23, "resets_at": 1795100400},
                                   "five_hour": {"used_percentage": 12, "resets_at": 1794630000}}})
        os.utime(self.path, (1794615600, 1794615600))
        rows = [{"kind": "weekly_all", "percent": 24, "resets_at": "2026-11-19T14:59:59.6+00:00"},
                {"kind": "weekly_scoped", "percent": 40, "resets_at": "2026-11-19T14:59:59.6+00:00",
                 "scope": {"model": {"display_name": "Fable"}}}]
        self.save({"fetched_at": 1794615400, "limits": rows}, self.upath)
        got = self.read()
        week = next(w for w in got["windows"] if w["key"] == "seven_day")
        # the same window, no seen_at (an older status line): the file's time, so the status line's is the newer; but a
        # point lower is the two rounding apart (2026-11-18), so the endpoint's 24 stays, seen as of the newer reading
        self.assertEqual((week["used"], week["src"], week["seen"]), (24.0, "usage", 1794615600))
        self.assertEqual([w["key"] for w in got["windows"]], ["five_hour", "seven_day", "seven_day_fable"])
        self.assertEqual(got["seen"], 1794615600)
        # a later window wins whatever its figure: the week reset, the status line has the new one
        self.save({"rate_limits": {"seven_day": {"used_percentage": 1, "resets_at": 1795705200}}})
        week = next(w for w in self.read()["windows"] if w["key"] == "seven_day")
        self.assertEqual((week["used"], week["src"]), (1.0, "status line"))

    def test_a_reset_by_hand_keeps_its_reset_time(self):
        # the user, 2026-11-15: the week reset by hand, same reset time; an idle session still passes on its 100%
        self.save({"rate_limits": {"seven_day": {"used_percentage": 100, "resets_at": 1795100400, "seen_at": 1794675600}}})
        os.utime(self.path, (1794798700, 1794798700))
        self.save({"fetched_at": 1794798650, "limits": [
            {"kind": "weekly_all", "percent": 1, "resets_at": "2026-11-19T15:00:00.08+00:00"},
            {"kind": "weekly_scoped", "percent": 1, "resets_at": "2026-11-19T15:00:00.08+00:00",
             "scope": {"model": {"display_name": "Fable"}}}]}, self.upath)
        got = self.read()
        week = next(w for w in got["windows"] if w["key"] == "seven_day")
        self.assertEqual((week["used"], week["src"], week["seen"]), (1.0, "usage", 1794798700))   # the newer figure
        self.assertEqual(got["seen"], 1794798700)                     # drawn a minute ago: not "no session drawing"
        # a reply after the fetch: the status line's figure is the newer
        self.save({"rate_limits": {"seven_day": {"used_percentage": 3, "resets_at": 1795100400, "seen_at": 1794798690}}})
        os.utime(self.path, (1794798700, 1794798700))
        week = next(w for w in self.read()["windows"] if w["key"] == "seven_day")
        self.assertEqual((week["used"], week["src"]), (3.0, "status line"))

    def test_a_point_lower_is_rounding_not_a_reset(self):
        # the user, 2026-11-18: the app said 100%, ccprobe 99%: the status line's 99 came after the endpoint's 100
        self.save({"fetched_at": 1795071659, "limits": [{"kind": "weekly_all", "percent": 100, "resets_at": "2026-11-19T14:59:59.98+00:00"}]},
                  self.upath)
        self.save({"rate_limits": {"seven_day": {"used_percentage": 99, "resets_at": 1795100400, "seen_at": 1795071972}}})
        os.utime(self.path, (1795071972, 1795071972))
        week = next(w for w in self.read()["windows"] if w["key"] == "seven_day")
        self.assertEqual((week["used"], week["src"]), (100.0, "usage"))
        # a status line figure higher than the endpoint's is a real change: the newer stands
        self.save({"rate_limits": {"seven_day": {"used_percentage": 100, "resets_at": 1795100400, "seen_at": 1795071980}}})
        os.utime(self.path, (1795071980, 1795071980))
        week = next(w for w in self.read()["windows"] if w["key"] == "seven_day")
        self.assertEqual((week["used"], week["src"]), (100.0, "status line"))

    def test_a_session_far_under_the_server_waits(self):
        # the user, 2026-11-20: "my weekly shows 10, then 69 then 10, then 69": one session's 10% came newer every
        # other minute; the endpoint, fetched minutes before, said 69
        self.save({"fetched_at": 1795233382, "limits": [{"kind": "weekly_all", "percent": 69, "resets_at": "2026-11-26T14:59:59.876154+00:00"}]},
                  self.upath)
        self.save({"rate_limits": {"seven_day": {"used_percentage": 10, "resets_at": 1795705200, "seen_at": 1795234401}}})
        os.utime(self.path, (1795234401, 1795234401))
        week = next(w for w in self.read()["windows"] if w["key"] == "seven_day")
        self.assertEqual((week["used"], week["src"], week["seen"]), (69.0, "usage", 1795234401))
        # once the endpoint agrees (a reset by hand), the low figure stands
        self.save({"fetched_at": 1795234500, "limits": [{"kind": "weekly_all", "percent": 10, "resets_at": "2026-11-26T14:59:59.876154+00:00"}]},
                  self.upath)
        week = next(w for w in self.read()["windows"] if w["key"] == "seven_day")
        self.assertEqual(week["used"], 10.0)
        # an endpoint reading over an hour old no longer holds a session back
        self.save({"fetched_at": 1795230000, "limits": [{"kind": "weekly_all", "percent": 69, "resets_at": "2026-11-26T14:59:59.876154+00:00"}]},
                  self.upath)
        week = next(w for w in self.read()["windows"] if w["key"] == "seven_day")
        self.assertEqual((week["used"], week["src"]), (10.0, "status line"))

    def test_bad_usage_rows_give_nothing(self):
        for bad in ("not json", "[]", '{"limits": []}', '{"limits": {}, "fetched_at": 1}',
                    '{"limits": [{"kind": "weekly_all", "percent": 20}]}'):           # no fetched_at: no time to show
            self.save(bad, self.upath)
            self.assertIsNone(self.read(), bad)

    # ---- pause-at ----
    NOW = 1795000000

    def pause(self, **kw):
        d = {"phase": "armed", "at": 98, "session": "abc", "watcher": "1-2", "pct": 60, "reset": self.NOW + 9000.0, "beat": self.NOW - 30}
        self.save({**d, **kw})
        return plan.read_pause(self.NOW, self.path)

    def test_pause_at(self):
        self.assertIsNone(plan.read_pause(self.NOW, self.path))                 # no file: off, or no such skill
        p = self.pause()
        self.assertEqual((p["at"], p["phase"], p["watching"], p["session"], p["note"]), (98.0, "armed", True, "abc", None))
        self.assertEqual(p["resets_at"], self.NOW + 9000.0)
        self.assertFalse(self.pause(beat=self.NOW - 301)["watching"])
        self.assertFalse(self.pause(beat=None)["watching"])                     # turned on, its watcher not started yet
        p = self.pause(phase="paused", paused_at=self.NOW - 60, note="row 12\nAPI_TOKEN=abcdef123456")
        self.assertEqual((p["phase"], p["paused_at"]), ("paused", self.NOW - 60))
        self.assertNotIn("abcdef123456", p["note"])
        self.assertTrue(p["note"].startswith("row 12 "))

    def test_pause_at_holds_nothing_long_after_the_reset(self):
        # a closed watcher leaves "paused" in the file for good; the skill's own check lets work go on 10 min after the reset
        for phase, ago, want in (("paused", 599, "paused"), ("paused", 600, "over"), ("near", 600, "over"),
                                 ("skip", 600, "skip"), ("armed", 600, "armed")):
            self.assertEqual(self.pause(phase=phase, reset=self.NOW - ago)["phase"], want)

    def test_bad_pause_state_is_off(self):
        for bad in ("not json", "[]", "{}", '{"at": "98", "phase": "armed"}', '{"at": 98, "phase": "odd"}', '{"at": 98, "phase": []}'):
            self.save(bad)
            self.assertIsNone(plan.read_pause(self.NOW, self.path), bad)


if __name__ == "__main__":
    unittest.main()
