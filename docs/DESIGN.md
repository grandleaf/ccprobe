# ccprobe: design (v1)

A local, read-only web dashboard for every Claude Code session on this Mac (in tmux or not), the agents those sessions
spawn, and the background-worker queue ("WTS"). The graph is drawn in the style of agent-flow, and it moves with the
live activity.

Inputs: the user's four goals, a feature advisor's and a UI advisor's notes (not published).
Status: revision 2, 2026-10-22. It applies a design audit (see §15), and v1 is implemented.

## 1. Goals and non-goals

| # | Goal (the user's) | Met by |
|---|---|---|
| G1 | A local web server showing the status of everything running in tmux / Claude Code | §4 discovery, §8 server |
| G2 | A diagram of each block's relationships, with dashed lines that show live activity | §5 agents, §9.3 graph, §9.6 motion |
| G3 | The worker's state shown correctly (WTS) | §6 WTS, the row ↔ agent binding, the mismatch alerts |
| G4 | The essential extra information | §7 alerts, the context gauge, the window lock card, notifications |

**Non-goals for v1:** dollar cost panels, a transcript viewer or search, LLM summaries, editing the queue, any action that
writes to a project or to Claude Code (ccprobe is **read-only**), auto-installing hooks, push to a phone, a database,
npm or any build step, Docker, multi-user auth, force-directed layout, and avatars. (These come from features.md §6;
some are P1 later, §13.)

## 2. Facts the design rests on (verified on this machine)

- `~/.claude/sessions/<pid>.json` holds one file per Claude process: `sessionId, cwd, name, version, status`
  (`busy|idle|shell`), `statusUpdatedAt` (ms), `startedAt`. `status` is only a **hint**: it stays `busy` after the lead's
  turn ends while background agents run (audit B3). The same dir holds `<pid>.<hash>.key` files, which ccprobe must
  **never** read. Two processes can share a `sessionId`: one conversation resumed in another folder (`claude --resume
  <id>`), then continued in its own (`claude --continue`); both write its one transcript. The model's session `id` is
  unique (`_unique_ids`): the first started keeps the conversation's id, a later one is `<id>@<pid>` (the user,
  2026-11-19: two rail cards lit at once). Sharers in different folders are told apart by folder (`_split_shared`,
  `agents.Router`; the user, 2026-11-22: a second project's card showed the first's agents and replies): every entry
  records the folder it was written in (`cwd`), and the two processes' entries never link to each other, so each
  reads only the entries written at or under its own folder. The entries with no folder are placed by what they
  name, never by a guess: a model call (`api-request`) builds on the call before (`base`), and each reply names the
  call it answers (`requestRef`), so a call is the process's whose reply it builds on (a first one waits for its own
  reply); the metadata batch written after a reply begins with `last-prompt`, naming its newest entry (`leafUuid`),
  and the rest of the batch (title, mode) goes with it. An entry nothing places goes to nobody: at the start of a read
  it is a title the next batch writes again (in one 1.1 GB shared file, going with the entry before put 7 of 1,670
  model calls and 2 of 1,664 batches with the wrong process). The file is read once for all its sharers
  (`agents.Shared`, and one `StepLog` keeping each one's steps apart). The lead's state, its steps and its agents
  follow: an agent belongs where its first entry was written. A sharer that exits still owns its entries: the homes
  seen stay while any process on the file is registered (`Collector.sharers`). The token counts still take the whole
  file. A worker queue's per-session file is the process's own:
  `<id>@<pid>.json` (queue.py's name for a later process), else `<id>.json` unless another live process holds it.
- tmux: `list-panes -a` gives `pane_pid`. The Claude process's **ppid is `pane_pid`** (verified for all 3 panes).
  `pane_title` is `✳ <title>` whether busy or idle, so it is not a state signal.
- Transcripts live at `~/.claude/projects/<cwd with / and . → ->/<sessionId>.jsonl`, and the agents at
  `…/<sessionId>/subagents/agent-<id>.jsonl` plus `.meta.json`. The directory name replaces every non-alphanumeric
  character of cwd with `-`, with a fallback of globbing for `<sessionId>.jsonl`. **Sizes:** the myproject main
  transcript is 1.07 GB, and its subagents total 3.3 GB across 76 agents (the largest is 1.03 GB). A whole-file read is
  never allowed.
- `agent-<id>.meta.json` = `{agentType, description, name?, toolUseId, spawnDepth, parentAgentId?, requestShape, model,
  finished?, isFork?, effort?}`. **`parentAgentId`** gives the parent of a nested agent directly. Spawn order comes from
  `st_birthtime`, because on APFS ctime equals mtime.
  `name` is the SendMessage address (`worker`, `mp111`, `part5`); it is absent for unnamed agents, and names get reused.
  `finished: true` appears even on a working agent, so it is **not** used for state.
- Entry types seen in the main transcript: `assistant`, `user`, `attachment`, `system`
  (`turn_duration | compact_boundary | informational | local_command`), `queue-operation`, `ai-title`,
  `permission-mode`, `api-request*` (very large blobs), `cost-state`, `file-history-*`, plus others. Unknown types
  are counted and ignored.
- `assistant` entries carry `message.content[]` with `tool_use {id, name, input}` and `message.usage` (context =
  `input + cache_read + cache_creation`), plus `model` and `timestamp`. `user` entries carry `tool_result {tool_use_id,
  is_error}`.
- An agent ends a run with a `SubagentHandback {message}` tool_use, which **gets its own tool_result** ("Report
  delivered…"). That result is not activity (B1). An assistant text block ends a turn only when it has
  `stop_reason: "end_turn"`; the writer emits one entry per block.
- A received message or notice is mostly a **`user` entry with a top-level `origin`**, and sometimes an
  `attachment.type == "queued_command"` with `attachment.origin` (B2). The kinds are:
  - `peer` (`from`, `senderTaskId`, `handback`);
  - `coordinator`;
  - `task-notification` (its text carries `<tool-use-id>`);
  - `human`;
  - `auto-continuation`.

  A hand-back goes to whoever last revived the agent, not necessarily its parent.
- A SendMessage tool_result's `toolUseResult` carries `resumedAgentId`/`revivedAgentId`/`pin.id` (M5).
- An `api-request` line (with `"type"` at byte 1) means a model call is in flight. It is the best thinking signal.
- `system/informational` includes notices such as "Usage limit reached · continuing automatically at 2:30am".
  `compact_boundary` carries `preTokens/postTokens`.
- Worker queue: `<root>/.autopilot/worker/{queue.md, state, mp_mode, lp_mode, titles.json, config.json}`. The lock is the
  dir `<root>/<config.lock>` with a `who` file; a project with several window slots lists them in `config.locks`
  (queue.py's `lock_paths` and `one_lock_text`), each read as its own slot with its own holder. `~/.claude/skills/worker/scripts/queue.py` exposes `Queue(root)` (`rows`,
  `kind`, `read_state`, `group_mode`, `lock_text`, `pinned`) and the helpers `hp_line`, `short_status`, `title_of`,
  `runs_on` and `table_rows`. `wts` = `window()` + `caffeinate` + per-group `table_rows(q, rows_of_group, False)`.

## 3. Architecture

```
ccprobe.py                 entry point: CLI, starts the collector thread and the HTTP server
ccprobe/
  tail.py                  incremental JSONL tailer (offset/inode/partial line, cheap skip of huge lines)
  sessions.py              discovery: registry + liveness + tmux join
  agents.py                transcript reducer: per-transcript state, agent registry, messages, events
  wts.py                   read-only bridge to queue.py, row↔agent binding, lock card
  alerts.py                rule engine, with stable keys and first-seen times
  model.py                 one tick: build the whole JSON model from the above
  server.py                HTTP: static files, /api/state, /api/events (SSE), auth, headers
static/
  index.html  app.css  app.js  theme.js     (no framework, no build step)
tests/                      unittest with synthetic fixtures; a read-only smoke test against the live data
docs/                       DESIGN.md
```

Python ≥ 3.10, standard library only (3.14 is installed). One **collector thread** ticks every 1.5 s and builds an
immutable model dict. The HTTP handlers only read the latest model under a lock. SSE clients get the full model whenever
its hash changes, plus a `: ping` every 15 s. At this size a full model (~50–150 KB) beats diffs: it is simpler and
cannot drift.

**The page reloads itself on new code (2026-11-13).** The stream also carries `event: code`, a fingerprint of the
page's files (each name, size and modification time, read at most once a second), on connect and whenever it changes;
polling gets it as the `X-Ccprobe-Code` header on `/api/state`. The page keeps the first one it sees and reloads 1.5 s
after a different one stops changing, so an edit across several files lands whole. A restarted server with the same
files sends the same fingerprint, so nothing reloads. Before, a tab opened before a fix kept the old code (a helper
still sat diagonally after the pairs change) until you reloaded it by hand.

## 4. Session discovery (`sessions.py`)

Each tick:
1. Read `~/.claude/sessions/*.json` (exactly that glob, never `*.key`), keeping only these fields: `pid, sessionId, cwd,
   name, version, status, statusUpdatedAt, startedAt, kind`.
2. Alive check: `os.kill(pid, 0)` (a PermissionError counts as alive). Dead entries are shown greyed out for 10 min,
   then dropped.
3. tmux: `tmux list-panes -a -F '#{pane_pid}\t#{session_name}\t#{window_index}.#{pane_index}\t#{pane_title}'` (cached
   for 5 s, and a failure → no tmux info). Join on `ppid(session.pid) == pane_pid`, where ppid comes from one
   `ps -A -o pid=,ppid=` per tick. Sessions outside tmux are shown with the tag `no tmux`.
4. The transcript path is derived from cwd + sessionId. If it is missing, the session still shows, with "no transcript".
5. **Project root** for WTS = cwd if `<cwd>/.autopilot/worker/queue.md` exists.

## 5. Transcripts and agents (`tail.py`, `agents.py`)

### 5.1 Tailer
State per file: `(dev, inode, offset, partial)`. On first sight, seek to `max(0, size − BACKFILL)` (main 16 MB, agent
4 MB) and drop the first partial line. Each tick, read `size − offset` bytes (capped at 32 MB per tick per file; the rest
waits for the next tick). Reset when the inode changes or the size shrinks. **Cheap skip:** a line longer than 2 MB, or
whose first 120 bytes contain `"type":"api-request` / `"type":"file-history`, is skipped without `json.loads`. Every
decode error is counted, never raised.

### 5.2 Which agents are watched
Each tick, `os.scandir(subagents/)` (stat only) for every live session. An agent is **in view** when its jsonl mtime is
inside the activity window (default 6 h, `--window`), when it is bound to an open WTS row, or when it holds the lock.
Agents outside the view are not tailed. Their meta is still read once (name, description) so that names resolve.

### 5.3 Per-transcript reducer
Kept per transcript (main or agent), updated from new entries only:
- `last_ts`, `last_kind` (assistant-tool / assistant-text / handback / user / tool_result / queued_command / system)
- `pending`: a dict `tool_use_id → {name, arg, t}`. An entry is added on tool_use (except SubagentHandback) and removed on
  a matching tool_result.
- `bg_pending`: tool_use ids of `Bash` with `run_in_background: true`, removed when a queued_command's text carries the
  id
- `ctx`, `model` from the last `usage`; `compactions[]` from compact_boundary
- `said`: the first line of the last assistant text (≤ 200 chars)
- `recent[]`: the last 8 tool calls `{t, tool, arg}`, with arg = command | file_path | description | pattern | summary,
  redacted and cut to 110 chars
- `events[]`: a ring of `{t, tool}` inside the timeline window (≤ 2000 per transcript)
- `messages[]`: SendMessage `{t, to, summary}` and SubagentHandback `{t, summary}`
- `spawns[]`: Agent tool_uses `{t, tool_use_id, name, description}`
- `qstate[]`: `queue.py state N --text "<head>` calls seen in Bash commands, plus whether their tool_result was an error
- `notices[]`: system/informational texts with `t` (for the usage-limit alert)

### 5.4 Registry and edges
- **Identity** = agent id (from the file name). **Name** = `meta.name`, else none. **Label** = name, else a short
  description, else the id prefix. A SendMessage `to` resolves as `main` → the lead, else the **latest** in-view agent
  with that `meta.name` (by spawn time = jsonl ctime), else a raw id, else "unknown <to>" (counted).
- **Parent** = the transcript whose `spawns[]` holds `meta.toolUseId`. When it is not found (the spawn was older than
  the backfill), fall back to the lead when `spawnDepth == 1`.
- **Edges:** parent→child (spawn), and message edges between any two nodes that exchanged a SendMessage in the window.
  An edge is "hot" while a message crossed it in the last 60 s, or while the child is busy on a task its parent gave it.
- **Message events** (for pulses): `{id, t, from, to, kind: send|handback|spawn, summary}`, the last 200 per session.

### 5.5 Agent state (first rule that matches wins)
| key | label example | rule |
|---|---|---|
| `dead` | dead | the owning session pid is not alive |
| `waiting_window` | waiting for the window | a pending Bash whose command contains the lock path and `until`/`while`; or the bound row's State says "waiting for the window" with no pending tool |
| `running` | Bash 6m · `cd ~sf…` | a pending tool_use (the oldest pending one is shown, with how long it has run). A pending `until`/`sleep` poll loop is labelled **polling** |
| `ended_bg` | waiting on Blender / licence / build / capture / tests / its job · how long (whole hours past the first, so it fits) | the last kind is handback/text and `bg_pending` is not empty; the newest job's command and description say what it is (`what_of`). A running or polling Bash is named the same way (`Blender · 5m`, `waiting on a build · 3m`). A helper in it whose meta says `finished` and whose task is done or closed is *done* (2026-11-15: adv378 "waiting on its job · 1h" under done row 378, its job never reporting back); the flag alone does not tell, as a worker waiting on its build reads `finished` too until the job wakes it |
| `ended` | waiting for a message (its turn ended; a message wakes it) / done | the last kind is handback, or a final assistant text with no pending tool. The subtype is *waiting* if the bound row is open, else *done* |
| `thinking` | thinking | the last kind is user/tool_result/queued_command and the file grew in the last 120 s |
| `ended` (stopped) | stopped: weekly limit / 5-hour limit / API error 529 | the last entry is an API error message (`isApiErrorMessage`: the request failed after Claude Code's retries, the usage limit or an overload): the agent has stopped, finished like a TaskStop; the lead is idle, the error in its detail. A row's agent stopped so stays in view while its row is open and no newer agent has the task, with a red alert (2026-11-15: helpers that hit the weekly limit read "stuck? silent 16m", one alert each) |
| `stuck` | stuck? silent 12m | none of the above, and no growth for ≥ 10 min (shown as a question) ; the lead says "no reply · 12m" (2026-11-14: mid-turn with no tool running it is not busy with its agents, whose waits end its turn or run as a tool, but likely a hung request) |
| `unknown` | unknown | the parser could not tell |

**The lead** (the main transcript): `dead` if the pid is dead; registry `idle` → `waiting_user` ("waiting for you");
`shell` is no state of its own: the transcript decides, so an ended turn reads `idle`, and the rail's dot is idle's
amber (the user, 2026-11-19: a cyan dot for an idle session); `busy` → `running` (pending tool) or `thinking`.
An idle lead whose agents are still at work (running, thinking, polling, stuck, waiting on their own job or for the
window: `AT_WORK`) is not idle on the rail: its dot is a green ring, its line "1 agent at work", and it
sorts with the busy sessions (the user, 2026-11-22: an HP task waiting on its own background job under an amber dot).
A lead whose turn is over while a background job it started still runs (a build) is `ended_bg` too, as an agent is:
"waiting on build · 5m", the same green ring, sorted with the busy (the user, 2026-11-28: "now the lead is busy, but
the status shows idle"). Only jobs started since the process began count (`startedAt`): one from before a `--resume`
died with the old process, and no notice of its end ever comes.

### 5.6 Context gauge
`ctx_max` = 1 000 000 by default (the Opus 5.5 / Fable sessions here run 1M windows; one compaction shows `preTokens`
967 765), and `--ctx-max` overrides it. Shown as a bar (amber at ≥ 80 %, red at ≥ 90 %). No pill and no alert: removed at the user's request (2026-10-22).

## 6. WTS bridge (`wts.py`), for goal G3

- Load `queue.py` with `importlib.util.spec_from_file_location`. Reload when its mtime changes. **Only** call `Queue(root)`,
  `.rows()`, `.kind()`, `.read_state()`, `.group_mode()`, `.lock_text()`, `.pinned()`, `.owner()`, `.cfg`, `PRIS`, `hp_line`, `table_rows`, `history_rows`. Never
  call a writer (`save`, `set_row`, `mark_reviewed`, `set_title`, `write_state`). A wrapper exposes only those reads. Any
  exception becomes the model entry `wts.error` and does not stop the tick. When `queue.py` is missing, the fallback is
  to run `queue.py wts` and show the raw text.
- The model per project root: `{hp_line, modes:{MP,LP}, state_file, groups:{HP:[…],MP:[…],LP:[…]}, window:{held, who,
  since, holder, waiters[]}, caffeinate}`. Each row is `{n, title, runs_on, status (= short_status text), kind, acc,
  agent?}`, in the same order as `wts` (via `table_rows` per group). This means ccprobe and `wts` can never disagree on
  a row.
- **Row ↔ agent binding:**
  1. The HP row named by `state` = `running N` → the latest agent named `worker`.
  2. An agent whose description matches `(?:Task|MP|LP|HP)\s*(\d+)` → that row.
  3. The last `queue.py state N` call made by an agent → row N.
  4. Otherwise, no binding. Satellite agents (auditors) get an **anchor**: of the nodes they messaged (the lead aside),
     one still at work before one that has finished, then the most messages, then the latest; else their parent. (Until
     2026-11-13 it was the most messages alone, so a worker's advisor stayed on the worker it had replaced, and lost
     its line to the task's worker, until the successor had out-talked it: 27 minutes for task 319.)
- **Role** = `worker` (the agent named `worker`), `mp`/`lp` (bound to a row in that group), else `helper`.
- **Window card:**
  - `held/who` = `lock_text()`; `since` = the lock dir's mtime.
  - `holder` = the node whose label or name matches the first word of `who` (`lead…` → the lead, `worker…` → the worker,
    `style-auditor…` → the agent whose description contains "auditor"); otherwise none.
  - `waiters` = nodes in the `waiting_window` state.

## 7. Alerts (`alerts.py`), for goal G4

Pure functions over (the model, the previous model). Each alert is `{key, sev: red|amber|info, title, detail, since,
session, agent?}`. `since` = the first tick its key was seen; it is kept in memory while the key stays present.

| sev | key | rule |
|---|---|---|
| red | `asks:<n>` | a row's kind is `asks` ("needs the user") |
| red | `usage-limit:<sid>` | a usage-limit notice in the last 60 min |
| red | `stale-lock:<root>` | the lock has been held ≥ 15 min and the holder is `ended`/`dead`/`stuck`/unknown |
| red | `orphan-row:<n>` | the row is `active` and its bound agent is `dead` (one waiting for a message is how a task normally waits: no alert, and no "does not match" mark in the WTS tab) |
| red | `stale-row:<n>` | an agent's `queue.py state N --text "<head>"` was an error, or ≥ 2 min later the row's state does not start with that head |
| amber | `mode-breach:<root>:<grp>` | MP or LP is `desk`/`paused`, but an agent of that group holds the lock |
| amber | `waiting-free:<agent>` | a waiter exists and the lock has been free ≥ 2 min |
| amber | `stuck:<agent>` | state `stuck` ; the lead's reads "no reply to your 19:34 message · 26m" (or "from the model" mid-turn), and says to press Esc and resend |
| amber | `caffeinate:<root>` | this session holds no keep-awake while its HP state is running or an agent is busy (another session's does not count: §25) |

Dismiss and snooze happen in the page (localStorage, keyed by `key + title`, so a changed condition shows again).
Browser notifications fire once per new red key (§9.8).

## 7b. Events (`feed.py`)

Alerts say what is wrong now and go when it is fixed; the Events tab says what happened, so you can catch up after
being away. Each tick is compared with the last, and each change becomes an event: `{id, t, cat, sev, icon, title,
detail}` plus, when they apply, `agent` (selectable), `n` (task), `group`, `notes`, `dur`, `end`, `model`.

| cat | Events | Extra |
|---|---|---|
| task | queued (its title, runs on); started / resumed; paused; on hold; needs you; done; reviewed by the lead; accepted (gone from the table after done) or left the queue; moved HP → LP; queued again; HP worker paused / stopped / running again; MP/LP set to running / desk-only / paused | the row's title; the State without its head; how long it took (from its start, or its agent's); notes link |
| agent | started (by the lead) or spawned by another agent; finished; stopped by you; died; looks stuck; the lead waiting for you; usage limit reached / lifted; the lead's context compacted | what it was started for; its model; its last words when it finishes; how long it ran |
| window | a hold, one event per hold (`HP 213 holds win1`, then `held win1 08:30–08:34 · 4m`, updated in place); a row waiting for a window and getting one; a window reserved for / freed from your shows; the app opened / closed | holder, its lock text, how long |
| alert | raised, then marked resolved in place: the alerts no other event tells (stale lock, orphaned or stale row, mode breach, window free while agents wait, caffeinate off) | the alert's detail; how long it was open |
| session | the session started / ended; caffeinate on / off | |

Kept in memory only (ccprobe writes nothing): 24 h, at most 600 per session and per project queue. After a restart,
first sight puts back what the model dates: agents' starts and ends, rows done (their `done HH:MM`), windows held
since their lock's time. A row merely present is not news. Per session, the model carries `feed: {rev, recent}` (the
last 60 ids with kind and severity) for the tab's unread count; the list itself comes from `/api/feed?s=` while the
tab is open, fetched again when `rev` changes. The tab: filter chips per kind (Windows off at first: it is the
busiest), days as headers, newest first, a cyan edge on what came since you last had it open, the agent's name a link
to it on the graph, a notes link for a task with notes. Task done is no longer an info alert, and the HP state file
is no longer checked against the queue or the worker: the Events tab and the queue tell those.

## 8. Server (`server.py`) and security

- `ThreadingHTTPServer` on **127.0.0.1** (default port 8787). `--host` other than loopback is refused unless
  `--i-know-this-exposes-transcripts` is given.
- **Token:** 32 random bytes in `~/.config/ccprobe/token` (mode 600, created on first run). `GET /?t=<token>` sets an
  `HttpOnly; SameSite=Strict` cookie and redirects to `/`. Every `/api/*` route and `/` require the cookie (or an
  `X-Ccprobe-Token` header). The CLI prints the URL with the token, and `--open` opens it.
- `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (this guards against DNS rebinding). There are no CORS headers.
  Responses set `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and the CSP `default-src 'self'; img-src 'self'
  data:; style-src 'self'; script-src 'self'; connect-src 'self'`.
- Routes: `/` (index.html), `/static/<allow-listed name>`, `/api/state` (JSON), `/api/events` (SSE), `/api/health`;
  the panel's questions, each by session and an id or task number from the model: `/api/agent`, `/api/message`,
  `/api/steps`, `/api/feed`, `/api/history`, `/api/task`, `/api/notes`, `/api/notes-pic` (§19, §21, §27, §28).
  **There is no file-path endpoint.**
- **Redaction:** before anything enters the model, `sk-ant-…`, `sk-…`, `ghp_…`, `Bearer …`, `token=…`,
  `password=…` and `Authorization:` values become `‹redacted›`. Arguments are cut to 110 chars.
- ccprobe writes nothing except its own token file.
- The model never includes `messagingSocketPath`, `bridgeSessionId` or any `.key` file.

## 9. The page (`static/`)

### 9.1 Theme and tokens
- Every colour is a CSS token on `:root`. These come from ui.md §1: the dark "observatory" set, and the light "daylight
  blueprint" set with darker accents, a dot grid instead of stars, and halos instead of blur.
- JS uses only `var(--x)` strings, never hex values.
- `theme.js` is loaded synchronously in `<head>` and sets `data-theme` from settings (dark until one is chosen) before
  the first paint. `System` follows `prefers-color-scheme`, live.
- Contrast: `--muted ≥ 4.5:1` (`#7d8ab0` dark), and `--dim` is used for decoration only.

### 9.2 Layout
- The header is one line, with no wrap:
  - left: brand, connection pill;
  - middle: window chip, HP chip, MP and LP chips;
  - right: alerts badge, ⚙.
- Rail (230 px): the session list with a status dot, project name, tmux tag, agent-count badge, status and since. The
  starting selection is the busiest session with a WTS, else the first busy one, else the first.
- Stage: the graph SVG, with a ticker at the top left and a collapsible legend at the bottom left.
- Side panel (380 px), with three tabs:
  - **Agent:** the selected node.
  - **WTS:** the project's tables.
  - **Alerts.**
- Timeline (bottom).
- Below 1100 px the panes stack: rail on top as horizontal cards, graph at 65 vh, then panel, then timeline.

### 9.3 Graph: role-band layout (ui.md §3)
- **Virtual space:** 1100 wide; the height grows with content.
- **Row 0:** the lead, top centre.
- **Row 1:**
  - the HP worker in the centre-left;
  - running MP/LP agents to its right, ordered by task number;
  - other running agents, the helpers with no anchor, after them.
- **Satellites:** helpers with an anchor sit on fixed angular slots around it, assigned in spawn order: below the
  anchor ±35°, then ±70°, at radius 150.
- **Parked column (right):** agents whose state is `waiting_window` or whose row is paused/parked, sorted by task
  number. With more than 4, it becomes 2 columns.
- **Resource row (bottom):** a card per window slot, spread evenly about the lead; each holder has a red line to the
  card of the slot it holds. The HP queue card left the row (2026-11-14, the user: "maybe we can give it a better place
  instead of in the bottom middle?", option A of four): it is an HTML card in the graph's top-left corner, fixed to
  the view, so it never collides with agents and needs no place in the layout (it had no line since 2026-11-13: that
  went to the first worker in the list, a leftover from one HP worker per project). A click opens the WTS tab at HP;
  the message ticker moves down under it while it shows.
- **Finished** agents (`ended` + done for over 2 min, or `dead`): they dim to 35 % and shrink to 0.7×. After 2 min more
  they collapse into a "✓ N finished" chip under their anchor or the lead; clicking it expands them. The "Show finished"
  setting hides them entirely.
- **Stability:** `slotOf: Map(id → slot)` is reassigned only when the set of nodes or a node's band changes, and
  nodes move with a 400 ms transform tween.
- **Keyed DOM:** `nodes: Map(id → parts)` and `edges: Map(key → parts)`. Each tick only calls `setAttribute` and
  `textContent` on what changed. There is no `innerHTML` wipe.
- **Cards:** at most 3 speech bubbles and 3 tool cards. The selected node goes first. Then a bubble goes to the newest
  words (when each agent's text was first seen), and a tool card stays with its agent while that agent runs tools.
  Cards already up are placed before new ones, and a card whose words change size tries its side of the node first.
  Before 2026-11-15 both kinds went to the agents with the newest last entry, which changed nearly every tick with four
  or more at work, so cards came and went every second or two.
  - Candidate positions E, SE, NE, W, SW, NW.
  - Take the first rect that hits no node box and no placed card. Text is measured with a canvas `measureText`.
  - Each card is opaque, tethered by a 1 px line in the node colour, and drawn above the edges. When nothing fits, it
    is shown only on hover or selection.
  - The bubble header is "<name> says".
- **Edge labels** get a `paint-order: stroke` halo. The spawn-edge label is dropped.
- **Viewport:**
  - Fit-to-content on layout change (unless the user has panned).
  - ⌘/Ctrl + wheel zoom (0.4–3×; a pinch too; a plain wheel scrolls the page, 2026-11-15) and drag to pan.
  - `F` fits; when the user has panned and the layout then changes, a "⤢ Fit" button appears.

### 9.4 Status vocabulary and icons
- There is one mapping: model state key / row kind → `{icon, colour, word}`:
  - `running` ⏵ green
  - `thinking` ⋯ cyan
  - `waiting`/`polling` ⏳ slate
  - `waiting_window` and `parked` ✋ amber
  - `asks`/`waiting_user` ? rose
  - `ended`/`done` ✓ green, dimmed
  - `stuck` ! amber
  - `dead` ✕ red
  - `queued` ⏳ slate
- The icons are an inline SVG `<symbol>` sprite drawn with `currentColor`. There is **no emoji** in the SVG, the chips or
  the status cells. Quoted text (said / WTS task text) is shown as written.

### 9.5 Node anatomy
Each node shows:
- a halo;
- a hex in `--c`;
- in the hex, who it is, in the hex's colour: a small line over a big one, the group over the task and its round
  (`HP` / `184e`, `MP` / `111`), a helper's name split at its number (`adv` / `184d`), or `Lead`; one line when the
  hex is small or the name has no number;
- a status badge at its upper-left corner, only when it is not at work (the spinning arc says when it is): the state's
  **mark** (`markOf`, `MARK`), an outlined disc whose ring and icon take the mark's colour. Each kind of waiting has
  its own icon and a colour far from the others: `msg` ✈ cyan (a message: a worker between turns or waiting for its
  advisor), `blender` the Blender logo in its orange with its own white and blue eye (`state.what` from the job's
  command), `job` ⚙ magenta (any other job), `poll` ↻ lime, `paused` ⏸ yellow, `window` four squares amber, `hold` ⧗
  amber (both violet until 2026-11-18, when done rows took violet: the user, "do you think if we need to change the
  subtitle's color"), `stuck` a clock red, `dead` ✕ red, `review` an eye teal (its task row is done
  and the lead has not reviewed it: "to review" in the row's status, from queue.py's short_status; the worker and the
  task's advisor stay on the graph, `_review_state`, and finish once the row is reviewed, accepted or closed; the
  a project's lead, with the user, 2026-11-18: "a worker should not show ✓ finished until the lead has reviewed its
  task"), `done` ✓ blue, the lead's `ask` ? rose. The status line and the WTS agent
  line show the same mark. Every badge is centred on a corner of the hex, one corner each (`hexCorner`; the user,
  2026-11-26: "put their the same style as the "f" legend, at the vertex"; until then only the `f` was, the others
  stood off the outline): the status mark upper left, "!" alerts (red) at the top, the `f` upper right, the window's
  lock lower right, notes (a green page) lower left; the bottom corner is the label's;
- on the hex's right shoulder, an outlined mauve disc with `f` for an agent on a Fable model (`isFable`; on the top
  point it looked odd: the user, 2026-11-19). It no longer moves when "!" shows (until 2026-11-26 both shared the
  upper right);
- tips: the hex's own tip starts with its name and model, `HP 35 (Fable 5.2)`. Each badge has a tip of its own, about
  that badge only (`legend` in `makeNode`): the status mark's name and meaning (`MARKTIP`) with the state's words, the
  alerts on the agent, the window it holds and for how long, its notes, its Fable model (the user, 2026-11-19: "just
  show the info regards the lengend, not the task");
- under the hex, the task's title (a helper: its job, without its name; the lead and a finished agent: their name),
  and for the lead its session title below it;
- a status line with its icon;
- a context bar;
- a meta line: `810k / 1M · Bash 6m`;
- an alert `!` badge.

The selected node gets a dashed outer hex. Nodes are focusable (`tabindex=0`, with an aria-label).

### 9.6 Motion (ui.md §5)
- **Events animate:**
  - a message pulse (a glowing spot, 2.4 s: it swells in, travels, then flares at the receiver; at most 3 at a time, with a burst collapsed into `×N`);
  - a tool-card pop (150 ms) that fades out 8 s after the last call;
  - a state-change ring flash (600 ms);
  - node enter (300 ms).
- **Steady state:**
  - one spinning arc per `running`/`thinking` node;
  - a dash flow only on hot edges, and never on one with a held end (an agent paused or on hold: `isHeld`; the user,
    2026-11-29: "when I hex is paused, lines related to it should be no animation", after the PAUSE message sent to
    each worker kept every line flowing for minutes while nothing moved). Waiting for the window is not held;
  - no blinking, and no breathing dots.
  - The arcs and the dash flow step together on one clock, 30 times a second (`FLOW_FPS`), not on every refresh. Each
    step makes Firefox redraw the graph on the CPU (in its GPU process); on a 6K screen at 120 Hz or more that took 1-2.4
    cores; at 30 steps a second the motion looks the same.
- There are no blur filters on animated elements. All pulses share one rAF loop.
- **Hidden tab:** `body.paused` stops CSS animation and the rAF loop, while SSE keeps updating the state. On return the
  ticker shows "+N events while away" and the missed pulses are not replayed.
- **Motion setting:**
  - **Full**.
  - **Reduced** (the default when `prefers-reduced-motion` is set): no spin or dash flow, and a pulse becomes a 400 ms
    edge highlight.
  - **Off**.

### 9.7 Side panel, WTS, timeline
- **Agent tab** (revised 2026-10-24, §19): title and status; description · model; from <parent> · started · active;
  Now; task cell with the Brief fold; context; Report; files changed; recent tools; messages.
- **AG, the lead's own agents (2026-11-14).** The user: "I want to make them a home in the WTS, since most time i use
  the wTS table ... they should work like a normal wTS task ... I also want to do the things like \"accept\"". The
  worker skill's fourth table (`PRIS` in queue.py; an older queue.py has three, and the tab shows three). The lead files
  a row before it starts an agent outside the queue, and names it `ag<N>`, so `RE_NAME_TASK` ties it to its row like
  `mp111`; its role is `ag` (indigo, a task-sized hex labelled "AG N"). No limit, no mode, and never counted for the
  keep-awake (the caffeinate alert leaves AG agents out) or for END. A row keeps the session that filed it
  (`titles.json` `_session`): in another session's view it says "its agent is in another session" instead of "no agent
  seen". Accepting a row is the lead's (`accept N` stops its agent first): ccprobe stays read-only. The lead's live
  agents that no row or task is tied to (role helper, parent the lead, not finished, no task it helps: a skill's own
  run such as /code-review, a fork, one not filed) are rows of the table too, after the numbered ones (the user,
  2026-11-14: "yes do it as option 1", over a muted "Not filed" line under the table, after the code-review agent
  showed on the graph but not in AG). `unfiled()` in app.js makes them: number "—", the description without its name
  for a title (or the name), "not filed" where a row's State goes (when it started in the tip), its live state on the
  line under it like a bound row's agent, a click selects it. It leaves when it finishes. They count in the jump
  bar's AG number and keep the heading "running" (`groupHead`'s `more`); the graph's queue card ("AG N open") counts
  filed rows only.
- **A row's crew** (the user, 2026-11-15: "task 377 spawn a couple of subagent, but it is not show in the LP section
  ... this is also true for the adv HEX, e.g. HP378 has adv378 for advisor"). `crewOf()` in app.js gives each helper
  to the row of its nearest agent with a number (its own `helps`, as an advisor or critic the lead started for the
  task, else up its parents to the task's agent), with its depth under the row; one with no numbered agent above it
  goes to the unfiled AG row of its top agent. `crewLines()` draws, under the row's agent line, one indented line per
  live one (a tree corner, its name in its role's colour, its state's mark and words; a click selects it), then the
  finished ones in one muted line while the row is open, with how many stopped on an API error and why. A usage limit
  that has reset since (`limitPassed()`: the plan's reading for its window, taken after the stop, under 100%) is old
  news and leaves the line ("17 finished"); the tip keeps each one's reason and time (the user, 2026-11-15: "the
  weekly limit message in the WTS table, why it is still there. weekly limit has been reset").
- **The side panel keeps the reader's place** (the user, 2026-11-15: "sometime I found the wts table automatically
  scroll to the first row"). It was the pane's own scrollTop carried from one rebuild to the next, so one short
  rebuild lost it for good: a tab stood in for a tick (a queue read that failed), or a model still loading after a
  restart, clamped it to 0; and the page's reload when its code changes started at the top. Now `PS` keeps, per tab,
  session and (Agent tab) agent, the place the reader last scrolled to (scroll events the page caused are told apart
  by the value it set). A rebuild too short for it keeps it for when the content is back, for a minute (after that it
  really shrank). On `pagehide` the session, tab, agent and places go to sessionStorage (this browser tab only), and
  the reload comes back to them.
- **HX, the history (2026-11-14; named HX, two letters like the tables, the same day).** The user: "any accepted, or aborted task goes to there, and it is default collapsed, we can
  expand it". queue.py's `history_rows` orders the closed rows (✔, or `n/a`), newest first, by the date and time in
  the Accepted cell (`accept` and `close` stamp a time since that day; older rows have a date only, old n/a rows none
  and come last, under "Earlier"), so `wts hx` (or `wts history`) and the tab agree. The model carries the newest 50 (`history`) and
  the count (`history_n`): one project had 334, about 40 KB on every update for rows that are rarely opened. "Show all"
  asks `/api/history?s=<session>` (by session, never a path; relayed to a remote like the notes). The section is
  collapsed by default, its state kept per viewer. A jump to History or to a linked row ("folded into 312") goes
  straight there, below the sticky jump bar whatever its height: a smooth scroll that long was cut short by the
  panel's next update. `reopen N` (the lead's) clears the Accepted cell; ccprobe stays read-only.
- **WTS tab:**
  - group headers `HP · ⏵ running 152 · Worker (Opus 5.5)`, `MP · desk-only`, `LP · desk-only`;
    the model in a header is the one most of its rows run on (`Opus 5.5 +1` when one or more differ, the tip counting
    each); a row on another model has a small tag before its title (`Sonnet`, the version dropped when it matches),
    and every row's tip starts `Runs on …` (2026-11-08: one row on another model used to put a model line under
    every row);
    a group none of whose rows can run (only done rows, or paused ones under a running mode, or none) reads `idle`
    (moon), here and in the header chips; the tip keeps the mode its file says;
  - a sticky bar: the jumps `HP 17 · MP 6 · LP 3` on the left, the window slots and the build lock on the right
    (2026-11-08: they had a line each, three lines for `win0 free`, `win1 free`, `Build free`). Each is only its
    name, `win0 win1 build`, in a pill with a rounded outline, free or held (the user, 2026-11-14: the holder and time
    on the pill made the bar long enough to take two lines): free is outlined in green by an open lock (slate: kept
    for your shows), held is filled in its colour (red, orange; amber for the build) by a closed lock; the tip says
    who holds it, since when and which agent. No pill for the waiters (2026-11-14): each waiting row says so under
    itself. When they do not fit beside the jumps they take a line of their own, still on the right;
  - icon rows. The current row is expanded, and queued rows are one line that expands on click. ⚙ "Two-line WTS
    rows" (§9.8) lets the other rows' titles take two lines, and a status with a time two pills (when, how long).
  - a time on another day reads month/day, `11/14 20:51` (no leading zeros); today's is `HH:MM` alone (the user,
    2026-11-15: "use a shorter format like 11/10 20:51 to save space"; it was `14 Nov 20:51`).
  - Clicking a row with an agent selects it in the graph and flashes the node.
  - Next to a bound row's State it shows that agent's **observed** state, e.g. `in progress 17:04 · agent: running
    Bash 2m`. A mismatch shows in amber.
- **Alerts tab:**
  - sorted by severity, then by since;
  - each alert shows its time, the agent as a link, the detail, and Dismiss / Snooze 1 h.
  - The badge counts undismissed alerts: red if any is red, amber otherwise, hidden at 0.
  - The title shows `(N) ccprobe`.
- **Timeline:**
  - one lane per node in graph order; finished nodes are dimmed and folded under "finished (n)";
  - dots coloured by tool, with dense bursts binned into bars. The bins are 3 px of time cut from the epoch, not 3 px of
    screen, so a call keeps its company as the timeline slides. Screen bins split and rejoined close pairs on every
    refresh. Bin centres are rounded to device pixels, and they all move together;
  - message arcs at 0.25 opacity, or 0.9 when they touch the selected node;
  - compaction markers;
  - a fixed "now" line at the right;
  - the span comes from settings (15m / 45m / 2h / 6h);
  - clicking a lane label selects its node.
  - Tooltips are a single shared HTML tooltip div (150 ms delay), not SVG `<title>`.

### 9.8 Settings gear (ui.md §2)
- A popover with these settings:
  - Theme (System / Light / Dark)
  - Motion (Full / Reduced / Off)
  - Timeline (15m / 45m / 2h / 6h)
  - Show finished agents
  - Auto-hide done agents (on by default)
  - Show all relationships (on by default)
  - Compact nodes
  - Two-line WTS rows (on by default, 2026-11-15): a WTS or HX row's title runs onto a second line before it is cut
    (a row at work wraps in full either way), so the title has more of the row. The user: "now it is too short, and
    the text display trimmed". A status with a time (in progress, paused, parked, asking, done) is two pills, right
    aligned, one on each of the row's two lines, each only as wide as it needs (the user, 2026-11-15: "suggest to do
    two pills, one first line, one second line, both right aligned, the first pill show the start date, and the second
    pill shows the time it taken"): line 1 the icon and the start or done time, always with its day (`11/15 18:54`, `11/14 23:42`: today's too, so the first pills read alike), line 2 a
    stopwatch (`i-timer`) and how long (`1h 46m`). Same colours and kinds as the one pill (filled at work, outlined
    when done) and the same tip. A done row's left edge bar is its pill's violet (`.wrow.fin`; the user, 2026-11-18:
    "should also put a purple color bar (same color as the two capsule) to indicate they have been done?"; at half
    strength it read "a little of dull"). Every first pill in the tab has one width (the user, 2026-11-15: "try to make all the
    first pill a same size ... think to add an icron ahead of the text of the second pill"; then "for the second pill,
    do't make them fix size"): the font is monospace, so `wtsPanel` sets `--pw1` on the panel to the widest stamp
    (`11/17 22:10`) in `ch` (from script: the CSP takes no inline style) as a `min-width`, and the time sits right in it, so
    the times line up. Words after a stamp widen that one pill alone (`11/17 22:10 (checkpoint)`; the user, 2026-11-17:
    "other chips keeps their original defined length, just let the outliner to be long"), and a note after a live row's
    time (`paused 22:03 (owner, …`) goes to the tip, the row keeping its two pills. A
    second pill is as wide as its length. A task handed to a fresh agent (lp377 to lp377b) counts from the first "in
    progress" of its stretch, not from the newest agent's start (the user, 2026-11-15: "task 377 it started for a very
    long time, when we saw it is only took 9m"; `taskRun`); the tip adds "its agent … since 21:09 (took over)". A row
    silent for 6 h starts a new stretch at its next "in progress" (`state_run`, `STRETCH_GAP`), so a redo after a "done"
    the transcripts never saw does not count from the day before. The words after them would widen a pill, so they go before the
    second pill, outside it: `to review` an eye, `waits for the window` a window, `small fix owed` a hammer (the words
    for screen readers and in the tip), any other word as muted text. A done row still to review has its edge bar breathe
    slowly (`.wrow.fin.review`: 5 s a breath on a sine-like ease, its phase kept across redraws by `syncBreath`; still with reduced motion) until the lead reviews it (the user, 2026-11-21). A parked row's word ("parked 20:44") leaves the
    first pill: its amber hourglass says it, the tip keeps it. A status with no time (queued, held, not filed) keeps its one pill, up to
    two lines of 20 characters, breaking only between its parts. `rowStatus` gives the two lines (`two`) beside its
    one-line `html`, which the Agent tab and the notes reader keep using. With the setting off: one line, one pill.
  - Desktop notifications, which requests permission when switched on and fires on a new red alert or a new `asks`
    while the tab is hidden
  - Reset layout and dismissed alerts
- It also shows the version and server line ("ccprobe 1.0 · :8787 · live 1 s ago").
- Settings are stored in `localStorage['ccprobe.settings']` = `{v:1,…}`, wrapped in try/catch.

### 9.9 Connection states
- The connection pill shows one of:
  - `● Live · 1s` (green);
  - `● Stale · 12s` (amber, after 5 s without a message or ping);
  - `● Server unreachable · retrying` (red), where the graph dims to 50 % and keeps the last data.
- The other states are:
  - Loading: a skeleton hex and "Connecting…".
  - No sessions: "No Claude Code sessions running", with a hint.
  - When EventSource fails 3 times, it falls back to polling `/api/state` every 2 s.

## 10. Model JSON (served by `/api/state` and the SSE `data:`)
```json
{ "v": 1, "now": 1792713000.1, "server": {"version": "1.0.0", "started": 0, "tick_ms": 12, "window_s": 21600,
   "parser": {"unknown_types": {"x": 3}, "decode_errors": 0, "skipped_big": 41}},
  "sessions": [{
    "id": "5e3f…", "pid": 83149, "alive": true, "name": "myproject-4a", "project": "myproject", "cwd": "…",
    "title": "Handoff 20261006", "version": "2.1.301", "status": "busy", "status_since": 0,
    "tmux": {"session": "myproject", "pane": "0.0", "title": "✳ …"} ,
    "lead": { "state": {"key": "running", "label": "Bash 12s", "since": 0}, "ctx": 179143, "ctx_max": 1000000,
              "model": "claude-opus-5-5", "said": "…", "recent": [], "last_ts": 0 },
    "agents": [{ "id": "a1c2d…", "name": "worker", "label": "worker", "desc": "Worker: HP queue", "role": "worker",
                 "task": 152, "anchor": null, "parent": "lead", "depth": 1, "model": "claude-opus-5-5",
                 "state": {"key": "running", "label": "Bash 2m", "detail": "cd ~sf/…", "since": 0},
                 "ctx": 810168, "ctx_max": 1000000, "said": "…", "recent": [], "last_ts": 0, "finished": false }],
    "edges": [{"from": "lead", "to": "a1c2d…", "kind": "spawn|msg", "hot": true}],
    "messages": [{"id": "…", "t": 0, "from": "a2e4…", "to": "a1c2d…", "kind": "send", "summary": "…"}],
    "events": {"a1c2d…": [[1792712000.2, "Bash"]]},
    "compactions": {"a1c2d…": [1792700000]},
    "wts": { "root": "…", "error": null, "hp_line": "⏩ running 152", "state_file": "running 152",
             "modes": {"MP": "desk", "LP": "desk"}, "caffeinate": true,
             "window": {"held": true, "who": "worker capture", "since": 0, "holder": "a1c2d…", "waiters": ["a3b6…"]},
             "groups": {"HP": [{"n": 152, "title": "…", "runs_on": "Worker (Opus 5.5)", "status": "⏩ in progress 17:04",
                               "kind": "active", "acc": "—", "agent": "a1c2d…"}], "MP": [], "LP": []} } }],
  "alerts": [{"key": "ctx:a4d8…", "sev": "red", "title": "LP 77: context 89% full", "detail": "…", "since": 0,
              "session": "5e3f…", "agent": "a4d8…"}] }
```
Times are epoch seconds. The page does all formatting.

## 11. Performance budget
- The collector tick runs in under 50 ms in steady state, which needs about 6 tailed agents plus 4 sessions (stat calls
  plus the new bytes). The first tick reads up to 16 MB + 4 MB × agents in view, in under 2 s. It runs in the background,
  and the page shows "Connecting…" until it finishes.
- Memory: rings are capped (events 2000 per transcript, messages 200 per session).
- Page: at most one rAF loop, and it stops when hidden. The DOM is updated in place.

## 12. Testing
- **Unit tests** (`python3 -m unittest`):
  - tailer: partial lines, truncation/inode change, huge-line skip;
  - reducer state rules on synthetic jsonl;
  - name resolution;
  - redaction;
  - alerts on synthetic models;
  - the WTS wrapper against a temp copy of a queue dir.
- **Smoke test:** run the server against the real `~/.claude`, `GET /api/state`, and check that the myproject session
  and its worker appear and that the WTS rows equal `queue.py wts` row for row (the numbers and the status text).
- **Visual check:** headless Chrome screenshots in dark and light at 1600×1000 and 900×1000.

## 13. Later (P1/P2, not in v1)
- macOS/phone push (opt-in, with no content);
- a "lead needs you" check from `tmux capture-pane`;
- per-task history and an "awaiting acceptance" list;
- a full message text view;
- an opt-in hooks receiver (`POST /hook`, with `--print-hooks` to print the snippet);
- a multi-project overview;
- a replay scrubber;
- a file heatmap;
- token burn sparklines;
- opt-in actions (copy to the clipboard first);
- a phone "glance list" under 760 px.

## 14. Risks
| Risk | Mitigation |
|---|---|
| The transcript format changes between Claude Code versions | `.get()` everywhere, unknown types counted and shown in the footer, and state falls back to `unknown` |
| Backfill misses an old spawn, so the parent is unknown | Fall back to the lead when `spawnDepth == 1`. The edge still exists |
| `queue.py` changes its API | The wrapper catches the error, falls back to the raw `wts` text, and sets `wts.error` |
| Very large ticks right after a 1 GB file catches up | A 32 MB per-tick cap per file |
| Exposure of transcript content | Loopback only, a token, a Host check, CSP, redaction, no file endpoint |

## 15. Revision 2: what the audit changed (implemented)

| Audit item | Resolution in the code |
|---|---|
| B1: a hand-back's result and mid-turn text | `agents.py`: only conversational entries move `last_kind`. A result for a call never seen pending is ignored. Text is an end only with `end_turn`. One time ladder, built from entry timestamps plus `api-request` lines, replaces file growth: thinking under 3 min, then "thinking · quiet Nm", then stuck? from 10 min. |
| B2: `origin` entries | `_user` treats any `user` entry with `origin.kind` as a receipt, the same as `queued_command`. `bg_pending` is cleared from `<tool-use-id>` in either form. |
| B3: the lead's state | `lead_state` comes from the transcript. `turn_duration`, `end_turn` or a hand-back means `waiting_user`; a pending tool means running ("…or waiting for your approval?" after 60 s); otherwise the ladder. The registry is used only for dead and the no-entries fallback (`shell` there counts as idle). |
| M1: lock holder and waiters | The holder is the transcript whose Bash last wrote a literal `echo "…" > …/who` prefix that the current `who` starts with. Fallbacks: `lead…`, then a `meta.name` match on the first word, then `MP/LP/HP/task N` → the bound agent. A holder in its lock loop shows as "holds the window · Nm" and is never a waiter. Each window slot gets its own holder this way; with two slots the state says "holds win1" (0-based, as the worker skill names them) or "holds both windows"; a slot with a `<lock>.reserved` file is kept for the user's shows, and the stale-lock alert is per slot. |
| M2: false alerts | Each rule is rewritten as the audit says (`alerts.py`). `orphan-row` checks related live agents and the lead. `stale-row` fires only on failed writes. `usage-limit` is a state, which also suppresses `stuck`. `waiting-free` counts only polling waiters in a running group. `caffeinate` fires only when work is running. `hp-state` drops the deliberate-stop clause and gets grace periods. `stale-lock` is not raised while the app runs. |
| M3: `__pycache__` | `sys.dont_write_bytecode` during the import, `BaseException` caught, and the previous module kept on a failed reload. |
| M4: CSP vs inline styles | No `style=` in markup. Colours come from `c-<colour>` classes setting `--c`, and sizes from SVG attributes or CSSOM. |
| M5: exact ids | Parent = `meta.parentAgentId`, else the lead. A send's target is the result's `resumedAgentId`, else a name or raw id. A hand-back's recipient is the transcript holding the matching `origin.handback` receipt, else the parent. |
| M6: torn reads | `stat` before and after; a changed or empty file, or more than 20 % fewer rows, keeps the last good WTS. |
| M7: scope | Built anyway: the collision-placed cards, wheel and drag zoom with Fit, timeline binning and arcs, the finished chip, compact nodes. **Not built:** the stacked layout under 760 px, arrow-key navigation, the `×N` burst label. |
| Minor | Time-based backfill (2 h, capped at 64 MB for main and 32 MB for agents). The change hash ignores clocks. One cookie per port (`ccprobe_<port>`, 30 d). Token created with `O_EXCL`. The `--host` value is allowed in the Host check. More redaction patterns, applied to said, summaries, desc, `who` and WTS text. A Bash past its timeout + 2 min is stuck?. Known-ignored entry types. WTS deduplicated by root. |

Testing as built: 21 unit tests (`python3 -m unittest discover -s tests`). `python3 tests/smoke_live.py` checks the live
sessions, and that the WTS rows match `queue.py wts`. Headless Chrome screenshots in dark and light use `#poll`, because
headless virtual time never settles with an open EventSource.


## 16. Layout, revision 3 (2026-10-23)

Measured on live data before the change, the "spawned by" lines from the lead caused every crossing (10 of 10 with the
finished agents expanded), and adding or removing one agent re-centred its whole row. The rework follows the standard
methods, kept small:

- **Fewer lines (clutter):** the lead's spawn lines are drawn only for a new agent's first 2 minutes or for the
  selected agent. Messages fade after the first minute and go after 10. Selection dims every other line
  (focus + context).
- **Layered drawing (Sugiyama-style):** the lead, then a grid of rows at fixed heights, then finished, then the
  shelf. Order within a row is chosen to cut crossings. The grid has 5, 7 or 9 columns per session: the count that
  lets Fit draw the graph biggest in the graph area (Fit never zooms past 1:1; within 4%, the more columns), so a wide window
  takes many agents side by side instead of stacking rows that shrink everything.
- **Incremental, mental-map preserving (DynaDAG; yFiles incremental hints; ELK semi-interactive):** each agent keeps its
  slot (remembered per session, by line of succession: the HP worker, or the agent name). A newcomer takes the free
  slot with the least cost: distance to its neighbours, plus 5 per row away, plus 2 per crossing it adds. A freed
  slot stays reserved for 2 minutes (5 for a slot with an heir: the HP worker's, a reused name's). Only after 2 quiet
  minutes (no agent came or went), or on Tidy: gaps close (stepping around reserved slots), a helper away from the
  agent it serves goes back under it if a slot there is free, and swaps that remove 2+
  crossings happen (at most every 5 minutes). At those moments too, when the column count no longer suits (the
  window resized, agents came or went) or the agents spread over more rows than they fill, they flow in reading order
  into full rows centred under the lead, and the helpers go back under them. A flow that saves no row is undone.
- **Upkeep once (2026-11-15):** the quiet-time upkeep runs once for each arrangement: the agents on screen, whom each
  helper serves, the column count and the reserved slots. Until one of those changes, or Tidy is pressed, nothing
  moves. It used to run on every tick, and its steps did not always undo each other. In one session, fourteen agents
  (four of them with a helper's seat in the row below) flowed into two full rows. The agents on the seats made way into
  a third row, and the third row asked for the flow again. So two agents swapped places on every tick for as long as
  the session stayed quiet (the user: "a couple of the agent keep on shuffling around with animation without stop").
- **Balance (2026-10-25):** a row used to keep to one side: a newcomer whose only line was to the lead went to the
  row's end (the worker far left, others far right), since the lead was not counted as a neighbour, and closing gaps
  never changed sides. Now the lead counts as the middle of the top row, a slot's cost adds .3 per column the row's
  middle moves off the lead (a tie sends the worker left, others right), and closing up (quiet time or Tidy) slides
  each row back under the lead: an odd row centred, an even row split about the lead when those places are free (−1 1,
  −2 −1 1 2). A helper under an agent that slid moves with it when its row has room. First sight uses the same shape,
  and Tidy lights up for an off-centre row.
- **Pairs (2026-11-13):** the place right under an agent that a helper serves is that helper's seat, so an advisor and
  its task's worker read top to bottom (the user: "put adv320 under hp320, they have direct relationship"). Before, a
  helper only wanted that place: a crossing cost more than a column off, so it often sat diagonally (which counted as
  under), and a worker overflowing into the next row could take the place first. Now a newcomer helper takes its seat
  when free; nobody else takes a seat, including agents placed before their helper; closing up holds the seats (the
  agent nearest the middle steps off one); Tidy moves an agent still on a seat; and a helper a column off is astray
  unless another helper of the same agent has the seat.
- **HP workers (2026-10-25):** the state file may name more than one running HP task (`running 128 171`); each gets
  its worker: the newest agent named for it (`hp128`, or with a round, `hp128r3`, `hp141b`) or, unnamed, described as
  it, an unfinished one first. Before, only the first number counted and only a bare `hp<N>` name, so a redo agent
  `hp128r3` was a plain helper while the finished first round kept the row and was taken for the window's holder.
- **Routing:** lines go from under the upper agent's labels to the top of the lower one (S-curves), dip into the
  channel for agents in the same row, and run down column gaps past rows in between. Parallel runs get lanes.

Verified with scripted checks (scratchpad `layout_test.py`, `stress_test.py`, `cross_test.py`):
- **Stability:** no existing agent moves for a new agent, a hidden agent, a blocked agent, a new helper or an HP
  handover (the new worker takes the old slot), and places survive a reload.
- **Busy synthetic scene (18 agents):** crossings went 32 → 2, and lines through an agent 8 → 0.

## 17. Token statistics (2026-10-23)

- **Source.** Each `assistant` entry's `message.usage`: input, cache creation, cache read and output tokens (thinking is
  in output). One reply is written as one entry per content block, all with the same message id and identical usage,
  so the last entry per id wins (a recent-id map undoes the earlier one). Usage quoted inside a `user` entry (an Agent
  tool's result) is not counted: a subagent counts once, in its own file. Checked on live transcripts: 376 of 469
  replies were split, none with differing usage.
- **Reading** (`ccprobe/tokens.py`). A `Ledger` per transcript reads forward from byte 0, once, then only appended
  bytes. Only lines holding `"usage":{` and `"type":"assistant"` are decoded; a reply line over 8 MB has its usage object
  cut out of the raw bytes. 5.3 GB (one session, 116 files) count in about 3 s. A ledger keeps totals, per-day totals and
  reply counts, compactions, and per-minute buckets for the last 6 h 10 m. A replaced or truncated file is counted again.
- **Books.** One background thread (`Books.run`, every 3 s) reads the files the collector asked for (`want`: each
  session's lead transcript and every subagent file, in view or not) first, then every transcript under
  `~/.claude/projects` written today, for the all-sessions total. Ledgers no one asked for in 10 minutes and not written
  today are dropped. `--once` counts synchronously. Nothing is written anywhere.
- **Model.** `session.tokens` = `{v: [in, cw, cr, out], today, n, cx, ready, agents: [{id, label, role, task, shown,
  finished, v, n, cx, model}], tasks: {n: {v, agents}}, series: {t0, roles, rows: [[minute, role, fresh, read, out]]}}`;
  `lead.tokens` and each agent's `tokens` = its own `{v, n, cx, model}`; top level `tokens_today` = `{day, v, n,
  ready}`. An agent's task is its name (`hp129`, `mp112`, `adv129` when 129 is a row) or description (`Task 74: …`),
  else its parent agent's.
- **UI** (advice: a UI advisor's spec, kept here in short). Output is the headline: cache reads are context × replies
  and would flatten everything. Three tiles pick one metric for the whole tab, each on its own linear scale (no log
  scale). Kinds get no hue; hue stays role (lead cyan, HP rose, MP amber, LP green, helpers violet). `tfmt` never
  exceeds 5 characters; exact values in tooltips with thin-space grouping. Agent list: top 12 then "show all"; finished
  agents stay (✓, muted, faded bar). Task list: top 8. Lists keep their order while the pointer is on them. The chart
  bins by 1 minute up to 2 h, 3 minutes at 6 h; the minute still going is drawn faded. The tab shows when the session
  has a counted reply; the chip sits last among the top chips, next to the bell, and opens a per-session popover.

## 18. A still view, smooth flow (2026-10-23)

- **View hysteresis.** `fit(core, cards)` fits the graph's own boxes (agents and their labels, the
  shelf); speech and tool cards are checked against it. The current view is kept while it still *serves*: every box
  is at least 8 px inside what the screen shows, the empty margins left/right (and top/bottom) differ by no more than
  40% of the view, and the zoom a fresh fit would pick is within 6%. Otherwise the view goes to the graph's own
  centred fit, or to the fit around the cards too when they would stick out of that one. A card going away never
  shifts the view back by itself. `placeCards` tries the candidate spots inside the current view first.
- **Line flow.** The CSS loop (28 px per 1.2 s) jumped 4 px each loop on the violet lines (dash period 12) and stopped
  dead 60 s after a message. Now `flowStep` (30 steps a second, only while a line flows or an arc turns) moves `stroke-dashoffset` itself: 23 px/s
  for a busy task line and for a message line in its first minute, easing linearly to 0 at 5 minutes; the speed eases
  toward its target with a 0.7 s time constant, and the offset wraps at 5040 (a multiple of every dash period). Line
  opacity changes (hot → faint, dimming) fade over 0.8 s. Full motion only.

- **Selection.** The selected (or keyboard-focused) hex fills with a tint of its own border colour (18% dark theme, 10%
  light) and its border thickens to 3; the outer selection ring is gone, so the busy arc (r + 10) never meets it.
  Dashed still means blocked, glow active, faded finished.
- **Blocked, and why.** The dashed hex says an agent is blocked; its corner badge (in the hex's colour) and every
  status pill say why: an amber window for waiting for the window (it goes on by itself), an amber
  hourglass for on hold (a "waiting …"/"hold" row that is not about the window; the agent's label is the row's own
  words), a slate ⏸ for paused by hand (until someone resumes it). Paused groups (HP PAUSED, MP/LP paused) are slate
  too, in the WTS headers and the top chips.

## 19. The agent panel's detail (2026-10-24)

A Claude Code expert ranked what helps most when supervising an agent (checked against 40 real agents); a UI advisor laid
it out. What it is doing, what it was asked, what it reported, what it changed, and whether it is in trouble:

- **Served on demand.** `GET /api/agent?s=<session>&a=<agent|lead>` returns one agent's detail, read from its
  `Transcript` under `Collector.tr_lock` (the tick holds it while the reducers change). The page asks only for the agent
  on screen, at most every 2 s, so `/api/state` does not grow by kilobytes per agent.
- **Now:** a Bash call's `input.description` (95% have one) is the headline; the command follows, without a leading
  `cd <dir>;`, with `/private/tmp/claude-N/<project>/<session>/` shortened to `…/` and home as `~`. `tool_arg` reads a
  Bash call as its description everywhere (state detail, ticker, recent tools).
- **Brief:** the file's first `user` entry, read once from its head (64 KB, more only if that line is longer), so it
  works when the 2 MB back-fill missed the start. Clipped to 4 KB, redacted. The "You are …" first paragraph is
  skipped in the preview and shown dim when expanded.
- **Report:** the latest `SubagentHandback` `input.message` (2.4 KB kept), and how many hand-backs are in view.
- **Files changed:** Edit/Write results (`toolUseResult.filePath`, `structuredPatch`) and Bash diffs
  (`toolUseResult.bashEditDiff`). A diff marked `shared` carries other agents' edits in the same tree: a file counts as
  this agent's only when its command names the file; the rest are listed apart as "seen in shared tree", and
  `moreFiles` only adds to that count.
- **Trouble:** failed tool results (`is_error`), permission denials (`permissionDecision.decision == "reject"`, not
  counted as failures), and the most repeated identical command (3× or more). Counts, never alarms: many "exit 1" are
  an empty grep. The last error's line skips a bare "Exit code N" and a Python traceback's header.
- **Background jobs:** `run_in_background` calls until their task notification (matched by tool-use id or task id).
- **Layout** (UI advisor): a live agent shows Now, task (with its agents) + Progress + Brief, context, Report, files,
  recent tools, messages; a finished one leads with its Report and Progress, then files, trouble, task + Brief, a
  folded "Last tools", messages (§27); the lead keeps
  its session, pane and permissions lines. Folds keep their state per agent (`S.open`), and the last choice per part
  is the default (`ccprobe.folds`). Rebuilds keep the header at the top of the view in place, and keep focus.

## 20. Clearing alerts (2026-10-24)

Laid out with a UI advisor.
- **Signature.** Each alert carries `sig`: its title without running times (`alerts.RE_DUR`), so "stuck? silent 12m"
  stays hidden as it ticks to 13m. Hidden alerts are stored as `ccprobe.dismissed[key|sig]` (1e12 dismissed, 2e12
  cleared, or a snooze's end).
- **Clear N** (the Alerts tab's header, with counts by severity): this session only, amber and info only; red alerts
  need a decision each, so Clear is disabled when only red ones are left. One click, no confirm: **Undo** takes the
  button's place, with no timer, until you leave the tab or session (the tab stays shown meanwhile).
- **Until it changes.** `pruneDismissed` drops an entry once its alert has been absent for 120 s (and expired
  snoozes), so a new occurrence (stuck again, a second question on the same row) shows again; per-card Dismiss
  follows the same rule.
- "N hidden here · Show" un-hides this session's alerts (the ⚙ reset still resets everything); "N in other sessions →"
  does what the bell does.

## 21. Task notes (2026-10-25)

The worker skill keeps one notes file per task (`<root>/.autopilot/worker/<N>.md`, the handoff an agent knowing nothing
of the task can resume from) and the lead's briefs beside it (`<N>-brief.md`, `<N>-redo2-brief.md` …). For a finished
task they say what was done far better than the transcript, so ccprobe shows them.

- **Where:** a digest in the Agent tab (the side panel is narrow: right for an outline, wrong for tables and long
  reading) and the whole document in a reader that takes the graph's place (the widest area; the panel stays beside it
  for context; Esc gives the graph back). The WTS tab marked rows with notes, so a task whose agent is gone is reachable (since 2026-12-04 a click on any row
  opens its task view, the notes a tab of it, and the mark is gone).
- **Digest:** the notes cut at their `##` headings (their headings vary: "The fix", "What changed", "Changes",
  "Results", "State", "Final state of …"). Sections that say what came out open by default: those headings, from the
  last "Final …" on; the rest one line each with their first line as a preview. Notes in parts (a later `#`, "# Redo 2")
  show the last part, earlier parts folded to a line. Folds follow the panel's rule (per agent; your last choice is the
  default). The whole digest is open for a finished agent, folded for a running one, under the report.
- **From the graph (2026-10-25):** a click only selects (the panel follows: selection is how the graph is read, and a
  pop-up on every click would cover it); a double-click, or Enter on the selected agent, opens the reader. A small
  page mark at the hex's lower left, ringed and tinted in the agent's colour, says there are notes; hovering lights
  and grows it (with its own tip), and clicking it opens them (the only way on a touch screen). Two HP workers at once
  each keep their place (a lineage per task, `worker:<N>`); a new task's worker takes the place of the one that went.
- **Reader:** task, group, status and title; a tab per document (notes, then briefs); contents on the left (hidden when
  narrow; full screen below 1100 px); Markdown rendered by a small escaped-first renderer (headings, nested lists,
  tables, quotes, code; **bold**, `code`); the pictures the notes name in a strip and as links where they are named,
  full size in a lightbox (← →, Esc).
- **Server:** `/api/notes?s=&n=` returns the documents (redacted, up to 400 KB each) and the pictures: paths the notes
  name (`…/181/sheet.png`, or a bare name looked for in the worker folder, its `<N>/` folder and every folder the notes
  mention) that resolve inside the project, up to 40. `/api/notes-pic?s=&n=&i=` serves one by index: no URL names a
  file. The model carries only the notes' time (each WTS row's `notes`, each agent's `notes: {n, t}`), so the page
  fetches a document again only when it changes.

## 22. Other machines over SSH (2026-11-05)
- `--remote HOST` (repeatable; else `~/.config/ccprobe/remotes`, one SSH destination or `name=destination` per line)
  adds another machine's sessions to the page. The first was a Linux box with its own Claude Code sessions. Two
  remotes that come to the same name are refused at startup, since the name keys a machine's cards, alerts and status
  line.
- **The far side** (`remote.py`): `ssh -T -o BatchMode=yes HOST python3 -u -c <boot> <options>`. The boot code is a
  base64 string, so there is no shell quoting to get wrong. It reads this package's source from stdin's first line,
  imports it through a meta-path finder, and runs `serve_stdio`. That runs the ordinary `Collector` on the far machine's
  own `~/.claude` and writes JSON lines to stdout: `model` when the digest changes, `ping` every 5 s otherwise. It reads
  questions from stdin (`agent`, `feed`, `notes`, `pic`) and answers each with a `reply` carrying its id. On stdin EOF
  it exits. It installs nothing, writes nothing (no bytecode, no token) and listens on no port. A test runs it from the
  pipe with an empty home and checks that no file appears.
- **This side:** a `Remote` per host keeps the SSH child, the latest model and the questions in flight. A link silent
  for 30 s is killed. A lost one is retried after 3 s, doubling up to 60 s, and its sessions stay on screen for 30 s, so
  a blip does not empty the rail. The `Hub` gives the server the collector's interface. Its snapshot is the local model
  plus each remote's sessions (tagged `host` and `ssh`, the destination; ids prefixed `host:`, since a session with no
  sessionId is known by its pid and two machines can share one), alerts (keys and `session` prefixed with the host,
  `project` given `@host`) and today's tokens (summed, only from a machine on the same day), with `server.remotes`
  holding each link's state. Panel questions go to the machine that owns the session, with its own id, and panel
  questions for a dead link get no answer (404).
- **The page:** a chip after the session's name on its rail card, a globe icon and the host (its tooltip says it runs
  on another machine), `project @host` in the timeline title, the tokens popover and
  alerts, the host before the tmux pane in the lead's panel, `ssh -t HOST tmux attach …` in the hint for an unseen
  session, and a line under the session list for a link that is not live (amber connecting, red down; the tooltip holds
  the error). A live link shows no line. Rail keys are `host:cwd` for remote sessions, so the same directory on two machines stays two cards.
- Timestamps are used as they come: the machines keep their clocks in step (NTP). On 2026-11-05 the Linux box was
  0.3 s ahead.

## 23. Build lock, waiting line, each table's limit (2026-11-05)
- **Build lock:** a `build_lock` in the worker's `config.json` names a lock a build beside the app holds instead of the
  window. The header has a chip for it (amber with its holder and age while held, green "Build free"), and the WTS tab
  a pill after the window slots. No `build_lock`, no chip.
- **The waiting line:** a script that waits for a window slot inside one Bash call looks busy in the transcript. A
  project's window script may leave a ticket while it waits: a file in `.autopilot/winq` (or config `window_queue`)
  named `<unix time>.<pid>`, holding the who text it will write into the lock. Tickets whose process is gone are
  ignored. Each ticket is matched to its agent as a lock holder is; that agent, holding no slot and otherwise busy (or
  idle with a background job, whose job it is), shows "waiting for the window" from the ticket's time, and is named
  among the waiters.
- **Each table's limit:** the most tasks the lead runs at once in that table. Since 2026-11-07 the worker skill keeps
  them per Claude session: `.autopilot/worker/sessions/<session id>.json` (`limits`: `{"HP": 2, "MP": null}`, null
  meaning no limit; `hp`: that session's own `running 12 15`). `hp_parallel`, `mp_parallel` and `lp_parallel` in
  `config.json` are only the defaults for a session that set none (HP 1 when absent). Each lead's page reads its own
  file (by the registry's `sessionId`; a regular file inside the project, at most 64 KB, read never written, though
  queue.py itself prunes old ones); HP's in hand count is the session's own running list when it has one, else every
  active HP row. With an older queue.py (no per-session limits) config.json is the limit, as before. The header's HP, MP and LP chips and the WTS tab's table headings carry a small badge:
  in hand over the limit (`3/5`; the tooltip says when it is full), or `max 0` when the table starts nothing new (the
  user's way to hold a table: the tasks in hand finish). With `max 0` the table's queued rows are held (⏸ "held · max
  0", not next in line) and the HP queue card says how many are held; with the limit reached it says "next N when one
  finishes". No limit, no badge.
- Both paths from `config.json` are read only inside the project.
- **The registry's status time:** a registry entry with no `statusUpdatedAt` takes its `updatedAt`, else the file's
  own time, so no state reads "since 1970".


## 24. Plan limits (2026-11-08)

- **Source.** Claude Code passes `rate_limits` (`five_hour`, `seven_day`, sometimes a model's own `seven_day_<model>`,
  each `{used_percentage, resets_at}` in Unix seconds) only to the status line command on its stdin; no file under
  `~/.claude` keeps it, and the plan-usage endpoint needs the login token, which ccprobe never touches. So the status
  line saves the object to `~/.cache/ccprobe/rate-limits.json` (`$XDG_CACHE_HOME` honoured) and `ccprobe/plan.py` reads
  it: a regular file of at most 64 KB, parsed again only when its time or size changes, never served as it is. The
  file's time is the reading's time (`seen`).
- **Stale sessions.** Every session draws its status line (here once a second), and an idle one keeps the figure from
  its last reply: 23% from two days back beside a busy session's 70% made the file flip each second. The writer keeps
  per window the later `resets_at` and, for the same one, the newer reading, drops windows whose reset has passed, and
  writes only on a change or once a minute. Each reading is stamped `seen_at`, its session's transcript time (the
  figure comes from the last reply's headers). Until 2026-11-15 the same reset kept the higher figure (use only grows
  inside a window), but a weekly limit reset by hand keeps its reset time, so the stale 100% stayed (the user,
  2026-11-15: "i have reset my weekly limit (include fable), but the UI doesn't reflect that"). The status line's own
  week figure is the newer of that and the usage rows' `weekly_all`.
- **Model.** `plan`: `{seen, windows: [{key, label, span, used, resets_at}]}` (5-hour first, then the week, then any
  model's own week); used capped to 0–100; milliseconds and ISO times read as times. A remote's own reading is not
  merged: the local one stands.
- **Header.** The tokens chip and the plan chip moved out of `#chips` into `#acct`, after a divider: account-wide, never
  squeezed when the session's chips run out of room. The plan chip: gauge icon, `week`, an SVG bar (the CSP allows no
  inline style) filled to the used share with a tick at the even pace `(now − (resets_at − span)) / span`, and `N% used`.
  Colour: red from 90%, amber from 75% or when the linear pace since the window's start reaches 100% before the reset
  (forecast only after 4% of the window has gone by), else green; slate once the window reset after the reading.
  Other windows at 80%+ get a badge. Dimmed after 15 minutes with no new reading.
- **Room in the header.** The account chips never shrink; they shorten by width instead: at 1700 px and under "out"
  and "used" go (`983k today`, `week ▬ 71%`), at 1440 px and under the bar goes too. Of the session's chips only the
  window chip (flex-shrink 8: its holder text first) and the calm ones, "Build free" and "awake" (`.soft`), shrink, down
  to their icons (34 px, 70 px for two slots); a group chip (HP, MP, LP) keeps its whole text and limit badge.
- **Popover.** Clicking either account chip opens one popover: "Plan limits" (each window's bar, figure, reset and
  pace) above "Tokens today".

## 25. A keep-awake per session (2026-11-08)
- **The race:** the worker skill's leads each ran "start `caffeinate -dims` if none is running" and stopped "it" when
  their work ended. The check was global, the stop was not: a lead that found another project's caffeinate relied on
  it, and lost it when that lead stopped its own; leads ran `pkill -x caffeinate` (everyone's, and Claude Code's own
  `caffeinate -i -t 300`); a session that died left its caffeinate running.
- **The fix, in the skill (`scripts/awake.py`, `queue.py awake on|off|status`):** each Claude session holds its own
  `caffeinate -dims -w <its Claude pid>`, started detached, stopped only by that session's `awake off` or by macOS when
  the session exits. macOS counts power assertions itself, so a shared counter (and its drift after a crash) is not
  needed; a file lock keeps two `on` calls from starting two. The status line says `☕ on`, `☕ off`, or
  `☕ off · on in N other sessions`.
- **ccprobe:** `queue.py`'s `awake_holds()` gives {Claude pid: holds}; the model sets each session's
  `wts.caffeinate` to whether that session's pid holds one, and `wts.awake_others`. The header chip: `awake` (green,
  this session's), `awake (other)` (slate: only other sessions', which last while their work does), `may sleep`
  (amber), none on a machine without caffeinate. The alert counts only the session's own hold. A plain
  `caffeinate -dims` a session started the old way belongs to the claude process above it.

## 26. A model's own weekly limit (2026-11-13)
- **The ask:** "for the weekly usage bar, can we also add another one for the fable weekly? also include it in the
  current status bar".
- **Where the figure is.** Not in the status line's `rate_limits` (Claude Code 2.1.323 documents `five_hour`,
  `seven_day` and a gateway's `spend_limit`, read from response headers; §24's "sometimes `seven_day_<model>`" never
  came), and not in a mod's `$.session.usage()` (the same windows). It is in the claude.ai usage endpoint's `limits[]`
  rows, the ones `/usage` draws: `{kind: weekly_all | weekly_scoped | …, percent, resets_at (ISO), scope: {model:
  {display_name: "Fable"}}, severity, is_active}`. Claude Code answers them to an SDK host's `get_usage` control request
  (`skip_behaviors: true` skips its transcript scan). Asking the endpoint ourselves would need the login token, which
  ccprobe never touches.
- **The fetch, in the worker skill (`scripts/plan_usage.py`).** A headless `claude -p --safe-mode
  --no-session-persistence`, stream-json in and out: it sends the request, reads the answer and closes stdin (about
  1 s). No prompt, so no model call; safe mode loads no hooks, plugins, MCP servers or CLAUDE.md; no transcript, and no
  entry in `~/.claude/sessions`, so no session list shows it. The status line starts it detached (its own process
  session: Claude Code cancels a status line mid-run), behind a non-blocking lock, every 10 minutes, or every minute
  while the all-models figure moves (against the figure at the last fetch). A failure keeps the last rows and writes
  `plan-usage.err`, whose time counts as an attempt.
- **ccprobe stays read-only:** `plan.py` reads `~/.cache/ccprobe/plan-usage.json` beside `rate-limits.json`.
  `weekly_scoped` becomes `seven_day_<name>` (`week · Fable`), `weekly_all` the week, `session` the 5-hour window;
  reset times are rounded to the minute (the endpoint sends 14:59:59.86). One reading per window: for the same reset
  (within an hour) the newer figure (`at`: the status line's `seen_at`, the rows' `fetched_at`; a status line reading
  without `seen_at` counts as of its file's time), seen as of the newer reading; else the later reset (2026-11-15; it
  was the higher figure). Each window carries `seen`, `at` and `src` (`status line` or `usage`).
- **Header.** The plan chip has one part per bar, `week ▬ 24% used │ fable ▬ 40%` (lower case, like `week`), with a hairline between. The gauge
  icon takes the fullest part's colour, and a part whose own reading is 15 minutes old dims alone. The tooltip gives
  each bar's lines and where a model's figure came from; the popover lists it like any window. The 5-hour badge (at
  80%) stays.
- **Status line.** `… · week 24% · fable 40%`, with the age once the rows are over half an hour old (`fable 40% 2h
  ago`). Its week figure is now the newest saved reading (rate-limits.json), not the session's own, which an idle
  session keeps from its last reply. The writer also clears `.tmp` files older than 10 minutes (left when a status
  line was cancelled between writing and renaming).

## 27. A task's progress, its agents, whole messages, every step (2026-11-19)

- **The ask:** "when I click the agent tab, if want want to know what the status of the agent, e,g, it is doing what,
  and what is the curreent progress or steps, do we have that information (or some more information can reveal the
  detail of the task) to show so I can monitor the status in detail of a task", then "do 1-5". What a long task's
  agents leave on disk says far more than the last six tools: its own status file, every agent it has had, the plan an
  agent sends the lead. Their reasoning is not there to show: the thinking in a transcript is saved empty, and many
  agents write no text between tool calls.
- **A task's own documents** (`wts.task_docs`). A long task (a stage rebuild, a design task that runs for days through
  a line of fresh agents) keeps its own folder's `status.md` (newest part on top, or a log, newest last) and
  `journal.md`, not the worker's `<N>.md`, and the lead may brief it in `.autopilot/worker/<name>-brief.md`. Every
  agent's brief names them: the paths it names that end in `status.md` / `progress.md` (with their folder: a bare
  `status.md` is said in passing), the `journal.md` beside each, and briefs in the worker folder; only regular files
  inside the project (resolved, so no link out). The collector keeps them per task while it runs (`task_docs`, the
  task's own agents' first, so the designer's status file comes before a critic's), each agent's brief looked at again
  every 30 s (a file may be written later), and for an open task with no agent in view (ccprobe started since), its
  newest agent's brief, every 5 minutes. The brief is now read whole (to 64 KB) for this; the panel still shows 4 KB.
  `/api/notes` serves them after the notes (kind `status`, `journal`, `brief`, each with its path in the project), and
  a row's `notes` time is the newest change of either, so the WTS page icon and the reader cover them.
- **Progress** (the Agent tab, under Task): the agent's own status file (the first its brief names: a critic's is its
  own), the part that says where the task stands now: the heading (`#` to `####`) with the newest date
  (`YYYY-MM-DD` and maybe `HH:MM`; a tie goes to the later heading, a part's own "where it stands"), else the last
  heading with "where it stands", "standing", "handover", "state", "status", "update" or "progress", else the first
  section; to the next heading as high. Rendered with the notes' Markdown renderer, clipped at about 17 lines with
  "show all of this part". "Read <file>" opens the reader on that document at that heading (matched on its letters and
  digits), the task's other documents as tabs and as links under it (a journal at its newest entry). The renderer's
  bold now spans a wrapped line (a status file wraps at 120).
- **Task:** shown for a helper too (the task it helps). The whole State (the model carries its first 300 characters;
  `wts.read` keeps the rest apart, `states`, served with `/api/agent` as `task_state`, to 8 KB), clamped to 3 lines.
  **Agents:** every agent the task had (`/api/agent`'s `team`, from the token books, which read every agent file of the
  session: its own agents by name or description, its helpers by a name for the task, and the agents they spawned),
  newest first, the first 6 and "more": name (a button when it is in view), when it ran, for how long, how it ended
  (its state while in view; else stopped by you, handed back, finished, ended), its context at its last reply (the
  ledger's `ctx`: an agent that stopped at its limit says so) and the first line of its last hand-back or message to
  the lead (the ledger's `end`).
- **Messages:** the reducer keeps each message's whole text (8 KB, redacted) beside its summary; the model still
  carries only the summary. A click on a message asks `GET /api/message?s=&m=<its id in the model>` (`<from>><to>@<time
  to the ms>`, checked by pattern; a spawn's text is the brief it started with) and opens it under the line.
- **All steps:** `GET /api/steps?s=&a=[&after=<time>]` reads the agent's transcript itself (`agents.StepLog`: from its
  start, or its last 32 MB; lines that cannot hold a tool call or text, such as request blobs, are skipped before
  decoding), then only what the file gains; the twelve asked for lately are kept, each dropped after 10 minutes unused.
  Each step is a tool call (as the recent tools show it, a failed one marked) or the first line of a thing it said;
  the newest 2000 are kept. The page asks again at most every 4 s while the agent moves (every 30 s otherwise), for
  steps from 15 minutes before its newest on (a parallel call that fails late marks an older step), and shows the newest 100, "older" for the rest, a line for each other day.
- **The page's caches** keep the latest used and drop the oldest: the steps of the last 8 agents shown, the text of
  the last 150 messages opened (one not to be had is asked for again after 30 s: it may be back in view), the last 100
  messages left open. A tab left open for days does not grow.
- **Remote:** both questions go down the SSH pipe like the others (`message`, `steps`).

## 28. The task view (2026-12-04)

The user: "when I click on an item in the WTS table, nothing happens. what if we do a pop up that fill quite some area
of the screen, to describe the detail or put essential info regards the task there ... the purpose is for a better
viewing of the detail of each task since the agent tab's display area is limited". A row had only its agent's select
(a flash on the graph) or, with no agent, its notes or nothing; and a task's own words were nowhere whole: the model
carries the first 600 characters of its Task cell (the median row is about 2,200, some over 8,000, with dozens of
addenda), shown only in the row's tooltip.

- **Where:** the notes reader, which already took the graph's place, became the task view: its first tab, Overview,
  is the task; its documents (notes, status, journal, briefs) are the other tabs. It stays over the graph so the WTS
  tab stays beside it: a click on another row shows that task, ← → (or the header's ‹ ›) step through the WTS order
  (then History while it is open), and the open task's row is outlined. A modal over the whole page would hide the
  table and cost a close for every task looked at. The ⤢ button (remembered) widens it over the sessions list as
  well, in the layout's grid, and puts the timeline away while it is open. Below 1100 px it covers the window, as the
  reader did.
- **Opening it:** a click on a WTS or History row (Enter or Space on a focused one), anywhere but a helper's line
  (selects that helper; the notes icon after the number went: the user, "do we still need the small notebook icon
  after the task's ID? anyway, we can click the row"); a second click on the open one closes it. The row's agent is
  selected too, so the graph and the Agent tab show it after. The Agent tab's task number opens it; a double-click
  on an agent (or Enter on the selected one) opens its task at the Overview (the user: "the default is Note, not
  overview, make it to overview"); the notes mark still opens the Notes tab. An AG row with no number still selects
  its agent. Esc closes it.
- **Overview, left (the task in its own words):** the whole Task cell: who queued it and when, muted; then paragraphs
  at the labels the rows write ("Meaning:", "In plain terms (#1):", "Checked by:", "Visual task:", any one to four
  words and a colon after a sentence's end), the label in bold; each `**Label (…):**` part (an addendum, a lead review)
  in its own block under its label. The whole State. Progress (the status file's current part, as the Agent tab
  picks it) and the notes' outcome (the parts the Agent tab opens first) with their pictures, both whole, no "show
  all" (the user: "remove it, make the content default expanded"; the documents are their own tabs). A path the text
  names that is one of the task's documents opens that tab.
- **Overview, right (how it is going):** the status as the row shows it, its table (mode, limit), model, place in
  line for a queued row, when it was worked on and for how long, the window it holds, waiting for review, why a
  closed one closed ("folded into 418" opens 418). Its agents at work now (its own and the helpers working for it:
  state, what it is doing, model, start, context, output, its last words; a name closes the view and shows it on the
  graph). Every agent it had (`teamRow`, as the Agent tab's Agents). Its tokens.
- **Server:** `GET /api/task?s=&n=` (n checked as 1–4 digits) returns any row, closed ones too: `wts.task` reads the
  queue through `queue.py`'s own reader on demand (no copy kept per tick), its Task cell with Markdown kept to 64 KB,
  its State to 8 KB, its Accepted cell, all redacted; the latest 64 asked for kept 2 s. With it `team`, the same list
  `/api/agent` gives. A remote session's goes down its SSH pipe (`task`).
- **Live:** the page asks again when the row moves on (status, State) or one of its agents comes or goes, else every
  15 s. Each tick the Overview is drawn part by part and only a part that changed is replaced, never while text in it
  is selected, so reading and copying the task's words is not disturbed by the times moving on.

