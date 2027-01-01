"""The plan's usage limits (the 5-hour and weekly windows, and a model's own week) as Claude Code last gave them.

Two small files under ~/.cache/ccprobe, both written by the status line (README: "Plan limits"); ccprobe only reads
them: regular files, at most 64 KB, never served as they are.

- rate-limits.json: Claude Code hands `rate_limits` only to the status line command, on its stdin, and the status line
  saves it. The file's own time is when it was last seen (refreshed at least once a minute while a session runs).

      {"rate_limits": {"five_hour": {"used_percentage": 12, "resets_at": 1794150000},
                       "seven_day": {"used_percentage": 61, "resets_at": 1794400000}, …}}

- plan-usage.json: the claude.ai usage endpoint's rows, which hold what rate_limits does not, a model's own weekly limit
  (the Fable week). The worker skill's plan_usage.py asks a headless Claude Code for them (`get_usage`) every few
  minutes while a session draws its status line, and saves them as sent:

      {"fetched_at": 1794615441, "limits": [{"kind": "weekly_all", "percent": 24, "resets_at": "2026-11-19T15:00:00Z"},
          {"kind": "weekly_scoped", "percent": 40, "scope": {"model": {"display_name": "Fable"}}, …}, …]}

Both give the all-models week; per window the reading kept is the newer one for the same reset, else the later
reset, as the status line's writer keeps it. A status line reading's time is its `seen_at` (when its session last
wrote its transcript, so last had a reply: an idle session passes on an old figure), the rows' their `fetched_at`.
Until 2026-11-15 the same reset kept the higher figure (use only grows inside a window), but a weekly limit reset by
hand keeps its reset time, and the stale 100% won (the user, 2026-11-15: "i have reset my weekly limit (include
fable), but the UI doesn't reflect that").

A third file, only where the pause-at skill is installed: its state.json, the weekly figure at which the user wants every
session to pause (`/pause-at 98`). ccprobe reads it and never starts, stops or resumes anything (read_pause).
"""
import datetime as dt
import json
import os
import re
import stat

from .redact import clip, redact
from .sessions import CLAUDE

_DIR = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "ccprobe")
PATH = os.path.join(_DIR, "rate-limits.json")
USAGE_PATH = os.path.join(_DIR, "plan-usage.json")
PAUSE_PATH = os.environ.get("PAUSE_AT_STATE") or os.path.join(CLAUDE, "skills", "pause-at", "state.json")
MAX_BYTES = 65536
HOUR, DAY = 3600, 86400
# window key -> (label, its length in seconds); a model's own weekly limit ("seven_day_opus") is a week too
KNOWN = {"five_hour": ("5-hour", 5 * HOUR), "seven_day": ("week", 7 * DAY)}
_cache = {"key": None, "value": None}


def _num(v):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _when(v):
    """resets_at: Unix seconds (as the status line gives it), milliseconds, or an ISO time; None otherwise."""
    n = _num(v)
    if n is not None:
        return n / 1000 if n > 1e11 else n
    if isinstance(v, str):
        try:
            t = dt.datetime.fromisoformat(v.replace("Z", "+00:00"))
            return (t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)).timestamp()
        except ValueError:
            return None
    return None


def _label(key):
    if key in KNOWN:
        return KNOWN[key]
    m = re.fullmatch(r"seven_day_([a-z0-9]+)", key)
    if m:
        return f"week · {m.group(1).capitalize()}", 7 * DAY
    m = re.fullmatch(r"five_hour_([a-z0-9]+)", key)
    if m:
        return f"5-hour · {m.group(1).capitalize()}", 5 * HOUR
    return None


def parse(d, seen):
    """{"seen", "windows": [{key, label, used, resets_at, span, seen, at, src}]} from the status line's saved object, or
    None with no window. `seen`: when it was last drawn (the file's time); `at`: when the figure was (its seen_at)."""
    rl = d.get("rate_limits") if isinstance(d, dict) else None
    if not isinstance(rl, dict):
        return None
    out = []
    for key, w in rl.items():
        if not isinstance(key, str) or not isinstance(w, dict):
            continue
        used, lab = _num(w.get("used_percentage")), _label(key)
        if used is None or lab is None:
            continue
        out.append({"key": key, "label": lab[0], "span": lab[1], "used": max(0.0, min(used, 100.0)),
                    "resets_at": _when(w.get("resets_at")), "seen": seen,
                    "at": min(_num(w.get("seen_at")) or seen, seen), "src": "status line"})
    out.sort(key=_order)
    return {"seen": seen, "windows": out} if out else None


def _name(row):
    """A scoped row's label as the server gives it: its model's ("Fable"), else its surface's; None without one."""
    sc = row.get("scope")
    for part in (sc.get("model"), sc.get("surface")) if isinstance(sc, dict) else ():
        nm = part.get("display_name") if isinstance(part, dict) else None
        if isinstance(nm, str) and nm.strip():
            return " ".join(nm.split())[:40]
    return None


def parse_usage(d):
    """The windows in the usage endpoint's rows (plan-usage.json), as parse gives them: `weekly_all` is the week,
    `session` the 5-hour one, `weekly_scoped` a model's own week (key `seven_day_fable`, label `week · Fable`)."""
    rows, seen = (d.get("limits"), _num(d.get("fetched_at"))) if isinstance(d, dict) else (None, None)
    if not isinstance(rows, list) or seen is None:
        return []
    out = []
    for r in rows:
        used = _num(r.get("percent")) if isinstance(r, dict) else None
        if used is None:
            continue
        kind = r.get("kind")
        if kind == "weekly_all":
            key, label, span = "seven_day", "week", 7 * DAY
        elif kind == "session":
            key, label, span = "five_hour", "5-hour", 5 * HOUR
        elif kind == "weekly_scoped" and _name(r):
            nm = _name(r)
            key, label, span = "seven_day_" + (re.sub(r"[^a-z0-9]+", "_", nm.lower()).strip("_") or "model"), f"week · {nm}", 7 * DAY
        else:
            continue
        rs = _when(r.get("resets_at"))     # 14:59:59.86 as sent: to the minute, so it reads as the week's 15:00
        out.append({"key": key, "label": label, "span": span, "used": max(0.0, min(used, 100.0)),
                    "resets_at": round(rs / 60) * 60.0 if rs else rs, "seen": seen, "at": seen, "src": "usage"})
    return out


def _order(w):
    return ({"five_hour": 0, "seven_day": 1}.get(w["key"], 2), w["key"])


def _held(new, old):
    """Is a newer status line figure more than a point under the server's own (the usage rows, fetched within the
    hour before it)? Then it waits for the server to agree. One session passed on 10% for a week the others and the
    server had at 69%, and its readings were the newer every other minute (the user, 2026-11-20: "my weekly shows 10,
    then 69 then 10, then 69"). Inside one week use only grows, save a reset by hand, which the next fetch shows."""
    return new["src"] == "status line" and old["src"] == "usage" and new["at"] - old["at"] < HOUR and old["used"] - new["used"] > 1


def merge(*lists):
    """One reading per window: for the same reset (an hour apart at most: the endpoint's time has fractions) the newer
    figure (`at`; a tie: the higher), seen as of the newer reading; else the one with the later reset. A newer figure a
    point lower or less is the two sources rounding apart, not a reset (that drops it far more): the higher stays (the
    user, 2026-11-18: "the ccprobe interface says 99% used, but the claude app says 100% used": the status line's 99
    had come after the usage endpoint's 100)."""
    by = {}
    for w in (w for ws in lists for w in ws):
        o = by.get(w["key"])
        if o is None:
            by[w["key"]] = w
        elif o["resets_at"] and w["resets_at"] and abs(o["resets_at"] - w["resets_at"]) < HOUR:
            new, old = (w, o) if (w["at"], w["used"], w["seen"]) > (o["at"], o["used"], o["seen"]) else (o, w)
            top = old if 0 < old["used"] - new["used"] <= 1 or _held(new, old) else new
            by[w["key"]] = {**top, "seen": max(o["seen"], w["seen"])}
        elif (w["resets_at"] or 0) > (o["resets_at"] or 0):
            by[w["key"]] = w
    return sorted(by.values(), key=_order)


def _load(path):
    """(the file's key for the cache, its JSON, its time), or (None, None, None): no file, too big, not JSON."""
    try:
        st = os.stat(path)
    except OSError:
        return None, None, None
    if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_BYTES:
        return None, None, None
    try:
        with open(path) as f:
            return (st.st_mtime_ns, st.st_size), json.load(f), st.st_mtime
    except (OSError, ValueError):
        return (st.st_mtime_ns, st.st_size), None, st.st_mtime


def _stat_key(path):
    try:
        st = os.stat(path)
        return st.st_mtime_ns, st.st_size, stat.S_ISREG(st.st_mode)
    except OSError:
        return None


def read(path=None, usage_path=None):
    """The latest reading, {"seen", "windows"}, or None with no window. Parsed again only when a file changes."""
    path, usage_path = path or PATH, usage_path or USAGE_PATH
    key = (path, _stat_key(path), usage_path, _stat_key(usage_path))
    if _cache["key"] != key:
        _, d, seen = _load(path)
        sl = parse(d, seen) if d is not None else None
        _, u, _ = _load(usage_path)
        ws = merge(sl["windows"] if sl else [], parse_usage(u))
        _cache["key"], _cache["value"] = key, ({"seen": max(w["seen"] for w in ws), "windows": ws} if ws else None)
    return _cache["value"]


# ---- pause-at: the weekly figure at which every session pauses (the user, 2026-12-23: "show the result in the gui") ----
PHASES = ("armed", "near", "paused", "skip")
BEAT_OLD = 300             # its watcher checks each minute; silent this long, the skill itself says "(not watching)"
RESET_GRACE = 600          # as the skill's `held`: this long after the reset nothing is held any more


def read_pause(now, path=None):
    """{"at", "phase", "resets_at", "paused_at", "watching", "beat", "session", "note"}, or None when pause-at is off or not
    installed. `phase`: armed; near (one point before: nothing new starts); paused; skip (the user resumed early: it counts
    again after the reset); over (near or paused, but the week has reset since and no watcher has said so)."""
    _, d, _ = _load(path or PAUSE_PATH)
    if not isinstance(d, dict) or _num(d.get("at")) is None or d.get("phase") not in PHASES:
        return None
    reset, beat, phase = _when(d.get("reset")), _num(d.get("beat")), d["phase"]
    if phase in ("near", "paused") and now >= (reset or 0) + RESET_GRACE:
        phase = "over"
    note = d.get("note")
    return {"at": _num(d["at"]), "phase": phase, "resets_at": reset or None, "paused_at": _num(d.get("paused_at")),
            "watching": beat is not None and now - beat < BEAT_OLD, "beat": beat,
            "session": str(d.get("session") or ""), "note": clip(redact(" ".join(note.split())), 400) if isinstance(note, str) and note.strip() else None}
