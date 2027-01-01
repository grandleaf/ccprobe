"""One collector tick: sessions + transcripts + WTS → the JSON model the page draws (DESIGN.md §10)."""
import collections
import glob
import hashlib
import json
import os
import re
import threading
import time

from . import alerts as alerts_mod
from . import feed as feed_mod
from . import plan as plan_mod
from . import sessions as sessions_mod
from . import tokens as tokens_mod
from . import wts as wts_mod
from .agents import Router, Shared, StepLog, Transcript, agent_state, lead_state, read_brief, read_meta
from .redact import clip, redact

VERSION = "1.0.0"
MAIN_BACKFILL, MAIN_MAX = 8 << 20, 64 << 20
AGENT_BACKFILL, AGENT_MAX = 2 << 20, 32 << 20
HISTORY_S = 2 * 3600            # how far back a transcript is read on first sight (time-based, capped in bytes)
# "Task 74: Part 5 rebuild", "MP 141b: widgets", "HP 135 redo: …" (anchored at the start: audit minor 4). Only a
# letter suffix or a redo word may come before the colon: "MP 141 advisor:" is a helper's, "Task 2026-10-24 notes:" none
RE_AGAIN = r"[A-Za-z]?(?i:\s+\(?(?:(?:redo|retry|rerun|again|fix)(?:\s*#?\d+)?|(?:round|take|part)\s*#?\d+|v\d+)\)?)?\s*:"
RE_TASK = re.compile(r"^(?:Task|MP|LP|HP|AG)\s*#?(\d{1,4})" + RE_AGAIN)
# a name may carry a round: a letter ("mp141b") or r<N> ("hp128r3", redo 3)
RE_NAME_TASK = re.compile(r"^(?:mp|lp|hp|ag|task)(\d{1,4})(?:[a-z]|r\d{1,2})?$", re.I)    # meta.name "mp111"
RE_HP_NAME = re.compile(r"^hp(\d{1,4})(?:[a-z]|r\d{1,2})?$", re.I)       # the HP worker, one fresh agent per task: "hp154"
RE_HP_DESC = re.compile(r"^HP\s*#?(\d{1,4})" + RE_AGAIN)        # or, started without a name: "HP 163: …", "HP 135 redo: …"
RE_HP_DESC_NAME = re.compile(r"^hp(\d{1,4})(?:[a-z]|r\d{1,2})?\s*:", re.I)    # or described by the name it lacks: "hp178b: …"
RE_DESC_NAME = re.compile(r"^([a-z]+\d{1,4}(?:[a-z]|r\d{1,2})?)\s*:", re.I)   # a description led by an agent name
RE_WHO_ROW = re.compile(r"^(?:MP|LP|HP|AG|task)\s*(\d{1,4})(?:[a-z]|r\d{1,2})?\b", re.I)   # "HP 183 …", "hp183c capture …"
HOT_S = 60
DEAD_KEEP_S = 600
LIVE = ("running", "thinking", "polling", "waiting_window")
# queue.py's short_status for a done row the lead has not reviewed: "🔍 to review 22:50", or "🔍 <head> · to review";
# not the words anywhere ("✅ sent to review board")
RE_TO_REVIEW = re.compile(r"(?:^|[🔍·])\s*to review\b")
RE_MSG_ID = re.compile(r"([\w-]{1,64})>([\w-]{1,64})@(spawn|\d{1,12}\.\d{3})")   # a message's id in the model
DOCS_S = 30             # how long the documents an agent's brief names are kept before a fresh look
TEAM_MAX = 300          # agents listed for one task


class Collector:
    def __init__(self, window_s=6 * 3600, ctx_max=1_000_000):
        self.window_s = window_s
        self.ctx_max = ctx_max
        self.tmux = sessions_mod.Tmux()
        self.trs = {}            # transcript path (+ "\0<home>\0<every home>" for one process's share) -> Transcript
        self.metas = {}          # meta path -> (mtime, dict)
        self.homes = {}          # agent transcript path -> the folder it began in (its first entry's cwd), or None
        self.sharers = {}        # shared transcript (real path) -> every sharer's home seen while it is registered
        self.dead_since = {}     # session id -> first time seen dead
        self.uids = {}           # pid -> its id in the model, kept while it is registered (_unique_ids)
        self.mem = alerts_mod.Memory()
        self.lock = threading.Lock()
        self.tr_lock = threading.Lock()   # held while a reducer changes; /api/agent reads one between updates
        self.where = {}          # (session id, agent id or "lead") -> (key in trs, project dir, transcript path, split)
        self.model = None
        self.digest = None
        self._json, self._json_for = None, None
        self.started = time.time()
        self.stopping = False
        self.changed = threading.Event()
        self.last_error = None
        self.books = tokens_mod.Books(os.path.join(sessions_mod.CLAUDE, "projects"))   # token counts, on their own thread
        self.feed = feed_mod.Feed()   # the Events tab: what changed from tick to tick
        # a task's own documents (wts.task_docs), learnt from its agents' briefs and kept while ccprobe runs, so they
        # stay found after its agents leave the view: (root, task) -> [(path in the project, kind)]
        self.task_docs = {}
        self.docs_tried = {}     # (root, task) -> when an open task with no agent in view last had its briefs read
        self.doc_cache = {}      # transcript path -> (when, the documents its brief names)
        self.teams = {}          # session id -> {task: every agent it had}, for the Agent tab's Task section
        self.row_states = {}     # session id -> {task: its whole State}
        self.steplogs = collections.OrderedDict()   # transcript path -> StepLog, the few asked for lately
        self.steps_lock = threading.Lock()

    # --- the tick -------------------------------------------------------------------------------------------
    def tick(self):
        t0 = time.time()
        now = t0
        out = []
        self._sessions(out, now)
        self._finish(out, t0, now)
        return self.model

    def _sessions(self, out, now):
        regs = list(sessions_mod.discover(self.tmux))
        # two processes on one conversation (resumed in another folder, then continued in its own: the user, 2026-11-19,
        # two sessions "are highlighted in the left pane"): one id each. The first started keeps
        # the conversation's id, so its selection holds; a later one is <id>@<pid>
        self.uids = {s["pid"]: s["uid"] for s in _unique_ids(regs, self.uids)}
        kept = []
        for s in regs:
            sid = s["uid"]
            if not s["alive"]:
                first = self.dead_since.setdefault(sid, now)
                if now - first > DEAD_KEEP_S:
                    continue
            else:
                self.dead_since.pop(sid, None)
            if not os.path.exists(s["transcript"]):
                found = glob.glob(os.path.join(sessions_mod.CLAUDE, "projects", "*", f"{s.get('sessionId') or sid}.jsonl"))
                if found:   # a conversation resumed in another folder is written where it began (or a long path was
                    s["transcript"] = found[0]          # hashed): find it by session id
                    s["subagents"] = os.path.join(found[0][:-6], "subagents")
            kept.append(s)
        _split_shared(kept, self.sharers)
        for s in kept:
            sid = s["uid"]
            try:
                out.append(self.session_model(s, now))
            except Exception as e:  # one broken session must not blank the others
                out.append({"id": sid, "pid": s["pid"], "alive": s["alive"], "project": os.path.basename(s["cwd"]),
                            "cwd": s["cwd"], "error": f"{type(e).__name__}: {e}", "agents": [], "edges": [],
                            "messages": [], "events": {}, "lead": None, "wts": None, "status": s.get("status"),
                            "tmux": s.get("tmux"), "version": s.get("version"), "status_since": 0})

    def _finish(self, out, t0, now):
        shown = {x["id"] for x in out}
        for d in (self.teams, self.row_states):
            for k in [k for k in d if k not in shown]:
                del d[k]
        rank = lambda x: -sum(1 for a in [x.get("lead") or {}] + (x.get("agents") or []) if (a.get("state") or {}).get("key") in LIVE)
        out.sort(key=lambda x: (not x.get("alive"), rank(x), x.get("project") or ""))
        alerts = alerts_mod.compute(out, now, self.mem)
        try:
            self.feed.observe(out, alerts, now)   # also gives each session its `feed` summary
        except Exception as e:                  # the events must never stop the dashboard
            self.last_error = f"feed: {type(e).__name__}: {e}"
        unknown, stats = {}, {"decode_errors": 0, "big_lines": 0, "skipped": 0}
        tails = set()
        for tr in self.trs.values():
            for k, v in tr.unknown.items():
                unknown[k] = unknown.get(k, 0) + v
            if id(tr.tail) not in tails:          # a shared transcript's sharers read it once
                tails.add(id(tr.tail))
                for k in stats:
                    stats[k] += tr.tail.stats.get(k, 0)
        model = {
            "v": 1, "now": now,
            "server": {"version": VERSION, "started": self.started, "tick_ms": 0, "window_s": self.window_s,
                       "history_s": HISTORY_S, "error": self.last_error, "parser": dict(stats, unknown_types=unknown)},
            "sessions": out, "alerts": alerts, "tokens_today": self.books.today(), "plan": plan_mod.read(),
            "pause_at": plan_mod.read_pause(now),
        }
        # the change hash leaves out the clock, so an idle system pushes nothing new (audit minor 7)
        # pause-at and the plan's figures count too: once every session is paused, nothing else changes (its beat, each
        # minute, does not)
        pa = {k: v for k, v in (model["pause_at"] or {}).items() if k != "beat"}
        used = [(w["key"], round(w["used"]), w["resets_at"]) for w in (model["plan"] or {}).get("windows", [])]
        body = json.dumps({"s": out, "a": alerts, "p": pa, "u": used}, sort_keys=True, default=str)
        digest = hashlib.sha1(re.sub(r'"(now|since)": [0-9.]+', "", body).encode()).hexdigest()
        model["server"]["tick_ms"] = round((time.time() - t0) * 1000)
        with self.lock:
            self.model = model
            self.digest = digest
        self._gc()

    def feed_for(self, sid):
        """The Events tab's list for one session, newest first (None when the session is not in view)."""
        with self.lock:
            s = next((x for x in (self.model or {}).get("sessions", []) if x["id"] == sid), None)
        return {"items": self.feed.for_session(s)} if s else None

    def agent_detail(self, sid, aid):
        """The agent panel's detail for one agent (None when it is not in view)."""
        with self.tr_lock:
            hit = self.where.get((sid, aid))
            tr = self.trs.get(hit[0]) if hit else None
            if tr is None:
                return None
            d = tr.detail(time.time(), rel=hit[1])
        if aid == "lead":
            d["report"] = None                    # the lead's first prompt is just where the session began
        else:
            d["brief"] = tr.brief()               # a file read (once): outside the lock
            n = self._task_n(sid, aid)
            if n is not None:                     # its task: the whole State and every agent the task had
                d["task_n"] = n
                d["task_state"] = (self.row_states.get(sid) or {}).get(n)
                d["team"] = (self.teams.get(sid) or {}).get(n)
        return d

    def _task_n(self, sid, aid):
        """The task an agent in the model works on: its own row's, else the one it helps."""
        with self.lock:
            s = next((x for x in (self.model or {}).get("sessions", []) if x["id"] == sid), None)
            a = next((x for x in (s or {}).get("agents") or [] if x["id"] == aid), None)
        return None if a is None else a["task"] if a.get("task") is not None else a.get("helps")

    def message(self, sid, mid):
        """One message's whole text {t, kind, text}, by its id in the model ("<from>><to>@<time>"; a spawn's text is the
        brief the agent was started with). None when it is not in view."""
        m = RE_MSG_ID.fullmatch(mid or "")
        if not m:
            return None
        src, to, at = m.groups()
        with self.tr_lock:
            hit = self.where.get((sid, to if at == "spawn" else src))
            tr = self.trs.get(hit[0]) if hit else None
            if tr is None:
                return None
            if at != "spawn":
                x = next((x for x in reversed(tr.messages) if f"{x['t']:.3f}" == at), None)
                return {"t": x["t"], "kind": x["kind"], "text": x.get("text") or x["summary"]} if x else None
        b = tr.brief()                            # a file read (once): outside the lock
        return {"t": b["t"], "kind": "spawn", "text": b["text"]} if b else None

    def steps(self, sid, aid, after=None):
        """Every step of one agent (or the lead) in view, from its transcript (agents.StepLog); from `after` on if given."""
        with self.tr_lock:
            hit = self.where.get((sid, aid))
        if not hit:
            return None
        with self.steps_lock:                     # the map only: a read (up to 32 MB) must not hold up the tick's _gc
            key = _tr_key(hit[2], ("", hit[3][1])) if hit[3] else hit[2]   # sharers read a shared one once
            log = self.steplogs.pop(key, None) or StepLog(hit[2], hit[3][1] if hit[3] else None)
            self.steplogs[key] = log
            while len(self.steplogs) > 12:
                self.steplogs.popitem(last=False)
        with log.lock:
            log.read()
            return log.since(after, hit[3][0] if hit[3] else None)

    def _root(self, sid):
        with self.lock:
            s = next((x for x in (self.model or {}).get("sessions", []) if x["id"] == sid), None)
        return (s.get("wts") or {}).get("root") if s else None

    def notes(self, sid, n):
        """Task n's notes, its own documents, briefs and the pictures the notes name (None when the session has no
        queue or the task none)."""
        root = self._root(sid)
        return wts_mod.notes(root, n, self.task_docs.get((root, n)) or ()) if root else None

    def task(self, sid, n):
        """Task n's whole row and every agent it had, for the task view (None when the session has no queue or no
        such row)."""
        root = self._root(sid)
        d = wts_mod.task(root, n) if root else None
        if d is None:
            return None
        return dict(d, team=(self.teams.get(sid) or {}).get(n))

    def history(self, sid):
        """Every closed row of the session's queue, newest first (None when it has no queue)."""
        root = self._root(sid)
        rows = wts_mod.history(root) if root else None
        return {"rows": rows} if rows is not None else None

    def notes_pic(self, sid, n, i):
        root = self._root(sid)
        return wts_mod.notes_pic(root, n, i) if root else None

    def snapshot(self):
        with self.lock:
            return self.model, self.digest

    def snapshot_json(self):
        """The current model as JSON, serialized once per tick however many clients ask (None before the first tick)."""
        with self.lock:
            if self.model is None:
                return None
            if self._json_for is not self.model:
                self._json, self._json_for = json.dumps(self.model, default=str), self.model
            return self._json

    # --- transcripts ----------------------------------------------------------------------------------------
    def transcript(self, path, backfill, max_backfill, split=None):
        key = _tr_key(path, split)
        tr = self.trs.get(key)
        if tr is None:
            if split:   # one reader for every sharer: a sharer's part is found through another's, or all are made now
                home, homes = split
                sib = next((self.trs[k] for k in (_tr_key(path, (h, homes)) for h in homes) if k in self.trs), None)
                shared = sib.shared if sib is not None else Shared(path, backfill, homes, since=time.time() - HISTORY_S,
                                                                   max_backfill=max_backfill)
                tr = self.trs[key] = shared.part(home)
            else:
                tr = self.trs[key] = Transcript(path, backfill, since=time.time() - HISTORY_S, max_backfill=max_backfill)
        with self.tr_lock:        # /api/agent reads a reducer between its updates
            tr.update()
        tr.seen_at = time.time()
        return tr

    def home_of(self, path):
        """The folder an agent began in: the cwd of the first entry in its transcript's head (read once)."""
        if path not in self.homes:
            cwd, budget = None, 262144          # line by line: the first entry (the brief) has it, so one line is read
            try:
                with open(path, "rb") as f:
                    while budget > 0 and cwd is None:
                        line = f.readline(budget)
                        if not line:
                            break
                        budget -= len(line)
                        try:
                            d = json.loads(line)
                        except ValueError:
                            continue
                        if isinstance(d, dict) and isinstance(d.get("cwd"), str) and d["cwd"]:
                            cwd = d["cwd"]
            except OSError:
                return None
            if cwd is None and budget > 0:
                return None                     # no entry with a folder yet: asked again next tick
            self.homes[path] = cwd
            if len(self.homes) > 4000:
                self.homes.pop(next(iter(self.homes)))
        return self.homes[path]

    def meta(self, path):
        try:
            mt = os.path.getmtime(path)
        except OSError:
            return {}
        hit = self.metas.get(path)
        if hit and hit[0] == mt:
            return hit[1]
        d = read_meta(path)
        self.metas[path] = (mt, d)
        return d

    def _gc(self):
        now = time.time()
        for p in [p for p, (t, _) in self.doc_cache.items() if now - t > 600]:
            del self.doc_cache[p]
        with self.steps_lock:
            for p in [p for p, log in self.steplogs.items() if now - log.used > 600]:
                del self.steplogs[p]
        cutoff = now - 120
        with self.tr_lock:
            for p in [p for p, tr in self.trs.items() if getattr(tr, "seen_at", 0) < cutoff]:
                del self.trs[p]
            for k in [k for k, v in self.where.items() if v[0] not in self.trs]:
                del self.where[k]

    # --- one session ----------------------------------------------------------------------------------------
    def session_model(self, s, now):
        sid = s.get("uid") or s.get("sessionId") or str(s["pid"])
        split = s.get("split")
        main = self.transcript(s["transcript"], MAIN_BACKFILL, MAIN_MAX, split) if os.path.exists(s["transcript"]) else None
        if main:
            self.where[(sid, "lead")] = (_tr_key(s["transcript"], split), s["cwd"], s["transcript"], split)
        w = wts_mod.read(s["cwd"]) if wts_mod.is_project(s["cwd"]) else None
        wok = bool(w and not w.get("error"))
        rows = {}
        if wok:
            for pri, rs in w["groups"].items():
                for r in rs:
                    rows[r["n"]] = dict(r, group=pri)
        # a helper of a task that has closed is still that task's (adv341b after 341 is accepted), not an agent to file
        helps_rows = {**{n: {"group": g, "kind": "closed"} for n, g in (w.get("closed") or {}).items()}, **rows} if wok else rows
        lock_names = tuple(os.path.basename(p) for p in w["lock_paths"]) if wok and w.get("lock_paths") else ()

        # every agent file (stat only); the ones in view get tailed
        cands = []
        try:
            with os.scandir(s["subagents"]) as it:
                for e in it:
                    if e.name.startswith("agent-") and e.name.endswith(".jsonl"):
                        st = e.stat()
                        cands.append({"id": e.name[6:-6], "path": e.path, "mtime": st.st_mtime,
                                      "birth": getattr(st, "st_birthtime", st.st_mtime),
                                      "meta": self.meta(e.path[:-6] + ".meta.json")})
        except OSError:
            pass
        if split:   # the agents folder is the conversation's: each process has the agents begun in its own folder
            who = Router(split[1])
            cands = [c for c in cands if who.owner(self.home_of(c["path"]) or "") in (split[0], None)]
        cands.sort(key=lambda c: c["birth"])
        latest_by_name, who_names = {}, {}
        for c in cands:
            if c["meta"].get("name"):
                latest_by_name[c["meta"]["name"]] = who_names[c["meta"]["name"].lower()] = c["id"]
            elif mm := RE_DESC_NAME.match(c["meta"].get("description") or ""):   # unnamed, described by a name: "hp183c: …"
                who_names[mm.group(1).lower()] = c["id"]
        # the HP workers: for each running HP task ("running 128 171": more than one may run), the newest agent for it,
        # named for it ("hp135", "hp128r3" for redo 3) or, started without a name, described as it ("HP 135 redo: …", "hp178b: …"),
        # so a redo replaces the first round's agent; else the newest hp<N> (or a "worker" from before the skill named
        # them by task); every other HP agent is retired. worker_id is the first task's.
        hp_running = []
        if wok:
            m = re.match(r"running((?:\s+\d+)+)", w.get("state_file") or "")
            hp_running = [int(x) for x in m.group(1).split()] if m else []
        workers = []
        if wok:
            # a paused or stopped worker is still its task's worker (the state file then says only "paused"): every HP
            # row still open (paused, parked, asking) has one too, after the running ones
            hp_tasks = hp_running + [n for n, r in rows.items() if r["group"] == "HP" and n not in hp_running
                                     and r["kind"] in ("active", "paused", "parked", "asks")]
            for hp_n in hp_tasks:                # cands are oldest first: the last match is the newest
                mine = [c for c in cands if ((mm := RE_HP_NAME.match(c["meta"].get("name") or "")) and int(mm.group(1)) == hp_n)
                        or _hp_of_desc(c["meta"], rows) == hp_n]
                # Claude Code's own word: a finished (or stopped) round gives way
                live = [c for c in mine if not (c["meta"].get("finished") or c["meta"].get("stoppedByUser"))]
                if mine:
                    workers.append((live or mine)[-1]["id"])
            if not workers:
                hp_named = [c for c in cands if _is_worker_name(c["meta"].get("name"))]
                workers = [hp_named[-1]["id"]] if hp_named else []
        worker_id = workers[0] if workers else None
        in_view = [c for c in cands if now - c["mtime"] <= self.window_s or c["id"] in workers]
        trs = {c["id"]: self.transcript(c["path"], AGENT_BACKFILL, AGENT_MAX) for c in in_view}
        for c in in_view:
            self.where[(sid, c["id"])] = (c["path"], s["cwd"], c["path"], None)
        ids = set(trs)

        # row binding: the HP worker by the state file; others by name ("mp111"), anchored description, own writes
        task_of = {}
        for c in in_view:
            aid, meta = c["id"], c["meta"]
            n = hp_running[0] if hp_running and aid == worker_id and meta.get("name") == "worker" else None   # an hp<N> says its own task
            for rx, src in ((RE_NAME_TASK, meta.get("name") or ""), (RE_TASK, meta.get("description") or "")):
                if n is None:
                    mm = rx.match(src)
                    n = int(mm.group(1)) if mm else None
            if n is None:
                n = _hp_of_desc(meta, rows)
            if n is None and trs[aid].qstate:
                n = trs[aid].qstate[-1]["n"]
            if n is not None and n in rows:
                task_of[aid] = n
        agent_of_row = {}
        for c in in_view:                     # newest agent wins a row; a worker always keeps its HP row
            n = task_of.get(c["id"])
            if n is not None and agent_of_row.get(n) not in workers:
                agent_of_row[n] = c["id"]
        for aid in list(task_of):
            if agent_of_row.get(task_of[aid]) != aid:
                task_of.pop(aid)

        # the window holders, one per held slot: whoever last wrote the literal start of its `who` text (audit M1)
        win = w["window"] if wok else {}
        slots = [dict(x, holder=_holder(x["who"] or "", main, trs, task_of, who_names, worker_id) if x["held"] else None)
                 for x in win.get("slots") or []]
        held_by = {}            # holder -> the slots it holds (a perf run or a build's swap takes them all)
        for i, x in enumerate(slots):
            if x["holder"]:
                held_by.setdefault(x["holder"], []).append(i)
        # the waiting line: a run waiting for a slot inside a script (its Bash call just looks busy) left a ticket
        line = [dict(x, holder=_holder(x["who"], main, trs, task_of, who_names, worker_id)) for x in win.get("line") or []]
        in_line = {x["holder"]: x for x in reversed(line) if x["holder"]}      # the oldest ticket per agent

        def resolve(to):
            if not to:
                return None
            if to in ("main", "lead"):
                return "lead"
            if to in ids:
                return to
            aid = latest_by_name.get(to)
            return aid if aid in ids else None

        # messages: sends (exact ids from the result when the target was revived), hand-backs (to whoever received
        # them, falling back to the parent) and spawns
        recv_handback = []          # (t, receiver, sender id)
        for rid, tr in ([("lead", main)] if main else []) + list(trs.items()):
            for r in tr.received:
                if r["handback"] and r["sender"]:
                    recv_handback.append((r["t"], rid, r["sender"]))
        parent_of = {c["id"]: (c["meta"].get("parentAgentId") if c["meta"].get("parentAgentId") in ids else "lead") for c in in_view}
        msgs = []
        for src, tr in ([("lead", main)] if main else []) + list(trs.items()):
            for m in tr.messages:
                if now - m["t"] > self.window_s:
                    continue
                if m["kind"] == "send":
                    to = m.get("to_id") if m.get("to_id") in ids else resolve(m["to"])
                else:
                    near = [(t - m["t"], r) for (t, r, snd) in recv_handback if snd == src and 0 <= t - m["t"] <= 600]
                    to = min(near)[1] if near else parent_of.get(src, "lead")
                if to and (to == "lead" or to in ids) and to != src:
                    msgs.append({"id": f"{src}>{to}@{m['t']:.3f}", "t": m["t"], "from": src, "to": to, "kind": m["kind"],
                                 "summary": m["summary"]})
        for c in in_view:
            msgs.append({"id": f"{parent_of[c['id']]}>{c['id']}@spawn", "t": c["birth"], "from": parent_of[c["id"]], "to": c["id"],
                         "kind": "spawn", "summary": clip(redact(c["meta"].get("description") or ""), 80)})
        msgs = sorted((m for m in msgs if now - m["t"] <= self.window_s), key=lambda m: m["t"])[-200:]

        talked = {}                 # agent -> last time it sent or got a message (spawns aside, and its own hand-back:
        for m in msgs:              # handing back is how a turn ends, not a conversation it waits on)
            if m["kind"] != "spawn":
                for x in (m["from"], m["to"]):
                    if not (m["kind"] == "handback" and x == m["from"]):
                        talked[x] = max(talked.get(x, 0), m["t"])

        names = {c["id"]: c["meta"].get("name") for c in in_view}
        stopped = {}                # agent id -> (when, by whom) it was stopped with TaskStop
        for src, tr in ([("lead", main)] if main else []) + list(trs.items()):
            for tid, t in tr.stops.items():
                if tid in ids and t > stopped.get(tid, (0, None))[0]:
                    stopped[tid] = (t, src)

        nidx = wts_mod.notes_index(w["root"]) if wok else {}
        agents = []
        for c in in_view:
            aid, meta, tr = c["id"], c["meta"], trs[c["id"]]
            n = task_of.get(aid)
            notes = _notes_of(n, meta, nidx)
            row = rows.get(n) if n is not None else None
            row_open = (row["kind"] in wts_mod.OPEN) if row else None
            st = agent_state(tr, now, alive=s["alive"], lock_names=lock_names, is_holder=aid in held_by, row_open=row_open,
                             row_waits_window=bool(row and "waiting for the window" in row["status"]),
                             recently_messaged=bool(tr.bg_pending) or now - talked.get(aid, 0) < 1800)
            if aid in in_line and aid not in held_by and st["key"] in ("running", "polling", "thinking", "stuck", "ended_bg"):
                st = {"key": "waiting_window", "label": "waiting for the window", "since": in_line[aid]["since"],
                      "detail": "its background job is in the waiting line" if st["key"] == "ended_bg" else "in the waiting line",
                      "via": "line"}
            stop_t, stopper = stopped.get(aid, (0, None))
            if stop_t and tr.last_ts <= stop_t + 5 and st["key"] != "dead":   # nothing since the stop: it was not woken again
                by = "the lead" if stopper == "lead" else (names.get(stopper) or "another agent")
                st = {"key": "ended", "label": f"stopped by {by}", "since": stop_t, "detail": "", "sub": "stopped"}
            # a row paused or parked on purpose: an agent that is not at work there is paused (by hand) or on hold
            # (waiting for something else), whatever its last turn said. A row still "queued: after N" was not put on hold:
            # an agent silent mid-turn there is stuck
            if row and row["kind"] in ("paused", "parked") and st["key"] in ("ended", "stuck", "unknown") and st.get("sub") != "stopped" \
                    and not (st["key"] == "stuck" and wts_mod.waits_queued(row)):
                if row["kind"] == "paused":
                    st = {"key": "parked", "label": "paused", "since": st["since"], "detail": "its row says so", "sub": "paused"}
                else:
                    head = re.sub(r"^[^\w]+", "", row["status"]).split(":")[0].strip() or "on hold"
                    st = {"key": "parked", "label": clip(head, 40), "since": st["since"], "detail": "its row says so", "sub": "hold"}
            if aid in held_by and st["key"] in ("running", "polling", "waiting_window"):
                mine = held_by[aid]
                st = dict(st, key="running", label=_holds(mine, len(slots)) + " · " + _dur(now - min(slots[i]["since"] or now for i in mine)))
            elif st["key"] == "waiting_window" and len(slots) > 1:
                st = dict(st, label="waiting for a window")
            role = "worker" if aid in workers else (row["group"].lower() if row and row["group"] in GROUP_ROLES else "helper")
            dn = None if meta.get("name") else RE_DESC_NAME.match(meta.get("description") or "")
            label = meta.get("name") or (dn.group(1) if dn else _short_desc(meta.get("description"))) or aid[:7]
            hp = RE_HP_NAME.match(meta.get("name") or "")
            hp = int(hp.group(1)) if hp else _hp_of_desc(meta, rows)
            if role in ("mp", "lp", "ag") and n is not None:
                label = f"{role.upper()} {n}"
            elif hp is not None:
                label = f"HP {hp}"
            # a fresh agent per task: an older holder of a name, or an HP worker that is not the current one, is retired
            # once its turn has ended
            superseded = bool(meta.get("name")) and latest_by_name.get(meta["name"]) != aid
            retired = superseded or ((_is_worker_name(meta.get("name")) or hp is not None) and wok and aid not in workers)
            if superseded:
                label = f"{meta['name']} (earlier)"
            finished = st["key"] == "dead" or (st["key"] == "ended" and (retired or st.get("sub") == "stopped" or (st.get("sub") == "done" and now - st["since"] > 120)))
            # Claude Code's own word, in the agent's meta file: it finished (gone again when the agent is revived), or
            # you stopped it
            st = _cut_off(st, meta)
            if st["key"] in ("ended", "unknown") and (meta.get("finished") or meta.get("stoppedByUser")):
                finished = True
            # a helper whose turn ended on a background job, which Claude Code says has finished, and whose task is done
            # or closed: done, not "waiting on its job" for ever (the user, 2026-11-15: "task 378 is done, why we show its
            # advisor adv378 is still there?"; its job never reported back). A worker waiting on its build is "finished"
            # in its meta too until the job wakes it, so the flag alone does not tell
            helps = n if n is not None else _task_of_meta(meta, helps_rows)
            if st["key"] == "ended_bg" and role == "helper" and (meta.get("finished") or meta.get("stoppedByUser")):
                hn = helps
                if hn is not None and (rows.get(hn) or {}).get("kind") not in wts_mod.OPEN:
                    st = {"key": "ended", "label": "done", "since": st["since"], "sub": "done",
                          "detail": f"task {hn} is done; it was waiting on: {st.get('detail') or 'its job'}"}
                    finished = True
            # a done row the lead has not reviewed ("to review" in its status: queue.py's short_status since 2026-11-18):
            # its agent and its advisor wait for that review on the graph, not finished (a project's lead, with the
            # user: "a worker should not show ✓ finished until the lead has reviewed its task"). Reviewed, accepted or
            # closed, they finish as before; an earlier agent of the task, one stopped, or one a failed request stopped,
            # finishes as before too. The row's own agent (n: the newest bound to it) is no earlier one: an HP worker
            # whose row is done is no longer among `workers`, so `retired` alone would finish it whenever another HP row
            # is open (the code review of c76987e)
            rn = n if n is not None else (helps if role == "helper" else None)
            rv = _review_state(st, rows.get(rn) if rn is not None else None, rn, superseded or (retired and n is None))
            if rv and not meta.get("stoppedByUser"):      # you stopped it by hand: stopped, as a TaskStop
                st, finished = rv, False
            agents.append({
                "id": aid, "name": meta.get("name"), "label": label, "desc": clip(redact(meta.get("description") or ""), 120),
                "role": role, "task": n, "task_title": row["title"] if row else None, "group": row["group"] if row else None,
                "parent": parent_of[aid], "depth": meta.get("spawnDepth") or 1, "model": tr.model or meta.get("model"),
                "state": st, "ctx": tr.ctx, "ctx_max": self.ctx_max, "said": tr.said, "recent": list(tr.recent),
                "last_ts": tr.last_ts, "born": c["birth"], "finished": finished,
                "qstate": list(tr.qstate)[-3:], "compactions": [x[0] for x in tr.compactions if now - x[0] <= self.window_s],
                "talked": talked.get(aid, 0), "anchor": None, "helps": helps, "notes": notes,
            })
        by_id = {a["id"]: a for a in agents}

        # of a task's helpers waiting for the lead's review, only the newest round waits: an earlier advisor (adv389 before
        # adv389b) finished with its round, as before (2026-11-19, the code review). A row's own agent (its done HP
        # worker, a helper by role once it leaves `workers`) is not an advisor round: it always waits
        newest = {}
        rounds = [a for a in agents if a["role"] == "helper" and a["task"] is None and a["state"]["key"] == "review"]
        for a in rounds:
            b = newest.get(a["helps"])
            if b is None or (a["born"] or 0) > (b["born"] or 0):
                newest[a["helps"]] = a
        for a in rounds:
            if newest.get(a["helps"]) is not a:
                a["state"] = {"key": "ended", "label": "done", "since": a["state"]["since"], "sub": "done",
                              "detail": f"an earlier round of task {a['helps']}"}
                a["finished"] = True

        # a worker whose turn ended while another agent on its task is at work (its advisor's round) waits for it: its
        # round is not over, whatever Claude Code's meta says (the next message revives it)
        for a in agents:
            if a["role"] == "worker" and a["task"] is not None and a["state"]["key"] == "ended" and a["state"].get("sub") != "stopped":
                busy = [h for h in agents if h is not a and h["helps"] == a["task"] and h["state"]["key"] in LIVE]
                if busy:
                    a["finished"] = False
                    a["state"] = dict(a["state"], label=f"waiting for {busy[0]['label']}", sub="waiting", waits_for=busy[0]["id"])
                elif (rows.get(a["task"]) or {}).get("kind") in ("active", "paused", "parked", "asks"):
                    # its row is still open: it is the task's worker, waiting to be woken, not a finished round (it stays
                    # on the graph, and its row's mismatch and alert still say that nobody is at work)
                    a["finished"] = False

        # a row's agent that a failed request stopped (the weekly limit) stays in view while its row is open and no newer
        # agent took the task: the row's line says so, and an alert (2026-11-15)
        for a in agents:
            if a["state"].get("api_error") and a["task"] is not None \
                    and (rows.get(a["task"]) or {}).get("kind") in ("active", "paused", "parked", "asks") \
                    and not any(b is not a and b["task"] == a["task"] and (b["born"] or 0) > (a["born"] or 0) for b in agents):
                a["finished"] = False

        # anchors: a helper sits beside the agent it talks to (one still at work first), else its parent
        for a in agents:
            if a["role"] == "helper":
                a["anchor"] = _anchor(a, msgs, by_id)

        # edges: parent→child, plus a message edge for every pair that talked; hot when a message crossed it lately,
        # or when the child is busy on what its parent last sent it
        edges = {}
        last_from = {}
        for m in msgs:
            last_from[m["to"]] = m["from"]
        for a in agents:
            key = _ekey(a["parent"], a["id"])
            busy = a["state"]["key"] in ("running", "thinking", "polling")
            kind = "task" if busy and last_from.get(a["id"]) == a["parent"] or (a["role"] == "worker" and busy) else "spawn"
            edges[key] = {"key": key, "from": a["parent"], "to": a["id"], "kind": kind, "hot": kind == "task", "last": 0}
        for m in msgs:
            if m["kind"] == "spawn":
                continue
            key = _ekey(m["from"], m["to"])
            e = edges.setdefault(key, {"key": key, "from": m["from"], "to": m["to"], "kind": "msg", "hot": False, "last": 0})
            e["last"] = max(e["last"], m["t"])
            if now - m["t"] <= HOT_S:
                e["hot"] = True

        # lines that stay drawn while both ends are at it: the lead's line to a current worker (busy or waiting), and a
        # helper's to the worker of the task it helps (an advisor between rounds)
        for a in agents:
            if a["finished"]:
                continue
            if a["role"] == "worker":
                edges[_ekey(a["parent"], a["id"])]["keep"] = True
            mate = by_id.get(a["anchor"]) if a["role"] == "helper" else None
            if mate and not mate["finished"] and mate["task"] is not None and mate["task"] == a["helps"]:
                key = _ekey(a["id"], mate["id"])
                edges.setdefault(key, {"key": key, "from": a["id"], "to": mate["id"], "kind": "msg", "hot": False, "last": 0})["keep"] = True

        # how each task stands, in its own words: the status file (its journal, the lead's brief) its agents' briefs name
        docs_t = self._docs_pass(w["root"], rows, cands, agents, trs, now) if wok else {}
        if wok:
            self.row_states[sid] = w.get("states") or {}

        wpub = None
        if w:
            wpub = {k: v for k, v in w.items() if k not in ("lock_paths", "limit_defaults", "per_session", "closed", "states")}
            wpub["lock_names"] = list(lock_names)
            if w.get("build"):
                wpub["build"] = dict(w["build"], who=redact(w["build"]["who"] or "") or None)
            if wok:
                wpub["window"] = dict(win, slots=[dict(x, who=redact(x["who"] or "") or None) for x in slots],
                                      line=[dict(x, who=redact(x["who"])) for x in line],
                                      waiters=[a["id"] for a in agents if a["state"]["key"] == "waiting_window"])
                # each table's limit is this lead's own (the worker skill keeps one per Claude session since 2026-11-07)
                own = wts_mod.read_own(w["root"], s.get("sessionId") or "", s["pid"]) if w.get("per_session") else {}
                shared = bool(w.get("per_session")) and wts_mod.others_hp(w["root"], s.get("sessionId") or "", s["pid"])
                wpub["limits"] = wts_mod.apply_limits(w["limit_defaults"], w["groups"], own, shared)
                held = wts_mod.held_rows(wpub["limits"], w["groups"])
                # a row's notes: the newest change of its <N>.md or of its own documents (the reader shows both)
                wpub["groups"] = {g: [dict(r, agent=agent_of_row.get(r["n"]), held=r["n"] in held,
                                           notes=max([x for x in (r["notes"], docs_t.get(r["n"])) if x], default=None))
                                      for r in rs] for g, rs in w["groups"].items()}
                # the keep-awake is this lead's own (the worker skill since 2026-11-08: one per Claude session); another
                # session's keeps the Mac awake only until that session is done
                aw = wts_mod.session_awake(s.get("pid"))
                if aw is not None:
                    wpub["caffeinate"], wpub["awake_others"] = aw["mine"], aw["others"]

        lead = {"state": lead_state(main, s, now), "ctx": main.ctx if main else 0, "ctx_max": self.ctx_max,
                "model": main.model if main else None, "said": main.said if main else "",
                "recent": list(main.recent) if main else [], "last_ts": main.last_ts if main else 0,
                "compactions": [x[0] for x in main.compactions if now - x[0] <= self.window_s] if main else [],
                "limit": main.limit if main else None}
        if "lead" in held_by and lead["state"]["key"] in ("waiting_user", "idle", "running", "thinking"):
            lead["holds_window"] = True

        tok = self.session_tokens(s, cands, by_id, rows, now)
        lead["tokens"] = tok.pop("lead_own", None)

        events = {}
        t0 = now - self.window_s
        if main:
            events["lead"] = main.events_since(t0)
        for aid, tr in trs.items():
            events[aid] = tr.events_since(t0)

        return {
            "id": sid, "pid": s["pid"], "alive": s["alive"], "name": s.get("name"), "project": os.path.basename(s["cwd"].rstrip("/")),
            "cwd": s["cwd"], "title": (main.title if main else None) or _pane_title(s), "version": s.get("version"),
            # Claude Code's "shell" shows as idle, as the lead's own state does (agents.lead_state; 2026-11-19)
            "status": ("idle" if s.get("status") == "shell" else s.get("status")) if s["alive"] else "dead", "status_since": (s.get("statusUpdatedAt") or 0) / 1000,
            "started": (s.get("startedAt") or 0) / 1000, "tmux": s["tmux"], "perm_mode": main.perm_mode if main else None,
            "has_transcript": main is not None, "history_from": now - HISTORY_S,
            "lead": lead, "agents": agents, "edges": list(edges.values()), "messages": msgs, "events": events, "wts": wpub,
            "tokens": tok,
        }

    # --- a task's own documents ------------------------------------------------------------------------------
    def _docs_pass(self, root, rows, cands, agents, trs, now):
        """Each task's own documents (wts.task_docs) from its agents' briefs, the task's own agents first (its status
        file before a critic's), and each agent's status file (`progress`). Returns {task: their newest change}."""
        have = set()
        for a in sorted(agents, key=lambda a: (a["role"] == "helper", -(a["born"] or 0))):
            tr, n = trs[a["id"]], a["helps"]
            docs = self._docs_of(root, tr.path, lambda: (tr.brief(), tr.brief_full)[1], now)
            st = next((rel for rel, k in docs if k == "status"), None)
            a["progress"] = {"n": n, "path": st} if st and n is not None else None
            if docs and n is not None:
                self._add_docs(root, n, docs)
                have.add(n)
        # an open task none of whose agents is in view (ccprobe started since): its newest agent's brief, now and then
        for n, r in rows.items():
            if r["kind"] in wts_mod.OPEN and n not in have and (root, n) not in self.task_docs \
                    and now - self.docs_tried.get((root, n), 0) > 300:
                self.docs_tried[(root, n)] = now
                c = next((c for c in reversed(cands) if _task_of_meta(c["meta"], rows) == n), None)
                if c:
                    docs = self._docs_of(root, c["path"], lambda: (read_brief(c["path"]) or (None, ""))[1], now)
                    if docs:
                        self._add_docs(root, n, docs)
        # only the tasks on screen (task_docs keeps every task seen while ccprobe runs: no stat of a long-closed one's)
        want = set(rows) | {a["progress"]["n"] for a in agents if a["progress"]}
        out = {n: wts_mod.docs_mtime(root, docs) for (rt, n), docs in self.task_docs.items() if rt == root and docs and n in want}
        for a in agents:
            if a["progress"]:
                a["progress"]["t"] = out.get(a["progress"]["n"])
        return out

    def _docs_of(self, root, path, text, now):
        hit = self.doc_cache.get(path)
        if hit and now - hit[0] < DOCS_S:
            return hit[1]
        docs = wts_mod.task_docs(root, text())
        self.doc_cache[path] = (now, docs)
        return docs

    def _add_docs(self, root, n, docs):
        cur = self.task_docs.get((root, n), [])
        merged = cur + [d for d in docs if d not in cur]
        order = {"status": 0, "journal": 1, "brief": 2}
        self.task_docs[(root, n)] = sorted(merged, key=lambda d: order.get(d[1], 3))[:wts_mod.DOCS_MAX]

    # --- token statistics -----------------------------------------------------------------------------------
    def session_tokens(self, s, cands, by_id, rows, now):
        """The session's token counts: the lead and every agent it ever had (not only those in view), by agent, by
        WTS task and per minute by role. Each agent in view also gets its own figures (`tokens`)."""
        main_path = s["transcript"]
        self.books.want([main_path] + [c["path"] for c in cands])
        day = tokens_mod.day_of(now)
        nodes = [("lead", main_path, {}, None)] + [(c["id"], c["path"], c["meta"], c) for c in cands]
        own_task, primary = {}, {}
        for aid, _, meta, c in nodes[1:]:
            n = _task_of_meta(meta, rows)
            if n is not None:
                own_task[aid] = n
            n = _task_of_meta(meta, rows, primary=True)
            if n is not None:
                primary[aid] = n
        task = dict(own_task)
        for aid, _, meta, c in nodes[1:]:   # a helper an agent spawned works on that agent's task
            if aid not in task and meta.get("parentAgentId") in own_task:
                task[aid] = own_task[meta["parentAgentId"]]
        total, today, replies, compactions, ready = [0, 0, 0, 0], [0, 0, 0, 0], 0, 0, True
        per, tasks, minutes, writes, teams = [], {}, {}, {}, {}
        lead_own = None
        with self.books.lock:
            for aid, path, meta, c in nodes:
                L = self.books.get(path)
                if L is None or not L.done:
                    ready = False
                if L is None or not L.replies:
                    continue
                v = list(L.total)
                tokens_mod.add(total, v)
                tokens_mod.add(today, L.days.get(day, [0, 0, 0, 0]))
                replies += L.replies
                compactions += L.compactions
                a = by_id.get(aid)
                role = "lead" if aid == "lead" else a["role"] if a else _role_of_meta(meta, rows)
                own = {"v": v, "n": L.replies, "cx": L.compactions, "model": L.model}
                if aid == "lead":
                    lead_own = own
                elif a:
                    a["tokens"] = own
                n = task.get(aid)
                if n is not None:
                    t = tasks.setdefault(n, {"v": [0, 0, 0, 0], "agents": 0})
                    tokens_mod.add(t["v"], v)
                    t["agents"] += 1
                # the task's latest run: its newest own agent (an hp/mp name or a "Task N:" description, not a helper),
                # from its first reply to its last, so a done row says how long it took after its agent left the view
                pn = primary.get(aid)
                if pn is not None and L.first is not None:
                    t = tasks.setdefault(pn, {"v": [0, 0, 0, 0], "agents": 0})
                    if not t.get("run") or L.first > t["run"][0]:
                        t["run"] = [L.first, L.last]
                if n is not None and aid != "lead":     # every agent a task had, for its Task section (/api/agent)
                    st = a["state"] if a else None
                    teams.setdefault(n, []).append({
                        "id": aid, "name": meta.get("name") or (a["label"] if a else _label_of_meta(meta, rows, aid)),
                        "own": primary.get(aid) == n, "desc": clip(redact(meta.get("description") or ""), 100),
                        "first": L.first, "last": L.last, "replies": L.replies, "out": v[3], "ctx": L.ctx, "model": L.model,
                        "shown": bool(a), "live": bool(a) and not a["finished"], "state": st["label"] if st else None,
                        "skey": st["key"] if st else None, "end": L.end,
                        "stopped": bool(meta.get("stoppedByUser")), "done": bool(meta.get("finished"))})
                per.append({"id": aid, "label": "lead" if aid == "lead" else a["label"] if a else _label_of_meta(meta, rows, aid),
                            "role": role, "task": n, "shown": aid == "lead" or bool(a),
                            "finished": bool(a and a["finished"]) or (aid != "lead" and not a), **own})
                for t, n, what in L.qwrites:
                    if n in rows:
                        writes.setdefault(n, set()).add((t, what))
                ri = ROLES.index(role) if role in ROLES else ROLES.index("helper")
                for m, mv in L.minutes.items():
                    tokens_mod.add(minutes.setdefault((m, ri), [0, 0, 0, 0]), mv)
        # each row's own State writes, by whoever made them (an agent may do a row as part of another task: 119 inside
        # 141): its last "in progress" stretch, from its first such write to the first "done" after it
        row_writes = {str(n): state_run(ws) for n, ws in writes.items()}   # apart from tasks: no empty "By task" rows
        for team in teams.values():
            team.sort(key=lambda x: -(x["first"] or 0))      # the newest first
            del team[TEAM_MAX:]
        self.teams[s.get("uid") or s.get("sessionId") or str(s["pid"])] = teams
        t0 = int((now - tokens_mod.SERIES_S) // 60 * 60)
        # per minute and role: [minute, role, fresh in (input + cache write), cache read, output]
        series = [[(m - t0) // 60, ri, v[0] + v[1], v[2], v[3]] for (m, ri), v in sorted(minutes.items()) if m >= t0 and any(v)]
        return {"v": total, "today": today, "n": replies, "cx": compactions, "ready": ready, "agents": per,
                "tasks": {str(k): v for k, v in tasks.items()}, "rows": row_writes, "series": {"t0": t0, "roles": ROLES, "rows": series},
                "lead_own": lead_own}


ROLES = ["lead", "worker", "mp", "lp", "helper", "ag"]
# a row's agent takes its table's role; AG (2026-11-14): the lead's own agents, each with a row of its own
GROUP_ROLES = ("MP", "LP", "AG")


STRETCH_GAP = 6 * 3600


def state_run(ws):
    """A row's last stretch from its State writes [(time, what)]: start (its first "in progress") and done (the first
    "done" after it), or open (in progress since); last: the latest write [time, what], the exact day of the State's
    HH:MM. A "done" written again later changes nothing; a row queued again starts a new stretch, and so does one
    silent for STRETCH_GAP: a redo after a "done" these transcripts never saw (2026-11-15: a row done at 04:28 and
    reopened at 21:16 read "started 11/14 22:22 · 22h 57m"; a task at work writes its State far more often)."""
    start, done, open_, last = None, None, None, None
    for t, what in sorted(ws):
        # the gap counts only after a work write: a row paused or parked for hours and resumed keeps its start
        # (2026-11-19, the code review); an unseen "done" always follows one
        if what in ("in progress", "in hand") and open_ is not None and last and last[1] in ("in progress", "in hand") \
                and t - last[0] >= STRETCH_GAP:
            open_ = None
        last = [t, what]
        if what in ("in progress", "in hand"):
            open_ = t if open_ is None else open_
        elif what == "done" and (open_ is not None or done is None):
            start, done, open_ = open_, t, None
        elif what == "queued":
            open_ = None
    return {"start": start, "done": done, "open": open_, "last": last}
RE_HELPER_TASK = re.compile(r"^[a-z]+-?(\d{2,4})(?:[a-z]|r\d{1,2})?$", re.I)     # a helper named for its task: "adv129", "adv191c"


def _hp_of_desc(meta, rows):
    """The HP task an unnamed top-level agent is the worker for, by its description: "HP 135 redo: …", or the name it
    was not given, "hp178b: …", which counts only for an HP row (so "hp2: printer driver" binds nothing)."""
    if meta.get("name") or (meta.get("spawnDepth") or 1) > 1:
        return None
    d = meta.get("description") or ""
    m = RE_HP_DESC.match(d)
    if m:
        return int(m.group(1))
    m = RE_HP_DESC_NAME.match(d)
    r = rows.get(int(m.group(1))) if m else None
    return int(m.group(1)) if isinstance(r, dict) and r.get("group") == "HP" else None


def _notes_of(n, meta, nidx):
    """The notes an agent wrote: its task's, or (its row may be gone) the task its name or description names. Only a
    notes file that exists: an unnamed "HP 282: …" worker has none until it writes its first note."""
    nn = n if n in nidx else _task_of_meta(meta, nidx)
    return {"n": nn, "t": nidx[nn]} if nn in nidx else None


def _tr_key(path, split):
    """A transcript's key among the readers: its path, and for one process's share of it the process's home and every
    sharer's (a sharer joining makes a new reader: an old one would give the newcomer's entries to whoever it began
    from)."""
    return "\0".join((path, split[0], *split[1])) if split else path


def _split_shared(regs, seen=None):
    """Processes on one conversation write one transcript and one agents folder. Each in its own folder gets `split`
    (its home, every sharer's home) to read only its own share; sharers in the same folder cannot be told apart.
    `seen` ({transcript: homes}, kept by the caller across ticks): a sharer that has gone (its registration with it)
    still has its entries in the file, so a transcript's homes only grow while any process on it is registered."""
    by = collections.defaultdict(list)
    for s in regs:
        try:
            if isinstance(s["cwd"], str):
                by[os.path.realpath(s["transcript"])].append(s)
        except (KeyError, TypeError, ValueError):
            pass
    if seen is not None:
        for k in [k for k in seen if k not in by]:
            del seen[k]
    for key, group in by.items():
        homes = {s["cwd"].rstrip("/") or "/" for s in group} | set(seen.get(key, ()) if seen is not None else ())
        homes = tuple(sorted(homes))   # as the entries record it
        if len(homes) > 1:
            if seen is not None:
                seen[key] = homes
            for s in group:
                s["split"] = (s["cwd"].rstrip("/") or "/", homes)


def _unique_ids(regs, before=None):
    """Each registered session's id in the model (`uid`): its conversation's id, or <id>@<pid> for a later process on a
    conversation another one runs too (the first started keeps the plain id); its pid when it has none. `before`
    ({pid: uid}, the last tick's) keeps a process's id while it stays registered: the second process does not turn
    into the plain id (losing its selection) when the first one's registration goes."""
    before, taken = before or {}, set()
    for s in sorted(regs, key=lambda x: (before.get(x["pid"]) is None, x.get("startedAt") or 0)):
        real = s.get("sessionId")
        if not real:
            s["uid"] = str(s["pid"])
            continue
        was = before.get(s["pid"])
        s["uid"] = was if was in (real, f"{real}@{s['pid']}") and was not in taken else real if real not in taken \
            else f"{real}@{s['pid']}"
        taken.add(s["uid"])
    return regs


def _cut_off(st, meta):
    """An agent that went silent mid-turn ("stuck?") but that Claude Code's meta file marks finished, or stopped by you, is
    over: a notice woke it and it was cut off before it answered (2026-12-21). Without a mark it stays stuck; a revived
    agent has no mark, and one at work is not "stuck", so neither is hidden."""
    if st["key"] != "stuck" or not (meta.get("finished") or meta.get("stoppedByUser")):
        return st
    by_you = bool(meta.get("stoppedByUser"))
    return {"key": "ended", "label": "stopped by you" if by_you else "done", "since": st["since"],
            "sub": "stopped" if by_you else "done", "detail": "its last turn was cut off before it answered"}


def _review_state(st, row, n, retired):
    """The state of an agent whose task row is done but not yet reviewed by the lead ("to review" in its status), or
    None: an agent at work, an earlier one of the task, one stopped, or one a failed request stopped keeps its own."""
    if not row or row.get("kind") != "done" or not RE_TO_REVIEW.search(row.get("status") or "") or retired:
        return None
    if st["key"] not in ("ended", "ended_bg", "unknown") or st.get("sub") == "stopped" or st.get("api_error"):
        return None
    return {"key": "review", "label": "waiting for the lead's review", "since": st["since"], "sub": "review",
            "detail": f"task {n} is done; the lead has not reviewed it yet"}


def _task_of_meta(meta, rows, primary=False):
    """The WTS task an agent worked on, from its name ("hp129", "mp112", "adv129") or description ("Task 74: …").
    primary: only the task's own agents: named for it ("hp129", "mp112r2") or, with no name, described as it; a helper
    named otherwise ("adv129") is not one, whatever its description says."""
    name = meta.get("name") or ""
    if primary:
        m = RE_NAME_TASK.match(name) if name else RE_TASK.match(meta.get("description") or "")
        return int(m.group(1)) if m and int(m.group(1)) in rows else _hp_of_desc(meta, rows)
    dn = RE_DESC_NAME.match(meta.get("description") or "") if not name else None      # unnamed: "adv191c: …"
    for rx, src in ((RE_NAME_TASK, name), (RE_TASK, meta.get("description") or ""), (RE_HELPER_TASK, name or (dn.group(1) if dn else "")))[:2 if primary else 3]:
        m = rx.match(src)
        if m and int(m.group(1)) in rows:
            return int(m.group(1))
    return _hp_of_desc(meta, rows)


def _role_of_meta(meta, rows):
    name = meta.get("name") or ""
    if _is_worker_name(name):
        return "worker"
    m = RE_NAME_TASK.match(name) or RE_TASK.match(meta.get("description") or "")
    row = rows.get(int(m.group(1))) if m else None
    if row and row["group"] in GROUP_ROLES:
        return row["group"].lower()
    return "helper"


def _label_of_meta(meta, rows, aid):
    """The name an agent that is no longer in view goes by, as the graph would have shown it."""
    name = meta.get("name") or ""
    hp = RE_HP_NAME.match(name)
    hp = int(hp.group(1)) if hp else _hp_of_desc(meta, rows)
    if hp is not None:
        return f"HP {hp}"
    role = _role_of_meta(meta, rows)
    m = RE_NAME_TASK.match(name) or RE_TASK.match(meta.get("description") or "")
    if role in ("mp", "lp", "ag") and m:
        return f"{role.upper()} {int(m.group(1))}"
    return name or _short_desc(meta.get("description")) or aid[:7]


def _dur(s):
    s = int(max(0, s))
    return f"{s}s" if s < 60 else f"{s // 60}m" if s < 3600 else f"{s // 3600}h {s % 3600 // 60}m"


def _anchor(a, msgs, by_id):
    """The agent a helper sits beside: of those it has sent messages to or had them from (the lead aside), one still at
    work before one that has finished, then the most messages, then the latest. With none, its parent (not the lead).

    Why the first rule (the user, 2026-11-13: "why the adv319 is connected to Lead, not from HP 391b?"): the most
    messages alone counted the agents that had finished too. When hp319 handed task 319 over to hp319b, its advisor
    had 4 messages with hp319 and none with hp319b, so it stayed anchored to the retired worker for 27 minutes
    (a tie, 4 to 4, went to the first). Its kept line to the task's worker went with that, and once their last message was
    ten minutes old its only line left was the one from the lead, which started it. Now the successor takes the anchor at
    their first message once the old worker counts as finished (a done agent does two minutes after its turn ends)."""
    count, last = {}, {}
    for m in msgs:
        if m["kind"] != "send" or a["id"] not in (m["from"], m["to"]):
            continue
        other = m["to"] if m["from"] == a["id"] else m["from"]
        if other in ("lead", a["id"]):
            continue
        count[other] = count.get(other, 0) + 1
        last[other] = max(last.get(other, 0), m["t"])
    if not count:
        return a["parent"] if a["parent"] != "lead" else None
    return max(count, key=lambda k: (k in by_id and not by_id[k]["finished"], count[k], last[k]))


def _ekey(a, b):
    return "~".join(sorted((a, b)))


def _short_desc(d):
    d = (d or "").strip()
    return d if len(d) <= 22 else d[:21] + "…"


def _pane_title(s):
    t = (s.get("tmux") or {}).get("title") or ""
    return re.sub(r"^[^\w]+", "", t).strip() or None


def _is_worker_name(name):
    return name == "worker" or bool(RE_HP_NAME.match(name or ""))


def _holds(mine, k):
    """How an agent's state names the window slots it holds: "the window" when there is one, else win0, win1… (0-based,
    as the worker skill names them)."""
    if k < 2:
        return "holds the window"
    if len(mine) == k:
        return "holds both windows" if k == 2 else "holds every window"
    return "holds " + " and ".join(f"win{i}" for i in mine)


def _holder(who, main, trs, task_of, by_name, worker_id=None):
    """The node holding the lock: the transcript that last wrote the literal start of `who` (audit M1), then fallbacks."""
    who = who.strip()
    best, best_t = None, 0
    for nid, tr in ([("lead", main)] if main else []) + list(trs.items()):
        for t, prefix in tr.who_writes:
            if who.startswith(prefix) and t > best_t:
                best, best_t = nid, t
    if best:
        return best
    low = who.lower()
    if low.startswith("lead"):
        return "lead"
    first = low.split()[0] if low.split() else ""
    if first == "worker" and worker_id in trs:      # the worker's scripts still write "worker …": the current HP worker
        return worker_id
    if by_name.get(first) in trs:                 # "worker capture …" → the agent named (or described as) worker
        return by_name[first]
    m = RE_WHO_ROW.match(who)
    if m:
        n = int(m.group(1))
        for aid, k in task_of.items():
            if k == n:
                return aid
    return None
