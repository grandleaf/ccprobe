"""Transcript reducer: folds new JSONL entries into what ccprobe shows (state, tools, messages, context).

The state rules follow DESIGN.md §5.5 as revised by the design audit (B1–B3, M1):
only conversational entries move `last_kind`; a hand-back's own tool_result is not news; text ends a turn only with
stop_reason "end_turn"; received messages are `user` entries with a top-level `origin` or `queued_command` attachments.
"""
import collections
import json
import os
import re
import threading
import time
from datetime import datetime

from .redact import clip, redact
from .tail import API_REQUEST, SKIP_PREFIXES, Tailer

RE_NOTIFY_ID = re.compile(r"<tool-use-id>(toolu_[A-Za-z0-9_]+)</tool-use-id>")
RE_TASK_ID = re.compile(r"<task-id>([A-Za-z0-9_-]+)</task-id>")
RE_QSTATE = re.compile(r"queue\.py\b[^|;&\n]*?\bstate\s+(\d+)\s+--text\s+[\"']([^\"'`]{0,80})")
RE_POLL = re.compile(r"\b(until|while)\b")
# `echo "art-advisor round0 captures $(date)" > .autopilot/app.lock/who`: the literal part names the lock holder
RE_WHO = re.compile(r"""(?:echo|printf)\s+(?:-\w+\s+)*(["'])((?:(?!\1).){2,200}?)\1\s*>>?\s*[^\s;&|]*/who\b""")
HOME = os.path.expanduser("~")
QUIET_S = 180          # thinking → "quiet" after this long without a conversational entry or a model call
STUCK_S = 600          # → "stuck?" after this long


ASK_TOOLS = ("AskUserQuestion", "ExitPlanMode")   # tools that leave the lead waiting on the user
# the registry's status "waiting" and what it is held on (Claude Code's own words, put plainly)
WAITING_FOR = {"input needed": "an approval or answer in its terminal", "dialog open": "a dialog open in its terminal",
               "sandbox request": "a sandbox request to approve", "goal proposal": "a goal for you to approve"}

def ts_of(d):
    t = d.get("timestamp")
    if not t:
        return None
    try:
        return datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def first_line(text, n=200):
    for line in str(text).splitlines():
        line = line.strip()
        if line:
            return clip(redact(line.replace("**", "")), n)
    return ""


RE_CD = re.compile(r"^\s*cd\s+(?:\"[^\"]*\"|'[^']*'|\S+)\s*(?:&&|;)\s*")
RE_TMP = re.compile(r"/private/tmp/claude-\d+/[^/\s\"']+/[0-9a-f-]{36}/")


def clean_cmd(cmd, n=600):
    """A command as a person reads it: no leading `cd <project>;`, no per-session temp prefix, home as ~."""
    c = str(cmd)
    while True:
        c2 = RE_CD.sub("", c, count=1)
        if c2 == c:
            break
        c = c2
    c = RE_TMP.sub("…/", c).replace(HOME, "~")
    return clip(redact(c.strip()), n)


def tool_arg(name, inp):
    if not isinstance(inp, dict):
        return ""
    if name == "Bash" and str(inp.get("description") or "").strip():
        return clip(RE_TMP.sub("…/", redact(" ".join(str(inp["description"]).split()))).replace(HOME, "~"), 110)   # its own words beat the raw command
    if name == "Bash":
        return clip(" ".join(clean_cmd(inp.get("command") or "", 400).split()), 110)
    if name == "SendMessage":
        a = inp.get("summary") or inp.get("message") or ""
    elif name == "Agent":
        a = inp.get("description") or ""
    else:
        a = (inp.get("command") or inp.get("file_path") or inp.get("description") or inp.get("pattern")
             or inp.get("url") or inp.get("query") or inp.get("prompt") or "")
    return clip(RE_TMP.sub("…/", redact(" ".join(str(a).split()))).replace(HOME, "~"), 110)


def _err_line(content, ids):
    """The first telling line of a failed tool result ("Exit code 1" alone says little: take the line after it too)."""
    texts = [_text_of(c.get("content")) for c in content if isinstance(c, dict) and c.get("tool_use_id") in ids] if isinstance(content, list) else []
    lines = [ln.strip() for ln in re.sub(r"</?[a-z_]+>", "", "\n".join(texts)).splitlines() if ln.strip()]
    if not lines:
        return ""
    head = re.sub(r"^Error:\s*", "", lines[0])
    tb = next((i for i, ln in enumerate(lines) if ln.startswith("Traceback")), None)
    if tb is not None and len(lines) > tb + 1:      # a Python failure: its last line says what went wrong
        lines = [lines[0], lines[-1]] if tb else [lines[-1]]
        head = re.sub(r"^Error:\s*", "", lines[0])
    if re.fullmatch(r"Exit code \d+", head) and len(lines) > 1:
        head += " · " + lines[1]
    return clip(redact(head).replace(HOME, "~"), 200)


def _text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(str(c.get("text", "")) for c in content if isinstance(c, dict) and c.get("type") == "text")
    return ""


MSG_MAX = 8000          # a message's text as kept for /api/message


def msg_text(text):
    return clip(redact(str(text or "")).replace(HOME, "~"), MSG_MAX)


def read_brief(path):
    """({t, text}, the whole text) of a transcript's first prompt, (None, "") for none, False when the file cannot be
    read. The text shown is cut at 4000; the whole (to 64 KB) is for the documents it names."""
    try:
        with open(path, "rb") as f:
            head = f.read(1 << 16)
            if b"\n" not in head:
                head += f.read(1 << 19)
    except OSError:
        return False
    for raw in head.split(b"\n")[:5]:
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        if d.get("type") == "user":
            text = _text_of((d.get("message") or {}).get("content")).strip()
            if text:
                whole = redact(text[:1 << 16]).replace(HOME, "~")
                return {"t": ts_of(d), "text": clip(whole, 4000)}, whole
            break
    return None, ""


class Router:
    """Who wrote each entry of a transcript several Claude processes on one conversation write, each in its own folder
    (`claude --resume <id>` in one folder, then `claude --continue` in the folder where the conversation began, whose
    newest it is: both append to the one file; the user, 2026-11-22: "tell them apart by directory"). Its writer is the
    process whose home is the nearest at or above the folder the entry records (`cwd`); an entry outside every home is
    its parent's (`parentUuid`). The entries with no folder are placed by what they name:
    - a model call (api-request) builds on the call before (`base`), and each reply names the call it answers
      (`requestRef`): the call is the process's that got that reply; one with no such call waits for its own reply;
    - the metadata a process writes after a reply begins with last-prompt, naming its newest entry (`leafUuid`);
    - the rest (a title, a mode) go with the entry before.
    An entry nothing places goes to nobody, never to both (the start of a read: the next batch writes it again).
    `route` is called once per entry, in file order."""
    KEEP = 5000

    def __init__(self, homes):
        self.homes = sorted({h.rstrip("/") or "/" for h in homes}, key=len, reverse=True)
        self.last = None                         # the entry before's writer, when known
        self.uuids = collections.OrderedDict()   # entry uuid -> its writer's home, the newest few thousand
        self.calls = collections.OrderedDict()   # model call id -> its writer's home
        self.waiting = collections.OrderedDict() # model call id -> the call, until its reply says whose it is

    def owner(self, cwd):
        """The home nearest at or above `cwd`, or None."""
        for h in self.homes:
            if cwd == h or cwd.startswith(h if h.endswith("/") else h + "/"):
                return h
        return None

    def _keep(self, od, k, v):
        if isinstance(k, str) and k:
            od[k] = v
            if len(od) > self.KEEP:
                od.popitem(last=False)

    def route(self, d):
        """[(home, entry)] to hand out for `d`: none while nobody is known to have written it, and with a reply the
        model call that waited for it, first."""
        typ, cwd = d.get("type"), d.get("cwd")
        if isinstance(cwd, str) and cwd:
            own = self.owner(cwd) or self.uuids.get(d.get("parentUuid"))
        elif typ == "api-request":
            own = self.calls.get(d.get("base"))
            if own is None:
                self._keep(self.waiting, d.get("id"), d)
                return []
        elif typ == "last-prompt":
            own = self.uuids.get(d.get("leafUuid"))
        else:
            own = self.last
        self.last = own
        if own is None:
            return []
        out = []
        self._keep(self.uuids, d.get("uuid"), own)
        if typ == "api-request":
            self._keep(self.calls, d.get("id"), own)
        elif typ == "assistant" and d.get("requestRef"):
            self._keep(self.calls, d["requestRef"], own)
            call = self.waiting.pop(d["requestRef"], None) if isinstance(d["requestRef"], str) else None
            if call is not None:
                out.append((own, call))
        out.append((own, d))
        return out


class Shared:
    """One transcript several processes write, read once (see Router): each entry goes to its writer's reducer."""

    def __init__(self, path, backfill, homes, since=None, max_backfill=None):
        self.tail = Tailer(path, backfill, since=since, max_backfill=max_backfill)
        self.router = Router(homes)
        self.parts = {h: Transcript(path, backfill, shared=self) for h in self.router.homes}

    def part(self, home):
        return self.parts[home.rstrip("/") or "/"]

    def update(self):
        entries = self.tail.read()
        for d in entries:
            try:
                routed = self.router.route(d)
            except Exception:              # one odd entry must never stop the tick
                routed = []
                self.parts[self.router.homes[0]].unknown["apply-error"] += 1
            for home, e in routed:
                self.parts[home].apply_safe(e)
        return bool(entries)


class Transcript:
    """One transcript (a session's main one, or an agent's), reduced incrementally. `shared` (a Shared): one process's
    share of a transcript several write, which that reads and hands out."""

    def __init__(self, path, backfill, since=None, max_backfill=None, shared=None):
        self.shared = shared
        self.tail = shared.tail if shared else Tailer(path, backfill, since=since, max_backfill=max_backfill)
        self.pending = {}                      # tool_use_id -> {name, arg, cmd, t, timeout}
        self.handbacks = set()                 # tool_use ids of SubagentHandback calls (their results are not news)
        self.handed_back = False               # it has handed back and made no call since: a late result is not new work
        self.bg_pending = {}                   # background Bash tool_use_id -> start time
        self.last_ts = 0.0                     # newest conversational entry's own timestamp
        self.last_activity = 0.0               # newest conversational entry or model call (api-request)
        self.last_kind = None                  # tool | handback | end | text | result | received | user | turn_end
        self.prompt_t = 0.0                    # the newest prompt typed into this session
        self.ctx = 0
        self.model = None
        self.said = ""
        self.recent = collections.deque(maxlen=8)
        self.events = collections.deque(maxlen=1500)      # (t, tool)
        self.messages = collections.deque(maxlen=200)     # {t, kind: send|handback, to, to_id, summary, tid}
        self.received = collections.deque(maxlen=200)     # {t, kind, from, sender, handback}
        self.qstate = collections.deque(maxlen=20)        # {t, n, head, id, error}
        self.who_writes = collections.deque(maxlen=10)    # (t, literal prefix written to <lock>/who)
        self.stops = {}                        # task or agent id -> when this transcript stopped it (TaskStop)
        self.compactions = collections.deque(maxlen=50)   # (t, pre, post)
        self.limit = None                      # {"since": t, "text": …} while a usage limit holds
        self.api_error = None                  # {t, what, text}: its last request failed for good (the usage limit …)
        self.title = None
        self.perm_mode = None
        self.unknown = collections.Counter()
        # the agent panel's detail (served on demand, not in the model): see detail()
        self.path = path
        self.cwd = self.branch = self.effort = None
        self.report = None                     # {t, text}: its latest hand-back
        self.rounds = 0                        # hand-backs in view
        self.files = {}                        # path -> {n, add, del, t, own}
        self.more_files = 0                    # changed files a diff only counted (moreFiles)
        self.errors = self.denials = 0
        self.last_error = None                 # {t, text}
        self.cmds = collections.Counter()      # normalised Bash command -> times run
        self.repeat = None                     # {n, what}: the most repeated command
        self.bg_desc = {}                      # background tool_use_id -> what it is
        self.bg_cmd = {}                       # background tool_use_id -> its command (to tell what program it waits on)
        self.bg_task = {}                      # background task id -> tool_use_id
        self.history = collections.deque(maxlen=14)   # recent tools with their full command, for the panel
        self._brief = False                    # not read yet (the head of the file, once)
        self.brief_full = ""                   # the whole first prompt (to 64 KB): the documents it names (model.task_docs)

    def update(self):
        if self.shared:
            return self.shared.update()
        entries = self.tail.read()
        for d in entries:
            self.apply_safe(d)
        return bool(entries)

    def apply_safe(self, d):
        try:
            self.apply(d)
        except Exception:                  # one odd entry must never stop the tick
            self.unknown["apply-error"] += 1

    # --- one entry ------------------------------------------------------------------------------------------
    KNOWN_IGNORED = {"queue-operation", "message", "mode", "last-prompt", "atis-latch", "frame-link", "bridge-session",
                     "artifact-autoreact-ledger", "artifact-comment-monitor", "file-history-snapshot", "file-history-delta",
                     "cost-state", "api-request-blob", "api-request-shape", "summary", "custom-title", "tag"}

    def _touch(self, t):
        self.last_ts = max(self.last_ts, t)
        self.last_activity = max(self.last_activity, t)

    def apply(self, d):
        typ = d.get("type")
        t = ts_of(d) or self.last_ts or time.time()
        if typ in ("user", "assistant"):
            self.cwd = d.get("cwd") or self.cwd
            self.branch = d.get("gitBranch") or self.branch
            if typ == "assistant" and d.get("effort"):
                self.effort = d["effort"]
        if typ == "api-request":
            self.last_activity = max(self.last_activity, t)
        elif typ == "assistant":
            self._touch(t)
            if d.get("isApiErrorMessage"):     # Claude Code's own message (model "<synthetic>"), not a reply: no model,
                self._api_error(d, t)          # no context, and a usage limit it reports still holds
            else:
                self._assistant(d.get("message") or {}, t)
        elif typ == "user":
            self._user(d, t)
        elif typ == "attachment":
            att = d.get("attachment") or {}
            if att.get("type") == "queued_command":
                self._touch(t)
                self._received(att.get("origin") or {}, str(att.get("prompt") or ""), t)
        elif typ == "system":
            st = d.get("subtype")
            if st == "turn_duration":
                self._touch(t)
                if self.last_kind != "api_error":   # the lead's turn ends right after a failed request: keep why
                    self.last_kind = "turn_end"
            elif st == "compact_boundary":
                m = d.get("compactMetadata") or {}
                self.compactions.append((t, m.get("preTokens"), m.get("postTokens")))
            elif st == "informational":
                text = clip(str(d.get("content", "")), 160)
                low = text.lower()
                if "usage limit reached" in low:
                    self.limit = {"since": t, "text": text}
                elif "usage limit reset" in low:
                    self.limit = None
        elif typ == "ai-title":
            self.title = clip(str(d.get("aiTitle") or ""), 80) or self.title
        elif typ == "permission-mode":
            self.perm_mode = d.get("permissionMode") or self.perm_mode
        elif typ not in self.KNOWN_IGNORED and typ is not None:
            self.unknown[str(typ)] += 1

    def _assistant(self, msg, t):
        if self.limit and t > self.limit["since"]:
            self.limit = None                  # a model reply after the notice: the limit is over
        u = msg.get("usage")
        if isinstance(u, dict):
            ctx = sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
            if ctx:
                self.ctx = ctx
        self.model = msg.get("model") or self.model
        content = msg.get("content")
        if not isinstance(content, list):
            return
        for c in content:
            if not isinstance(c, dict):
                continue
            if c.get("type") == "text" and str(c.get("text", "")).strip():
                self.said = first_line(c["text"])
                # the writer emits one entry per block: text is a turn's end only when the message says so
                self.last_kind = "end" if msg.get("stop_reason") == "end_turn" else "text"
            elif c.get("type") == "tool_use":
                self._tool_use(c, t)

    def _api_error(self, d, t):
        """A request that failed after Claude Code's own retries: its message is the turn's last entry, and an agent stops
        there (the user, 2026-11-15: helpers that hit the weekly limit read "stuck? silent 16m", one alert each)."""
        info = (d.get("apiErrorParams") or {}).get("rate_limit_info") or d.get("quotaLimits") or {}
        kind = str(info.get("rateLimitType") or "") if isinstance(info, dict) else ""
        m = re.fullmatch(r"seven_day_([a-z0-9]+)", kind)
        what = ({"seven_day": "weekly limit", "five_hour": "5-hour limit"}.get(kind)
                or (f"{m.group(1).capitalize()} weekly limit" if m else None)
                or ("usage limit" if d.get("error") == "rate_limit" else None)
                or (f"API error {d['apiErrorStatus']}" if d.get("apiErrorStatus") else "API error"))
        content = (d.get("message") or {}).get("content")
        text = next((first_line(c["text"]) for c in content if isinstance(c, dict) and c.get("type") == "text"
                     and str(c.get("text", "")).strip()), "") if isinstance(content, list) else ""
        if text:
            self.said = text
        self.api_error = {"t": t, "what": what, "text": clip(redact(text), 160)}
        self.last_kind = "api_error"

    def _tool_use(self, c, t):
        name, inp, tid = c.get("name") or "?", c.get("input") or {}, c.get("id")
        arg = tool_arg(name, inp)
        said = bool(name == "Bash" and str(inp.get("description") or "").strip())   # arg is its own words, not the command
        self.events.append((t, name))
        if name == "SubagentHandback":
            self.rounds += 1
            self.report = {"t": t, "text": clip(redact(str(inp.get("message") or "")).replace(HOME, "~"), 2400)}
            if tid:
                self.handbacks.add(tid)
            self.messages.append({"t": t, "kind": "handback", "to": None, "to_id": None,
                                  "summary": first_line(inp.get("message", ""), 140), "tid": tid, "text": msg_text(inp.get("message"))})
            self.last_kind = "handback"
            self.handed_back = True
            return
        self.handed_back = False
        cmd = str(inp.get("command") or "") if name == "Bash" else ""
        bg = name == "Bash" and inp.get("run_in_background") in (True, "true")
        if tid and not bg:
            self.pending[tid] = {"name": name, "arg": arg, "cmd": cmd[:4000], "t": t, "file": str(inp.get("file_path") or ""), "d": said,
                                 "timeout": _num(inp.get("timeout"), 120000) / 1000 if name == "Bash" else None}
        if bg and tid:
            self.bg_pending[tid] = t
            self.bg_desc[tid] = arg
            self.bg_cmd[tid] = cmd[:4000]
        if cmd:
            key = " ".join(cmd.split())[:2000]
            if len(self.cmds) > 400:
                self.cmds.clear()
                self.repeat = None
            self.cmds[key] += 1
            if self.cmds[key] >= 3 and (not self.repeat or self.cmds[key] >= self.repeat["n"]):
                self.repeat = {"n": self.cmds[key], "what": arg}
        if name not in ("SendMessage", "SubagentHandback"):
            self.history.append({"t": t, "tool": name, "arg": arg, "d": said, "cmd": clean_cmd(cmd, 500) if cmd else "", "id": tid})
        stop_id = inp.get("task_id") if name == "TaskStop" else inp.get("shell_id") if name == "KillShell" else None
        if stop_id:
            self.stops[str(stop_id)] = t
            if tid in self.pending:
                self.pending[tid]["stop"] = str(stop_id)
        if name == "SendMessage":
            self.messages.append({"t": t, "kind": "send", "to": str(inp.get("to") or ""), "to_id": None, "summary": arg, "tid": tid,
                                  "text": msg_text(inp.get("message"))})
        if cmd:
            m = RE_QSTATE.search(cmd)
            if m:
                self.qstate.append({"t": t, "n": int(m.group(1)), "head": m.group(2).strip(), "id": tid, "error": False})
            for w in RE_WHO.finditer(cmd):
                prefix = w.group(2).split("$(")[0].split("`")[0].strip()
                if len(prefix) >= 3:
                    self.who_writes.append((t, prefix))
        self.recent.append({"t": t, "tool": name, "arg": arg, "to": inp.get("to") if name == "SendMessage" else None})
        self.last_kind = "tool"

    def _user(self, d, t):
        origin = d.get("origin")
        content = (d.get("message") or {}).get("content")
        if isinstance(origin, dict) and origin.get("kind"):
            self._touch(t)
            self._received(origin, _text_of(content), t)
            return
        ids = d.get("_result_ids")
        errs = set()
        failed = set()                         # is_error only: the "Error" text sniff below is for queue rows, not the panel
        if ids is None:
            ids = []
            if isinstance(content, list):
                for c in content:
                    if isinstance(c, dict) and c.get("type") == "tool_result":
                        ids.append(c.get("tool_use_id"))
                        if c.get("is_error"):
                            failed.add(c.get("tool_use_id"))
                        if c.get("is_error") or "Error" in _text_of(c.get("content"))[:200]:
                            errs.add(c.get("tool_use_id"))
            elif isinstance(content, str) and content.strip() and not d.get("isMeta"):
                if d.get("isCompactSummary"):
                    return                       # a compaction's summary (even "compacted while idle"): the turn is where it was
                if content.lstrip().startswith("<local-command-stdout>"):
                    self.last_kind = "turn_end"  # a local slash command (/compact, /model …) is done: back to the user
                    return
                self._touch(t)
                self.handed_back = False
                self.prompt_t = t
                self.last_kind = "user"          # a prompt typed into this session
        known = [i for i in ids if i in self.pending]
        res = d.get("toolUseResult") if isinstance(d.get("toolUseResult"), dict) else {}
        if failed:
            if (d.get("permissionDecision") or {}).get("decision") == "reject":
                self.denials += len(failed)
            else:
                self.errors += len(failed)
                self.last_error = {"t": t, "text": _err_line(content, failed)}
            for h in self.history:
                if h["id"] in failed:
                    h["err"] = True
        if res:
            self._changes(res, self.pending.get(ids[0]) if len(ids) == 1 else None, t)
            if res.get("backgroundTaskId") and len(ids) == 1:
                self.bg_task[str(res["backgroundTaskId"])] = ids[0]
        for i in known:
            p = self.pending.pop(i)
            if p.get("stop") and i in errs:
                self.stops.pop(p["stop"], None)      # the stop failed: nothing was stopped
            elif p.get("stop") in self.bg_task:     # it stopped its own background job: no notice follows, so it ends here
                bid = self.bg_task.pop(p["stop"])
                for d in (self.bg_pending, self.bg_desc, self.bg_cmd):
                    d.pop(bid, None)
            if p["name"] == "SendMessage" and res:
                rid = res.get("resumedAgentId") or res.get("revivedAgentId") or (res.get("pin") or {}).get("id")
                if rid:
                    for m in reversed(self.messages):
                        if m.get("tid") == i:
                            m["to_id"] = rid
                            break
        for q in self.qstate:
            if q["id"] in errs:
                q["error"] = True
        # a result for a call we never saw pending (a hand-back's, or one from before the backfill) is not news
        if known:
            self._touch(t)
            # a call made beside the hand-back (both in one message) can answer after it: the agent is still done
            self.last_kind = "handback" if self.handed_back and not self.pending else "result"

    def _received(self, origin, text, t):
        kind = origin.get("kind")
        if kind == "human":                    # a typed prompt (Claude Code marks one so since about 2.1.300)
            self.prompt_t = t
        for tid in RE_NOTIFY_ID.findall(text) + [self.bg_task.pop(k) for k in RE_TASK_ID.findall(text) if k in self.bg_task]:
            self.bg_pending.pop(tid, None)
            self.bg_desc.pop(tid, None)
            self.bg_cmd.pop(tid, None)
        self.handed_back = False
        self.received.append({"t": t, "kind": kind, "from": origin.get("from"), "sender": origin.get("senderTaskId"),
                              "handback": bool(origin.get("handback"))})
        self.last_kind = "received"

    def _changes(self, res, p, t):
        """Files this call changed: an Edit/Write result, or the diff Claude Code records for a Bash command."""
        def add(path, plus, minus, own):
            if not path:
                return
            f = self.files.get(path)
            if f is None:
                if len(self.files) >= 200:
                    return
                f = self.files[path] = {"n": 0, "add": 0, "del": 0, "t": t, "own": False}
            f["n"] += 1; f["add"] += plus; f["del"] += minus; f["t"] = t
            f["own"] = f["own"] or own

        def count(hunks):
            plus = minus = 0
            for h in hunks or []:
                for line in (h.get("lines") or []) if isinstance(h, dict) else []:
                    if line[:1] == "+":
                        plus += 1
                    elif line[:1] == "-":
                        minus += 1
            return plus, minus

        name = (p or {}).get("name")
        if name in ("Edit", "MultiEdit", "Write", "NotebookEdit") and res.get("filePath"):
            plus, minus = count(res.get("structuredPatch"))
            if res.get("type") == "create" and not plus:
                plus = len(str(res.get("content") or "").splitlines())
            add(res["filePath"], plus, minus, True)
        b = res.get("bashEditDiff")
        if isinstance(b, dict):
            cmd = (p or {}).get("cmd") or ""
            for f in b.get("files") or []:
                if isinstance(f, dict) and f.get("filePath"):
                    path = str(f["filePath"])
                    # a shared tree's diff carries other agents' edits too: it is this one's only if its command names the file
                    base = re.escape(os.path.basename(path))
                    own = not b.get("shared") or bool(re.search(rf"(?<![\w.-]){base}(?![\w.-])", cmd))
                    add(path, *count(f.get("hunks")), own)
            # each diff counts the whole tree's unlisted changes again: keep the largest, not the sum
            self.more_files = max(self.more_files, int(b.get("moreFiles") or 0))

    def brief(self):
        """{t, text}: the prompt the agent was started with (the file's first user entry), read once from the head."""
        if self._brief is not False:
            return self._brief
        got = read_brief(self.path)
        if got is False:
            return None                        # try again next time: the file may be back
        self._brief, self.brief_full = got
        return self._brief

    def detail(self, now, rel=None):
        """What the agent panel shows beyond the model: served by /api/agent for the one agent on screen."""
        root = rel or self.cwd or ""
        relp = lambda p: os.path.relpath(p, root) if root and p.startswith(root.rstrip("/") + "/") else p.replace(HOME, "~")
        p = self.oldest_pending()
        files = sorted(self.files.items(), key=lambda kv: -kv[1]["t"])
        own = [dict(v, path=relp(k)) for k, v in files if v["own"]]
        seen = [dict(v, path=relp(k)) for k, v in files if not v["own"]]
        return {
            "now": {"tool": p["name"], "desc": p["arg"], "d": p.get("d", False), "cmd": clean_cmd(p["cmd"], 600) if p["cmd"] else "",
                    "file": relp(p["file"]) if p.get("file") else "", "t": p["t"]} if p else None,
            "brief": None, "report": self.report, "rounds": self.rounds,
            "files": own[:12], "files_n": len(own), "seen": seen[:6], "seen_n": len(seen) + self.more_files,
            "trouble": {"errors": self.errors, "denials": self.denials, "last_error": self.last_error, "repeat": self.repeat},
            "bg": [{"desc": self.bg_desc.get(tid, ""), "t": t0} for tid, t0 in self.bg_pending.items()],
            "history": [{k: v for k, v in h.items() if k != "id"} for h in list(self.history)[::-1]],
            "effort": self.effort, "branch": self.branch, "cwd": (self.cwd or "").replace(HOME, "~"),
        }

    # --- reading the reduced state ----------------------------------------------------------------------------
    def oldest_pending(self):
        if not self.pending:
            return None
        return min(self.pending.values(), key=lambda p: p["t"])

    def events_since(self, t0, cap=600):
        ev = [[round(t, 1), n] for t, n in self.events if t >= t0]
        return ev[-cap:]


def _num(v, default):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def _ladder(tr, now):
    quiet = now - (tr.last_activity or tr.last_ts or now)
    if quiet < QUIET_S:
        return {"key": "thinking", "label": "thinking", "since": tr.last_activity, "detail": ""}
    if quiet < STUCK_S:
        return {"key": "thinking", "label": f"thinking · quiet {_dur(quiet)}", "since": tr.last_activity, "detail": ""}
    return {"key": "stuck", "label": f"stuck? silent {_dur(quiet)}", "since": tr.last_activity, "detail": ""}


# what a long command runs or waits on, from its command and description, for the status line: (on its own, after
# "waiting on"). The first that matches wins: a loop that watches a licence file names the app too.
# (The phrases are short: the status line holds about 26 characters.)
WHAT = [("Blender", "Blender", re.compile(r"\bblender\b|_blender\.sh|\bcheck_nodes\b|\.blend\b", re.I)),
        ("licence", "licence", re.compile(r"\blicen[cs]e", re.I)),
        ("build", "build", re.compile(r"\bbuild\w*\.sh\b|-batchmode|\bxcodebuild\b|\b(?:cargo|npm run|make|gradle|dotnet) build\b", re.I)),
        ("capture", "capture", re.compile(r"\bshots\w*\.sh\b|\bcaptur", re.I)),
        ("tests", "tests", re.compile(r"\b(?:dotnet test|pytest|unittest|npm test|cargo test)\b|\brun\w* (?:the )?(?:\w+ )?tests\b", re.I))]


def _hours(s):
    """How long, short enough for the status line: whole hours past the first ("21h", not "21h 30m")."""
    return _dur(s) if s < 3600 else f"{int(s // 3600)}h"


# a background job that only watches (a meter, a limit, a process's end) and wakes its session when something happens:
# "Watch the weekly usage meters", "usage_watch.sh", "Re-arm the Fable 99% watcher", "Monitor …"
RE_WATCH = re.compile(r"(?:^|[^a-z])(?:watch|monitor)(?:e[rs]|ing|s)?(?:[^a-z]|$)", re.I)


def is_watch(cmd, desc=""):
    """A background job that watches rather than works (by its description, else its command)."""
    # its own words win: "Build the app" in ~/src/monitoring is work, whatever its path says
    if (desc or "").strip():
        return bool(RE_WATCH.search(desc))
    return bool(RE_WATCH.search((cmd or "")[:300]))


def what_of(cmd, desc=""):
    """(short, phrase) for what a command runs or waits on, or None."""
    for short, phrase, rx in WHAT:
        if rx.search(cmd or "") or rx.search(desc or ""):
            return short, phrase
    return None


def pending_state(tr, now, lock_names, is_holder):
    """The state from the oldest pending tool call, or None when nothing is pending."""
    p = tr.oldest_pending()
    if not p:
        return None
    age = now - p["t"]
    lock_loop = p["name"] == "Bash" and any(n in p["cmd"] for n in lock_names or ()) and RE_POLL.search(p["cmd"]) and "mkdir" in p["cmd"]
    if lock_loop and not is_holder:
        return {"key": "waiting_window", "label": "waiting for the window", "since": p["t"], "detail": p["arg"], "via": "loop"}
    if p["name"] == "Bash" and p.get("timeout") and age > p["timeout"] + 120:
        return {"key": "stuck", "label": f"stuck? Bash past its timeout · {_dur(age)}", "since": p["t"], "detail": p["arg"]}
    w = what_of(p["cmd"], p["arg"]) if p["name"] == "Bash" else None
    if p["name"] == "Bash" and not lock_loop and RE_POLL.search(p["cmd"]) and "sleep" in p["cmd"]:
        return {"key": "polling", "label": f"waiting on {w[1]} · {_hours(age)}" if w else f"polling · {_dur(age)}", "since": p["t"],
                "detail": p["arg"], "what": w and w[0]}
    return {"key": "running", "label": f"{w[0] if w else p['name']} · {_dur(age)}", "since": p["t"], "detail": p["arg"], "what": w and w[0]}


def _on_job(tr, now, jobs, detail=""):
    """Its turn is over and a background job it started still runs: the newest one, named when its command says what it
    is ("waiting on Blender · 12m")."""
    tid, t0 = max(jobs.items(), key=lambda kv: kv[1])
    w = what_of(tr.bg_cmd.get(tid, ""), tr.bg_desc.get(tid, ""))
    return {"key": "ended_bg", "label": f"waiting on {w[1] if w else 'its job'} · {_hours(now - t0)}",
            "since": tr.last_ts, "detail": detail or tr.bg_desc.get(tid, ""), "what": w and w[0]}


def agent_state(tr, now, *, alive=True, lock_names=(), is_holder=False, row_open=None, row_waits_window=False,
                recently_messaged=False):
    """{key, label, since, detail} for an agent; first rule that matches wins."""
    if not alive:
        return {"key": "dead", "label": "dead", "since": tr.last_ts, "detail": "its session has ended"}
    st = pending_state(tr, now, lock_names, is_holder)
    if st:
        return st
    if tr.last_kind == "api_error":            # its request failed for good: it has stopped (finished, as a TaskStop)
        e = tr.api_error
        return {"key": "ended", "label": f"stopped: {e['what']}", "since": e["t"], "detail": e["text"], "sub": "stopped",
                "api_error": e["what"]}
    ended = tr.last_kind in ("handback", "end", "turn_end")
    if ended and tr.bg_pending:
        return _on_job(tr, now, tr.bg_pending)
    if ended:
        if row_waits_window and not is_holder:
            return {"key": "waiting_window", "label": "waiting for the window", "since": tr.last_ts, "detail": "its row says so", "via": "row"}
        if row_open or (row_open is None and recently_messaged):
            return {"key": "ended", "label": "waiting for a message", "since": tr.last_ts,
                    "detail": "its turn ended; a message (from the lead, its advisor) wakes it", "sub": "waiting"}
        return {"key": "ended", "label": "done", "since": tr.last_ts, "detail": "", "sub": "done"}
    if tr.last_kind is None:
        return {"key": "unknown", "label": "no recent entries", "since": tr.last_ts, "detail": ""}
    return _ladder(tr, now)


def lead_state(tr, session, now):
    """The lead from its own transcript (the registry's busy/idle is only a hint: audit B3)."""
    if not session.get("alive"):
        return {"key": "dead", "label": "session ended", "since": tr.last_ts if tr else 0, "detail": ""}
    # Claude Code's "shell" (a session whose turn has ended, its own word for it unclear) is no state of its own: the
    # transcript says what the lead does, so an ended turn reads idle (the user, 2026-11-19: "why the left side panel it
    # has a teal dot, not yellow/orange?" ... "yes, show it as idle")
    if tr is None:
        if session.get("status") in ("idle", "shell"):
            return {"key": "idle", "label": "idle", "since": (session.get("statusUpdatedAt") or 0) / 1000, "detail": ""}
        return {"key": "unknown", "label": session.get("status") or "?", "since": 0, "detail": ""}
    p = tr.oldest_pending()
    # Claude Code itself says idle (for 30 s, so not a momentary flip): a turn that ended without leaving an entry
    # (interrupted, or the request failed) is over, not stuck
    # "shell" is its word for a turn that ended too, when it was said after the transcript's last entry (the user,
    # 2026-12-21: a lead read idle but its hex still moved: a task notice Claude Code filed after the turn, with
    # no model call, read as a prompt with no reply); a tool started after a "shell" is at work
    reg_t = (session.get("statusUpdatedAt") or 0) / 1000
    reg_idle = now - reg_t > 30 and (session.get("status") == "idle" or
                                     session.get("status") == "shell" and reg_t >= (tr.last_activity or 0) - 1)
    asks = next((q for q in tr.pending.values() if q["name"] in ASK_TOOLS), None)
    if asks:                                   # a question or a plan left open for the user: really waiting for you
        what = "a plan for you to approve" if asks["name"] == "ExitPlanMode" else "a question for you"
        return {"key": "waiting_user", "label": "waiting for you", "since": asks["t"], "detail": what}
    if session.get("status") == "waiting":     # Claude Code itself says it is held on you: a permission prompt, a dialog
        return {"key": "waiting_user", "label": "waiting for you", "since": (session.get("statusUpdatedAt") or 0) / 1000,
                "detail": WAITING_FOR.get(session.get("waitingFor"), "") or str(session.get("waitingFor") or "")[:60]}
    if p and reg_idle:
        return {"key": "idle", "label": "idle", "since": (session.get("statusUpdatedAt") or 0) / 1000, "detail": f"{p['name']} was cut short"}
    if p:
        age = now - p["t"]
        st = pending_state(tr, now, (), False)
        if age > 60:
            st["detail"] = (st.get("detail") or "") + " (or waiting for your approval?)"
        return st
    if tr.last_kind == "api_error":           # the request failed for good (the usage limit …): its turn is over
        e = tr.api_error
        return {"key": "idle", "label": "idle", "since": e["t"], "detail": f"its last request failed: {e['text'] or e['what']}"}
    ended = tr.last_kind in ("turn_end", "end", "handback")
    if ended or reg_idle and tr.last_kind is not None:       # its turn is over: idle until you write ...
        # ... unless a background job it started (a build) still runs: at work on it, as an agent is (the user,
        # 2026-11-28: "now the lead is busy, but the status shows idle"). Only this process's jobs: one started before a
        # --resume died with the old process and no notice of its end ever comes
        born = (session.get("startedAt") or 0) / 1000
        jobs = {k: t for k, t in tr.bg_pending.items() if t >= born - 5}
        # a watcher it left running (a usage meter, a limit, a show's end) is not work: it waits for days and the lead is
        # free (the user, 2026-12-10: "now the Lead is only run a script to monitor the weekly usage statistics, so
        # let's put it status as idle"); idle, the watcher named in the detail
        watch = {k: t for k, t in jobs.items() if is_watch(tr.bg_cmd.get(k, ""), tr.bg_desc.get(k, ""))}
        work = {k: t for k, t in jobs.items() if k not in watch}
        if work:
            return _on_job(tr, now, work, "its turn is over (you can write to it); a background job it started still runs: "
                           + (tr.bg_desc.get(max(work, key=work.get)) or "its job"))
        if watch:
            k = max(watch, key=watch.get)
            return {"key": "idle", "label": "idle", "since": tr.last_ts, "watch": tr.bg_desc.get(k) or "a watcher",
                    "detail": f"a watcher it started still runs ({_hours(now - watch[k])}): {tr.bg_desc.get(k) or 'its watcher'}"}
        if ended:
            return {"key": "idle", "label": "idle", "since": tr.last_ts, "detail": ""}
        return {"key": "idle", "label": "idle", "since": reg_t, "detail": "the last turn ended without a reply (interrupted?)"}
    if tr.last_kind is None:
        quiet = session.get("status") in ("idle", "shell")
        return {"key": "idle" if quiet else "unknown", "label": "idle" if quiet else "no recent entries", "since": tr.last_ts, "detail": ""}
    st = _ladder(tr, now)
    if st["key"] == "stuck":
        # the user, 2026-11-14 (a lead's "stuck? silent 25m" while its worker ran): say what is wrong. A lead that waits
        # on its agents has ended its turn (idle) or runs a tool (Agent, Bash); this one is mid-turn with no tool and
        # nothing back from the model, so its request is likely hung, and "stuck? silent" read as maybe just busy
        quiet = _dur(now - (tr.last_activity or tr.last_ts or now))
        asked = tr.prompt_t and tr.prompt_t >= tr.last_ts      # your prompt is the newest entry: it has no answer yet
        st.update(label=f"no reply · {quiet}",
                  long=(f"no reply to your {time.strftime('%H:%M', time.localtime(tr.prompt_t))} message · {quiet}" if asked
                        else f"no reply from the model · {quiet}"),
                  detail="Mid-turn, no tool running, and nothing back from the model: its request may be hung. "
                         "Press Esc in its terminal and send it again.")
    return st


def _dur(s):
    s = max(0, int(s))
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m"
    return f"{s // 3600}h {s % 3600 // 60}m"


def read_meta(path):
    try:
        with open(path) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


# ---- every step an agent took, for the panel's "all steps" (the user, 2026-11-19: "if want want to know what the status
# of the agent, e,g, it is doing what, and what is the curreent progress or steps"). Read on demand from the file itself
# (the tailer keeps the last 14 steps, and only since its backfill), then only what the file gains ----
STEPS_BACK = 32 << 20       # a longer file is read from this far before its end (a lead's can be a GB)
STEPS_MAX = 2000            # the newest kept
STEP_LINE_MAX = 8 << 20     # a longer line is not decoded (a huge Write)
STEP_NEEDLES = (b'"tool_use"', b'"tool_result"', b'"type":"text"')


class StepLog:
    """One transcript's steps, oldest first: each tool call ({t, tool, arg, d, cmd, err}) and each thing it said ("said")."""

    def __init__(self, path, homes=None):
        self.path = path
        self.homes = homes                       # several processes write it: each one's steps apart (see Router)
        self.router = Router(homes) if homes else None
        self.ino = None
        self.offset = 0
        self.partial = b""
        self.parts = collections.defaultdict(_Steps)   # a writer's home (None: not split) -> its steps
        self.cut = False                         # the file's start was not read: older steps are missing
        self.used = time.time()
        self.lock = threading.Lock()             # one read at a time; other logs (and the tick) are not held up

    def read(self):
        self.used = time.time()
        try:
            st = os.stat(self.path)
        except OSError:
            return
        skip = False
        if self.ino != st.st_ino or st.st_size < self.offset:      # first sight, replaced or truncated
            lock = self.lock
            self.__init__(self.path, self.homes)
            self.lock = lock                     # held by this read's caller
            self.ino = st.st_ino
            self.offset = max(0, st.st_size - STEPS_BACK)
            self.cut = skip = self.offset > 0
        if st.st_size <= self.offset:
            return
        try:
            with open(self.path, "rb") as f:
                f.seek(self.offset)
                data = f.read(st.st_size - self.offset)
        except OSError:
            return
        self.offset += len(data)
        lines = (self.partial + data).split(b"\n")
        self.partial = lines.pop()
        if skip and lines:
            lines = lines[1:]                    # read from the middle of a line
        for line in lines:
            if len(line) > STEP_LINE_MAX or line.startswith(SKIP_PREFIXES) or line.startswith(API_REQUEST):
                continue
            if not any(k in line for k in STEP_NEEDLES) and not (self.router and line.startswith(b'{"parentUuid"')):
                continue                         # no step in it (split: an entry with none still places its children)
            try:
                d = json.loads(line)
                for home, e in self.router.route(d) if self.router else ((None, d),):
                    self.parts[home].entry(e)
            except (ValueError, AttributeError, TypeError):
                continue
        for part in self.parts.values():
            if len(part.steps) > STEPS_MAX:
                del part.steps[:len(part.steps) - STEPS_MAX]
                part.cut = True

    def since(self, after=None, home=None):
        """{steps (oldest first), n, cut}: every step kept (of the process at `home`, when split), or from `after` (a
        time) on, so a page that has the rest asks only for what is new (a step at `after` comes again: its failure may
        have been marked since)."""
        part = self.parts.get(home.rstrip("/") or "/" if home else None) or _Steps()
        steps = part.steps if after is None else [x for x in part.steps if (x["t"] or 0) >= after]
        return {"steps": steps, "n": len(part.steps), "cut": self.cut or part.cut,
                "from": part.steps[0]["t"] if part.steps else None}


class _Steps:
    """One writer's steps in a StepLog."""

    def __init__(self):
        self.steps = []
        self.calls = collections.OrderedDict()   # tool_use id -> its step (a failed result marks it)
        self.cut = False                         # older steps were dropped (STEPS_MAX)

    def entry(self, d):
        typ = d.get("type")
        content = (d.get("message") or {}).get("content")
        if typ not in ("assistant", "user") or not isinstance(content, list):
            return
        t = ts_of(d)
        for c in content:
            if not isinstance(c, dict):
                continue
            if typ == "user":
                if c.get("type") == "tool_result" and c.get("is_error") and c.get("tool_use_id") in self.calls:
                    self.calls[c["tool_use_id"]]["err"] = True
            elif c.get("type") == "tool_use":
                name, inp = str(c.get("name") or "?"), c.get("input") if isinstance(c.get("input"), dict) else {}
                step = {"t": t, "tool": name, "arg": tool_arg(name, inp), "d": bool(name == "Bash" and str(inp.get("description") or "").strip())}
                if name == "Bash" and inp.get("command"):
                    step["cmd"] = clean_cmd(inp["command"], 300)
                elif name == "SendMessage":
                    step["to"] = clip(str(inp.get("to") or ""), 40)
                self.steps.append(step)
                if c.get("id"):
                    self.calls[c["id"]] = step
                    if len(self.calls) > 300:
                        self.calls.popitem(last=False)
            elif c.get("type") == "text" and str(c.get("text") or "").strip():
                self.steps.append({"t": t, "tool": "said", "arg": first_line(c["text"], 200)})
