"""Discovery: every Claude Code process on this Mac, whether it is alive, and the tmux pane it runs in."""
import glob
import json
import os
import re
import subprocess
import time

CLAUDE = os.path.expanduser("~/.claude")
KEEP = ("pid", "sessionId", "cwd", "name", "version", "status", "statusUpdatedAt", "startedAt", "kind", "waitingFor")
# where the worker skill's plan_usage.py runs its own short Claude every minute or two, to ask for the plan's usage
USAGE_DIR = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "ccprobe")


def project_dir(cwd):
    """~/.claude/projects/<cwd with every non-alphanumeric character turned into ->."""
    return os.path.join(CLAUDE, "projects", re.sub(r"[^A-Za-z0-9]", "-", cwd))


def alive(pid):
    if isinstance(pid, int) and pid <= 0:     # 0 and -1 signal process groups, never one process
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except (OSError, TypeError, ValueError, OverflowError):
        return False


def registry_entry(pid):
    """One Claude process's registry entry (<pid>.json), or {}."""
    try:
        with open(os.path.join(CLAUDE, "sessions", f"{int(pid)}.json")) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError, TypeError, OverflowError):
        return {}


def usage_fetch(d):
    """A registry entry of plan_usage.py's own Claude: not a session of yours. It lives a fraction of a second, and its
    folder's name made it a "ccprobe" on the page whenever a tick met it (the user, 2026-12-23: "i occasionally see
    'ccprobe' shown on the left pane, then it disappeared"). One you open there in a terminal ("cli") is yours."""
    return d.get("entrypoint") != "cli" and os.path.realpath(str(d.get("cwd"))) == os.path.realpath(USAGE_DIR)


def read_registry():
    """The session registry: one <pid>.json per Claude process. Only these files are read (never the .key files)."""
    out = []
    for path in glob.glob(os.path.join(CLAUDE, "sessions", "[0-9]*.json")):
        if not re.fullmatch(r"\d+\.json", os.path.basename(path)):
            continue
        try:
            with open(path) as f:
                d = json.load(f)
        except (OSError, ValueError):
            continue
        if isinstance(d, dict) and d.get("pid") and d.get("cwd") and not usage_fetch(d):
            e = {k: d.get(k) for k in KEEP}
            if not isinstance(e["statusUpdatedAt"], (int, float)) or e["statusUpdatedAt"] <= 0:
                # no time for the status (every state counts "since" from it): when the file was last written, the
                # nearest thing ("waiting for you · 3m", never "· 56 years")
                u = d.get("updatedAt")
                try:
                    e["statusUpdatedAt"] = u if isinstance(u, (int, float)) and u > 0 else os.path.getmtime(path) * 1000
                except OSError:
                    e["statusUpdatedAt"] = None
            out.append(e)
    return out


def _run(args, timeout=2):
    """Its output; None when it gave no answer in time (a very busy Mac), which says nothing of what is there."""
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout).stdout
    except subprocess.TimeoutExpired:
        return None
    except (OSError, subprocess.SubprocessError):
        return ""


class Tmux:
    """tmux panes keyed by pane pid, refreshed at most every `ttl` seconds."""

    def __init__(self, ttl=5):
        self.ttl = ttl
        self.at = 0
        self.panes = {}

    def get(self):
        if time.time() - self.at >= self.ttl:
            self.at = time.time()
            fmt = "#{pane_pid}\t#{session_name}\t#{window_index}.#{pane_index}\t#{session_attached}\t#{pane_title}"
            text = _run(["tmux", "list-panes", "-a", "-F", fmt])
            if text is None:      # no answer: the panes stay as they were, or every hidden session would show for a moment
                return self.panes
            panes = {}
            for line in text.splitlines():
                parts = line.split("\t", 4)
                if len(parts) == 5 and parts[0].isdigit():
                    # attached: how many terminals show this tmux session (0: its window was closed, it runs unseen)
                    panes[int(parts[0])] = {"session": parts[1], "pane": parts[2], "attached": int(parts[3] or 0) if parts[3].isdigit() else None,
                                            "title": parts[4]}
            self.panes = panes
        return self.panes


_ppid = {}      # the last answer, for a ps that gives none in time


def parent_pids():
    global _ppid
    text = _run(["ps", "-A", "-o", "pid=,ppid="])
    if text is None:
        return _ppid
    out = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            out[int(parts[0])] = int(parts[1])
    _ppid = out
    return out


def discover(tmux):
    """Every registered Claude session, with `alive`, `tmux` (or None) and its transcript paths."""
    panes = tmux.get()
    ppid = parent_pids()
    out = []
    for s in read_registry():
        pid = s["pid"]
        s["alive"] = alive(pid)
        pane = panes.get(ppid.get(pid))
        s["tmux"] = dict(pane) if pane else None
        pdir = project_dir(s["cwd"])
        sid = s.get("sessionId") or ""
        s["transcript"] = os.path.join(pdir, sid + ".jsonl")
        s["subagents"] = os.path.join(pdir, sid, "subagents")
        out.append(s)
    return out
