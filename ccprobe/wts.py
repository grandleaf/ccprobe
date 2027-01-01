"""Read-only bridge to the worker skill's queue.py, so ccprobe's WTS and `queue.py wts` can never disagree."""
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import time

from .redact import redact
from . import sessions as sessions_mod
from .sessions import alive

QUEUE_PY = os.path.expanduser("~/.claude/skills/worker/scripts/queue.py")
AWAKE_PY = os.path.join(os.path.dirname(QUEUE_PY), "awake.py")   # queue.py loads it (a session's keep-awake)
PRIS = ("HP", "MP", "LP")   # an older queue.py's tables; a newer one says its own (AG, the lead's own agents, 2026-11-14)
OPEN = ("asks", "active", "paused", "parked", "queued", "other")
_mod = {"mtime": None, "m": None, "error": None}
_last_good = {}      # root -> (rows count, model): a torn read of queue.md keeps the last good one (audit M6)
_proc_cache = {}     # (kind, arg) -> (time, value)
_pic_cache = {}      # (root, n) -> ((notes mtime, size), time, pictures): one scan serves every thumbnail


def queue_module():
    """queue.py loaded as a module (its CLI sits behind __main__), reloaded when the file changes."""
    try:
        mt = os.path.getmtime(QUEUE_PY)
    except OSError:
        _mod.update(m=None, error="queue.py not found")
        return None
    try:
        mt = (mt, os.path.getmtime(AWAKE_PY))   # queue.py loads awake.py when it loads: a change there reloads too
    except OSError:
        pass
    if mt != _mod["mtime"]:
        # never write __pycache__ into the skill's folder (ccprobe writes nothing outside its own files: audit M3)
        old, sys.dont_write_bytecode = sys.dont_write_bytecode, True
        try:
            spec = importlib.util.spec_from_file_location("ccprobe_worker_queue", QUEUE_PY)
            m = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(m)
            _mod.update(mtime=mt, m=m, error=None)
        except BaseException as e:  # a broken queue.py (even one that calls sys.exit) must not stop ccprobe
            if _mod["m"] is None:
                _mod.update(error=f"queue.py failed to load: {e}")
            _mod["mtime"] = mt          # keep the previous module, if any
        finally:
            sys.dont_write_bytecode = old
    return _mod["m"]


def is_project(root):
    return os.path.isfile(os.path.join(root, ".autopilot", "worker", "queue.md"))


def _cached(key, ttl, fn):
    hit = _proc_cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    v = fn()
    _proc_cache[key] = (time.time(), v)
    return v


# The waiting line for the window: a script that waits for a window slot may leave a ticket there while it waits, a
# file named "<unix time>.<pid>" holding the same who text it writes into the lock it then takes ("hp294 capture").
WINDOW_QUEUE = ".autopilot/winq"
RE_TICKET = re.compile(r"(\d+(?:\.\d+)?)\.(\d+)")


def waiting_line(root, rel):
    """The tickets in the waiting line, oldest first: [{who, since}]. A ticket whose process is gone is not waiting."""
    out = []
    if not isinstance(rel, str):
        return out
    d = os.path.realpath(os.path.join(root, rel))
    if not _inside(root, d):          # only inside the project, whatever config.json says
        return out
    try:
        names = os.listdir(d)
    except OSError:
        return out
    for nm in names:
        m = RE_TICKET.fullmatch(nm)
        p = os.path.join(d, nm)
        if not m or not alive(int(m.group(2))) or not os.path.isfile(p):    # a regular file: never block on a FIFO
            continue
        try:
            with open(p) as f:
                who = f.read(200).strip()
        except OSError:
            continue
        if who:
            out.append({"who": who, "since": float(m.group(1))})
    return sorted(out, key=lambda x: x["since"])[:20]


LIMIT_KEYS = {"HP": "hp_parallel", "MP": "mp_parallel", "LP": "lp_parallel"}
SESSIONS = os.path.join(".autopilot", "worker", "sessions")


def _count(v):
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else None


def limit_defaults(cfg, per_session=True):
    """Each table's limit for a session that has set none: config.json's hp_/mp_/lp_parallel. Since the per-session
    limits (worker skill, 2026-11-07) an absent HP key means 1, as queue.py's default_limit says; before them, none."""
    out = {}
    for g, key in LIMIT_KEYS.items():
        v = cfg.get(key)
        out[g] = 1 if v is None and g == "HP" and per_session else _count(v)
    return out


def session_file(root, sid):
    """<root>/.autopilot/worker/sessions/<sid>.json, the name made safe as queue.py makes it."""
    return os.path.join(root, SESSIONS, re.sub(r"[^A-Za-z0-9_-]", "_", sid) + ".json")


def read_session(root, sid):
    """One Claude session's own settings in this project ({} when it has none): a regular file inside the project,
    at most 64 KB. Read only, never written (queue.py also drops old files; ccprobe never does)."""
    if not sid:
        return {}
    path = session_file(root, sid)
    if not _inside(root, path):
        return {}

    def load():
        try:
            st = os.stat(path)
            if not stat.S_ISREG(st.st_mode) or st.st_size > 65536:
                return {}
            with open(path) as f:
                d = json.load(f)
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}
    return _cached(("session", path), 2, load)


def read_own(root, sid, pid):
    """One process's own settings: <sid>@<pid> (queue.py's name for a later process on a conversation another runs
    too), else <sid> unless that file is another live process's on this conversation ({} then: not this one's
    limits). The test is queue.py's own_session: a pid reused, or a process moved on to another conversation
    (/clear, /resume), holds nothing."""
    if not sid:
        return {}
    alt = read_session(root, f"{sid}@{pid}")
    if alt:
        return alt
    d = read_session(root, sid)
    other = d.get("pid")
    if isinstance(other, int) and other != pid and alive(other) and sessions_mod.registry_entry(other).get("sessionId") == sid:
        return {}
    return d


def others_hp(root, sid, pid):
    """Does another live session run HP tasks of its own in this project (one stopped or paused claims no row)? Live as
    queue.py tells it: its pid, else a file written in the last 12 hours."""
    folder = os.path.join(root, SESSIONS)
    mine = {os.path.basename(session_file(root, n)) for n in (sid, f"{sid}@{pid}") if sid}
    try:
        names = [n for n in os.listdir(folder) if n.endswith(".json") and n not in mine]
    except OSError:
        return False
    for n in names:
        d = read_session(root, n[:-5])
        if not str(d.get("hp") or "").startswith("running "):
            continue
        try:
            if alive(d["pid"]) if d.get("pid") else time.time() - os.path.getmtime(os.path.join(folder, n)) < 12 * 3600:
                return True
        except (OSError, TypeError, ValueError):
            continue
    return False


def apply_limits(defaults, groups, session=None, shared=False):
    """Each table's most tasks at once beside how many are in hand: {HP: {max, running, src}, …}. The limit is the
    session's own (sessions/<id>.json "limits", src "session"; null there means no limit), else the default
    (src "default"); max None: no limit. HP's in hand are every active HP row; only where `shared` says another session
    works the project too, the session's own ("hp": "running 12 15") when it says: alone, that list was found hours old
    (the user, 2026-12-31: "why the HP show 11/24, while another HP show 6/10/24"). Rows are not changed: `held_rows` says which ones a max of 0 holds."""
    session = session or {}
    own = session.get("limits") if isinstance(session.get("limits"), dict) else {}
    hp = session.get("hp") if isinstance(session.get("hp"), str) else ""
    out = {}
    for g, rows in groups.items():
        if g in own:
            mx, src = _count(own[g]), "session"
        else:
            mx, src = defaults.get(g), "default"
        running = sum(1 for r in rows if r["kind"] == "active")
        if g == "HP" and shared and hp.startswith("running"):
            running = len(hp.split()[1:])
        out[g] = {"max": mx, "running": running, "src": src}
    return out


RE_QUEUED = re.compile(r"[\s⏳*`]*queued\b", re.I)


def waits_queued(r):
    """Is a row shown as waiting only for the task it names ("queued: after 542 is done", while 542 is in the tables:
    queue.py's shown_kind)? Its State still says queued: nobody parked it or put it on hold."""
    return r["kind"] == "parked" and bool(RE_QUEUED.match(r.get("state") or ""))


def held_rows(limits, groups):
    """The queued rows of a table whose max is 0: it starts nothing new (the running ones finish), so none reads as
    next."""
    return {r["n"] for g, rows in groups.items() if (limits.get(g) or {}).get("max") == 0
            for r in rows if r["kind"] == "queued"}


def build_lock(root, rel):
    """A build lock named in config.json ("build_lock"): a build beside the app holds it, not the window.
    None when there is none; else {held, who, since}."""
    if not rel or not isinstance(rel, str):
        return None
    path = os.path.realpath(os.path.join(root, rel))
    if not _inside(root, path):       # only inside the project, whatever config.json says
        return None
    if not os.path.isdir(path):
        return {"held": False, "who": None, "since": None}
    try:
        if not os.path.isfile(os.path.join(path, "who")):     # a regular file: never block on a FIFO
            raise OSError
        with open(os.path.join(path, "who")) as f:
            who = f.read(300).strip() or "someone"
    except OSError:
        who = "someone who left no name"
    try:
        since = os.path.getmtime(path)
    except OSError:
        since = None
    return {"held": True, "who": who, "since": since}


def caffeinated(m):
    def probe():
        try:
            return bool(m.caffeinated())
        except BaseException:
            return subprocess.run(["pgrep", "-x", "caffeinate"], capture_output=True).returncode == 0
    return _cached(("caf",), 5, probe)


def awake_holds():
    """{Claude session pid: its keep-awake holds} as queue.py sees them (the worker skill since 2026-11-08: each session
    holds its own `caffeinate -dims -w <its pid>`; 0 is one no session owns). None with no caffeinate, or a queue.py
    from before. Read only: ps, cached 5 s."""
    m = queue_module()
    fn = getattr(m, "awake_holds", None) if m else None
    if not fn:
        return None

    def probe():
        try:
            return fn()
        except BaseException:
            return None
    return _cached(("awake",), 5, probe)


def session_awake(pid, holds=None):
    """{"mine": this session holds one, "others": how many other sessions do}, or None (see awake_holds)."""
    hs = awake_holds() if holds is None else holds
    if hs is None:
        return None
    return {"mine": bool(pid and hs.get(pid)), "others": sum(1 for k in hs if k != pid)}


def app_running(name):
    if not name:
        return None
    return _cached(("app", name), 5, lambda: subprocess.run(["pgrep", "-x", name], capture_output=True).returncode == 0)


# ---- a task's documents: the worker's notes (<root>/.autopilot/worker/<N>.md, the skill's convention) and the lead's
# briefs (<N>-brief.md, <N>-redo2-brief.md …), plus the pictures the notes name. Read-only; served by task number and
# picture index, never by a path from the URL. ----
RE_NOTE = re.compile(r"^(\d{1,4})\.md$")
RE_PIC = re.compile(r"[\w./~-]*[\w-]\.(?:png|jpe?g|webp|gif)\b", re.I)
RE_DIR = re.compile(r"[\w.~-][\w./~-]*/")
PIC_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif"}
DOC_MAX, PIC_MAX, PICS_MAX = 400_000, 40_000_000, 40


def worker_dir(root):
    return os.path.join(root, ".autopilot", "worker")


def notes_index(root):
    """{task number: mtime} of the notes files in the worker folder, looked at most every 3 s."""
    def scan():
        out = {}
        try:
            with os.scandir(worker_dir(root)) as it:
                for e in it:
                    m = RE_NOTE.match(e.name)
                    if m and e.is_file():
                        out[int(m.group(1))] = e.stat().st_mtime
        except OSError:
            pass
        return out
    return _cached(("notes", root), 3, scan)


def _inside(root, p):
    return p.startswith(os.path.realpath(root) + os.sep)


def _read_doc(root, path):
    """A document in the worker folder: only a regular file inside the project (never a link out of it, nor a FIFO)."""
    rp = os.path.realpath(path)
    if not _inside(root, rp):
        return None
    try:
        fd = os.open(rp, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
    except OSError:
        return None
    with os.fdopen(fd, "rb") as f:
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return None
            raw = f.read(DOC_MAX)
        except OSError:
            return None
    return {"name": os.path.basename(path), "mtime": st.st_mtime, "size": st.st_size, "cut": st.st_size > DOC_MAX,
            "text": redact(raw.decode("utf-8", "replace"))}


def notes(root, n, extra=()):
    """Task n's documents, None when it has none: the worker's notes (<N>.md), then the documents its agents' briefs
    name (`extra`: [(path in the project, kind)], from task_docs: its status files, their journals, the lead's briefs
    for it), then its <N>-brief.md briefs, oldest first. Each carries its kind and its path in the project."""
    wd = worker_dir(root)
    real = os.path.realpath(root)
    docs, seen = [], set()

    def put(path, kind):
        rp = os.path.realpath(path)
        d = _read_doc(root, path) if rp not in seen else None
        if d:
            seen.add(rp)
            docs.append(dict(d, kind=kind, path=os.path.relpath(rp, real)))

    put(os.path.join(wd, f"{n}.md"), "notes")
    for rel, kind in extra:
        if kind in ("status", "journal"):
            put(os.path.join(root, rel), kind)
    try:
        names = [x for x in os.listdir(wd) if re.match(rf"^{n}(?:-[\w.-]+)?-brief\.md$", x)]
    except OSError:
        names = []
    paths = sorted((os.path.join(wd, x) for x in names), key=lambda p: _mtime(p))
    for path in paths + [os.path.join(root, rel) for rel, kind in extra if kind == "brief"]:
        put(path, "brief")
    if not docs:
        return None
    pics = [{"i": i, "refs": refs, "name": os.path.basename(p), "size": size}
            for i, (refs, p, size) in enumerate(_doc_pics(root, n, docs[0]) if docs[0]["kind"] == "notes" else [])]
    return {"n": n, "docs": docs, "pics": pics}


def _mtime(path):
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0


# ---- the documents that say how a long task stands, found from the paths its agents' briefs name (the user,
# 2026-11-19: "what is the curreent progress or steps"): a stage rebuild or a design task keeps its own folder's
# status.md and journal.md (`.autopilot/<folder>/`), not the worker's <N>.md, and the lead may brief it in a file of its
# own (`.autopilot/worker/<name>-brief.md`). Only regular files inside the project, read as the notes are. ----
RE_MD = re.compile(r"(?<![\w.~/-])(?:~/|/)?(?:[\w.-]+/)*[\w.-]*[\w-]\.md\b")
RE_STATUS_NAME = re.compile(r"^(?:[\w.-]*[-_])?(?:status|progress)\.md$", re.I)
DOCS_MAX = 8


def task_docs(root, text):
    """[(path in the project, kind)] the text names: kind "status" (a status.md or progress.md, as named), "journal"
    (the journal.md beside one) or "brief" (a brief in the worker folder, "<name>-brief.md"). A status file counts only
    as a path with its folder. The caller keeps the answer a while (a file named may be written later)."""
    if not text:
        return []
    real, wd = os.path.realpath(root), os.path.realpath(worker_dir(root))
    status, briefs, seen = [], [], set()
    for m in RE_MD.finditer(text):
        p = m.group(0)
        name = os.path.basename(p)
        # a bare "status.md" in a brief is the task folder's own, said in passing: only a path with its folder counts
        is_status, is_brief = bool(RE_STATUS_NAME.match(name)) and "/" in p, name.endswith("-brief.md")
        if not (is_status or is_brief):
            continue
        rp = os.path.realpath(os.path.expanduser(p) if p.startswith(("~/", "/")) else os.path.join(root, p))
        if rp in seen or not rp.startswith(real + os.sep) or not os.path.isfile(rp) or (is_brief and os.path.dirname(rp) != wd):
            continue
        seen.add(rp)
        (status if is_status else briefs).append(rp)
        if len(seen) >= DOCS_MAX:
            break
    journals = []
    for rp in status:
        j = os.path.realpath(os.path.join(os.path.dirname(rp), "journal.md"))
        if j not in seen and j.startswith(real + os.sep) and os.path.isfile(j):
            seen.add(j)
            journals.append(j)
    rel = lambda x: os.path.relpath(x, real)
    return [(rel(x), "status") for x in status] + [(rel(x), "journal") for x in journals] + [(rel(x), "brief") for x in briefs]


def docs_mtime(root, docs):
    """The newest change among a task's documents ([(path in the project, kind)]), looked at most every 3 s."""
    key = ("docs_t", root, tuple(rel for rel, _ in docs))
    return _cached(key, 3, lambda: max((_mtime(os.path.join(root, rel)) for rel, _ in docs), default=0) or None)


def notes_pic(root, n, i):
    """(content type, bytes) of the i-th picture task n's notes name, or None."""
    path = os.path.join(worker_dir(root), f"{n}.md")
    try:
        st = os.stat(path)
    except OSError:
        return None
    hit = _pic_cache.get((root, n))
    if hit and hit[0] == (st.st_mtime, st.st_size) and time.time() - hit[1] < 10:
        pics = hit[2]
    else:
        d = _read_doc(root, path)
        pics = _doc_pics(root, n, d) if d else []
    if not 0 <= i < len(pics):
        return None
    path = pics[i][1]
    try:
        with open(path, "rb") as f:
            return PIC_TYPES[os.path.splitext(path)[1].lower()], f.read()
    except (OSError, KeyError):
        return None


def _doc_pics(root, n, d):
    """_pics of a notes document, kept for its version: the reader asks for every thumbnail at once."""
    pics = _pics(root, n, d["text"])
    _pic_cache[(root, n)] = ((d["mtime"], d["size"]), time.time(), pics)
    return pics


def _pics(root, n, text):
    """The pictures the notes name that exist inside the project: [(refs, real path, size)]. A bare name is looked for
    in the project, the worker folder, its <n>/ folder and every folder the notes mention."""
    real_root = os.path.realpath(root)
    inside = lambda p: p.startswith(real_root + os.sep)    # (as _inside, with the root resolved once)
    wd = worker_dir(root)
    dirs = [root, wd, os.path.join(wd, str(n))]
    for m in RE_DIR.finditer(text):
        for base in (root, wd):
            d = os.path.join(base, os.path.expanduser(m.group(0)))
            if d not in dirs and inside(os.path.realpath(d)) and os.path.isdir(d):
                dirs.append(d)
        if len(dirs) > 60:
            break
    out, at = [], {}
    for m in RE_PIC.finditer(text):
        ref = m.group(0)
        if ref in at:            # found, or looked for in vain, already
            continue
        cands = [os.path.expanduser(ref)] if ref.startswith(("/", "~")) else [os.path.join(d, ref) for d in dirs]
        for c in cands:
            rp = os.path.realpath(c)
            if inside(rp) and os.path.splitext(rp)[1].lower() in PIC_TYPES and os.path.isfile(rp):
                size = os.path.getsize(rp)
                if size > PIC_MAX:
                    break
                k = next((j for j, o in enumerate(out) if o[1] == rp), None)
                if k is None:
                    if len(out) >= PICS_MAX:
                        break
                    out.append(([ref], rp, size))
                    k = len(out) - 1
                else:
                    out[k][0].append(ref)
                at[ref] = k
                break
        else:
            at[ref] = None
    return out


def read(root):
    """The WTS model for one project root. Calls only queue.py's readers, never a writer."""
    m = queue_module()
    if m is None:
        return {"root": root, "error": _mod["error"], "raw": _raw_wts(root)}
    qpath = os.path.join(root, ".autopilot", "worker", "queue.md")
    try:
        before = os.stat(qpath)
        q = m.Queue(root)
        rows = q.rows()
        after = os.stat(qpath)
        prev = _last_good.get(root)
        torn = (before.st_mtime_ns, before.st_size) != (after.st_mtime_ns, after.st_size) or after.st_size == 0
        settled = time.time_ns() - after.st_mtime_ns > 2_000_000_000     # untouched for 2 s: not mid-rewrite
        if prev and (torn or (len(rows) < prev[0] * 0.8 and not settled)):
            return prev[1]           # read during a rewrite: show the last good table this tick
        pinned = q.pinned()
        nidx = notes_index(root)
        state = said = q.read_state()
        if hasattr(q, "rows_state"):     # an old "stopped" gives way to the rows in progress, as in hp_line
            state = q.rows_state(state)
        groups, states = {}, {}
        # the kind a row is shown as: "queued: after 542 is done" while 542 is open is a waiting row (queue.py's
        # shown_kind, 2026-12-14), so the waiting block reads as one; an older queue.py: the State's own kind
        ons = m.open_numbers(q) if hasattr(m, "open_numbers") else None
        kind_of = (lambda r: m.shown_kind(q, r, ons)) if hasattr(m, "shown_kind") else m.Queue.kind
        for pri in getattr(m, "PRIS", PRIS):
            mine = [r for r in rows if r["pri"] == pri and r["n"] not in pinned]
            by_n = {r["n"]: r for r in mine}
            out = []
            # table_rows gives the exact rows and order of `wts`: (n, title, runs_on, status, accepted)
            for n, title, runs_on, status, acc in m.table_rows(q, mine, False):
                r = by_n.get(int(n))
                status = status.replace(" · reviewed by me", "")   # every done row is reviewed: only the exceptions are worth showing
                out.append({"n": int(n), "title": redact(title), "runs_on": runs_on, "status": redact(status), "acc": acc,
                            "kind": kind_of(r) if r else "other", "state": _clip(redact(r["state"]) if r else "", 300),
                            "task": _clip(redact(_plain(r["task"])) if r else "", 600), "notes": nidx.get(int(n)),
                            # an AG row's agent lives in one lead session: the one that filed it
                            "owner": q.owner(int(n)) if pri == "AG" and hasattr(q, "owner") else ""})
                if r:
                    states[int(n)] = _clip(redact(r["state"]), STATE_MAX)    # whole, for the Agent tab (not in the model)
            groups[pri] = out
        # History (the user, 2026-11-14: "any accepted, or aborted task goes to there"): queue.py orders it, newest first;
        # the newest few ride along, the rest come from /api/history when asked
        hist = m.history_rows(q) if hasattr(m, "history_rows") else None
        per_session = hasattr(q, "read_session")
        defaults = limit_defaults(q.cfg, per_session)
        # the window slots: "locks" (a list, two game windows side by side) or the one "lock"; older queue.py has only the one
        if hasattr(q, "lock_paths"):
            lock_paths = q.lock_paths()
        else:
            lock_paths = [os.path.join(root, r) for r in [q.cfg.get("lock", ".autopilot/run.lock")] if r]
        # none: "lock": "" says the project has no shared window (a web tool tested in its own browser)
        slots = []
        for path in lock_paths:
            who = q.one_lock_text(path) if hasattr(q, "one_lock_text") else q.lock_text()
            since = None
            if who:
                try:
                    since = os.path.getmtime(path)
                except OSError:
                    pass
            # reserved: kept for the user's shows (a file <lock>.reserved): no worker takes it, held or not
            slots.append({"name": os.path.basename(path), "held": bool(who), "who": who, "since": since, "holder": None,
                          "reserved": os.path.isfile(path + ".reserved")})
        res = {
            "build": build_lock(root, q.cfg.get("build_lock")),
            "root": root, "error": None, "app": q.cfg.get("app_process") or None,
            "app_running": app_running(q.cfg.get("app_process")),
            "hp_line": m.hp_line(q), "state_file": state, "state_said": said,
            "modes": {"MP": q.group_mode("MP"), "LP": q.group_mode("LP")},
            "caffeinate": caffeinated(m),
            "lock_paths": lock_paths,
            # held: any slot is; full: none is free for a worker (each held or reserved), so an agent that needs one waits
            "window": {"held": any(x["held"] for x in slots), "full": bool(slots) and all(x["held"] or x["reserved"] for x in slots),
                       "slots": slots, "waiters": [],
                       "line": waiting_line(root, q.cfg.get("window_queue") or WINDOW_QUEUE)},
            "groups": groups, "states": states, "limit_defaults": defaults, "per_session": per_session,
            "limits": apply_limits(defaults, groups),    # a lead's own limits replace these (model: session_limits)
            "worker_model": q.cfg.get("worker_model"),
            "history": [_hist(h, nidx) for h in hist[:HISTORY_SHOWN]] if hist is not None else None,
            "history_n": len(hist) if hist is not None else 0,
            "closed": {h["n"]: h["pri"] for h in hist} if hist else {},     # the model's own (a helper of a closed task)
        }
        _last_good[root] = (len(rows), res)
        return res
    except BaseException as e:
        return {"root": root, "error": f"queue.py read failed: {e}", "raw": _raw_wts(root)}


HISTORY_SHOWN = 50      # closed rows in every update; the rest only when the page asks (one project has over 300)
STATE_MAX = 8000        # a row's whole State, as the Agent tab's Task section shows it (the model carries its first 300)
TASK_MAX = 64000        # a row's whole Task cell, every addendum, as the task view shows it (the model carries its first 600)
_task_cache = {}        # (root, n) -> (time, row): the rows a task view asked for lately


def task(root, n):
    """Task n's whole row, for the task view (asked for only while it is open): its Task cell with every addendum
    (Markdown kept), its whole State, its Accepted cell, its table, kind, title and model. Any row, closed ones too;
    None when there is no queue or no such row. Read at most every 2 s per row."""
    m = queue_module()
    if m is None or not is_project(root):
        return None
    hit = _task_cache.get((root, n))
    if hit and time.time() - hit[0] < 2:
        return hit[1]
    try:
        q = m.Queue(root)
        r = next((x for x in q.rows() if x["n"] == n), None)
        out = None if r is None else {
            "n": n, "pri": r["pri"], "kind": m.shown_kind(q, r) if hasattr(m, "shown_kind") else m.Queue.kind(r),
            "title": redact(m.title_of(q, r)) if hasattr(m, "title_of") else "",
            "runs_on": m.runs_on(q, r) if hasattr(m, "runs_on") else "",
            "task": _clip(redact(r["task"]), TASK_MAX), "state": _clip(redact(r["state"]), STATE_MAX),
            "acc": "" if r["acc"].strip() in ("", "-", "—") else _clip(redact(r["acc"].strip()), 600)}
    except BaseException:    # a queue.py that fails (even by sys.exit) must not stop the server
        out = None
    if len(_task_cache) >= 64:
        _task_cache.clear()
    _task_cache[(root, n)] = (time.time(), out)
    return out


def _hist(h, nidx):
    return {"n": h["n"], "pri": h["pri"], "title": _clip(redact(h["title"]), 90), "ok": h["ok"], "date": h["date"],
            "time": h["time"], "why": _clip(redact(h["why"]), 160), "notes": nidx.get(h["n"])}


def history(root):
    """Every closed row of a project, newest first (None when there is no queue or queue.py has no History)."""
    m = queue_module()
    if m is None or not hasattr(m, "history_rows") or not is_project(root):
        return None

    def load():
        try:
            nidx = notes_index(root)
            return [_hist(h, nidx) for h in m.history_rows(m.Queue(root))]
        except BaseException:
            return None
    return _cached(("history", root), 3, load)


_raw_cache = {}
# ccprobe is no Claude session, even when started from one: queue.py run without a session's variables reads any
# project's queue as an onlooker (it refuses a session another project's root: the user, 2026-11-22)
ONLOOKER = {k: v for k, v in os.environ.items() if k not in ("CLAUDE_PID", "CLAUDE_CODE_SESSION_ID")}


def _raw_wts(root):
    """Fallback: the text `queue.py wts` prints, at most every 10 s."""
    hit = _raw_cache.get(root)
    if hit and time.time() - hit[0] < 10:
        return hit[1]
    try:
        out = subprocess.run(["python3", QUEUE_PY, "--root", root, "wts"], capture_output=True, text=True, timeout=5,
                             env=ONLOOKER).stdout
    except (OSError, subprocess.SubprocessError):
        out = ""
    _raw_cache[root] = (time.time(), out)
    return out


def _plain(s):
    return re.sub(r"\*\*|`", "", s)


def _clip(s, n):
    return s if len(s) <= n else s[: n - 1] + "…"
