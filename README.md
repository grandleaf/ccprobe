# ccprobe

A live, read-only dashboard of every Claude Code session on this Mac (in tmux or not), the agents they spawn, and the
background-worker queue (WTS). It can also show the sessions of other machines you reach by SSH. It needs only Python
3.10+, with no installs.

```
python3 ccprobe.py --open        # serve on http://127.0.0.1:8787 and open it (the URL carries the access token)
python3 ccprobe.py --url         # print the URL with its token again
python3 ccprobe.py --once        # one collection as JSON (debugging)
python3 ccprobe.py --remote ubuntu   # also show another machine's sessions, over SSH (repeatable)
python3 ccprobe.py --help        # --port, --window 6h, --ctx-max, --interval, --no-token, --no-remotes
```

**Other machines.** With `--remote HOST` (or one SSH destination per line in `~/.config/ccprobe/remotes`, used when no
`--remote` is given), the page shows that machine's sessions too, each with a globe icon and the machine's name after its own. If a link is
lost, a line under the session list says so. The machine needs Python 3 and an SSH key login (`BatchMode`: no
password prompt). Nothing is installed or written there, and nothing listens there: ccprobe sends its own code down
the SSH connection, runs the same read-only collector there in memory, and reads the results back. The far side
exits when the link closes. A lost link is retried, from 3 s up to once a minute.

What you see:
- **Graph.** Each hexagon says who it is, in its own colour: `HP` over `184e` (task 184, its round e), `adv` over
  `184d` for a helper, `Lead` for the lead; under it, the task's title. A badge at its upper-left corner says why it is
  not at work, each kind of waiting with its own icon and colour: ✈ cyan waiting for a message, the Blender logo
  waiting on Blender, ⚙ magenta on another job (a build, tests), ↻ lime polling, ⏸ yellow paused by hand, four
  amber squares waiting for the window, ⧗ amber on hold, a red clock stuck, ✕ red dead, a teal eye waiting for the lead's review (its task row is done, not yet reviewed: it
  turns ✓ finished once the lead reviews, accepts or closes it), ✓ blue finished, and the
  lead's rose ? waiting for you. A busy agent has none, only its spinning arc. The status line under the hex uses the
  same icon and colour. Each badge sits on a corner of the hexagon: lower left, a green page: the task has notes; lower right, a red lock: it holds the window; upper right, a mauve `f`: it runs on a Fable model; the top, a red `!`: an alert. Hovering a hexagon gives its name and model first (`HP 35 (Fable 5.2)`); hovering one of its badges says only what that badge means. The lead sits on top. Below it is a grid of rows at fixed heights, 5, 7 or 9 places per row (whichever draws the graph biggest in its
  area: a wide window puts more agents side by side); every agent keeps its place. A new agent goes to the free place nearest the agents it works with (a helper right under the agent it serves, in its column, a place nobody else takes, so an advisor and its task's worker read as a pair;
  the lead counts as the middle of the top row), chosen so it adds the fewest crossing lines and keeps its row even about
  the lead. A blocked agent stays where it is with a dashed outline. A fresh HP
  worker takes the previous worker's place, and a reused name takes its predecessor's. When an agent leaves, its place
  stays free for 2 minutes (5 for the HP worker's or a reused name's place, so the successor lands there). Once no
  agent has come or gone for 2 minutes, the rows close up around places still held and slide back under the lead; agents left in lower rows while the rows above have room move up into them, in order (an
  even row splits about it: two agents sit one each side, the lead between them; a helper moves with its agent), a helper left away from the agent
  it serves goes back under it (when that place is free; Tidy moves an agent off it), and neighbours that would remove 2+ crossings are swapped
  at most every 5 minutes. That happens once. After it, nothing moves until an agent comes or goes, a helper changes
  agents, the number of places per row changes, or a held place is let go. **Tidy** (top right, shown when there is something to
  tidy) does it all at once. Places survive a reload, and the page reloads itself when ccprobe's page files change (an update, or an edit). The view itself stays put while everything is on screen: a speech
  or tool card that appears (it takes a free spot inside the view when there is one) moves the view only if it would
  stick out, or if the empty space would pile up on one side (the margins differ by more than 40% of the view).
  Up to 3 speech bubbles go to the newest words, and up to 3 tool cards stay with their agents while they run tools,
  so cards don't come and go as agents take turns.
- **Lines** carry information only: tasks (amber, arrow at the agent doing the work), recent messages (violet, fading
  after the first minute, gone after 10; their dashes flow at full speed for a minute after a message, then slow to a
  stop by 5 minutes), and spawns by another agent. A new agent's "spawned by" line shows for 2
  minutes. Selecting an agent shows all of its lines and dims the rest; ⚙ "Show all relationships" draws every line all the
  time (the placement does not change). Lines run in the channels between rows and down
  the gaps between columns, never across an agent. A chevron travels along a line for every message, pointing from
  sender to receiver. Timeline arcs end in an arrowhead on the receiver's lane.
- **The HP queue** is a card in the graph's top-left corner, fixed to the view: how many HP tasks are open, the next
  one, and the MP, LP and AG counts; a click opens the WTS tab.
- **The shelf** at the bottom holds a card per window slot, always in the same place. A project
  can share one window (`lock` in its `config.json`) or several side by side (`locks`, a list: two game windows read
  `win0` and `win1`, counted from 0 as the worker skill names them); each card is in its slot's colour while held, with
  its holder and for how long, slate while it is reserved for your shows (a `<lock>.reserved` file; no worker takes
  it), else green and "free".
  The agent holding a window has a red lock mark, and a red line runs from it to that window's card; with several
  windows each has its own colour throughout (its holder's lock, line, card and WTS lines): win0
  red, win1 orange, win2 gold. With several
  slots the WTS tab has a pill per slot, and an agent waiting reads "waiting for a window" (any
  slot will do). An older agent whose name a newer one now
  holds reads "lp74 (earlier)" and folds into "N finished · show" (top right) once its turn ends; so do earlier HP agents.
- **Hiding agents.** "Clear N done" (top right) hides the finished and dead agents drawn on the
  graph (not the ones already folded into "N finished · show"); idle and parked agents are not done, so it leaves them.
  ⚙ "Auto-hide done agents" does it by itself, a minute after each one finishes or dies (never the one you have
  selected; one you bring back stays). "N hidden · show" (top right, next to Fit) brings them all back. A hidden agent comes back by itself as soon as
  it writes anything new, and opening it from an alert or a message link shows it again. Hiding happens only in this
  browser and only on the page; it never stops an agent.
- **Unseen sessions:** a tmux session that no terminal shows (its window was closed) is greyed out in the sessions
  list and reads "no terminal". It still runs; hover over it to see the `tmux attach` command. While nothing
  runs in it (its lead idle, no agent or background job at work, no alert) the list leaves it out; the
  monitor-with-a-slash button at the top of the list shows such sessions, and hides them again.
- **Sessions list order:** four icon buttons at its top. ⚠ needs you first (red alerts or a question for you, then busy,
  idle, dead; sessions with no terminal open after the rest) · 🕘 recently active first · A–Z · ⠿ custom. Custom starts as A–Z. Drag a card to move it
  (the others slide aside), or focus it and press Alt+↑/↓ (Alt+Shift+↑/↓ to the top or bottom). New sessions slot in
  by A–Z. The order is saved per project directory in this browser. Live reorders in the other modes wait while
  the pointer is over the list, and happen at most every 4 s.
- **States** come from the transcripts (DESIGN.md §5.5): running a tool (for how long), thinking, quiet, stuck?, polling,
  waiting for the window (amber window icon: it goes on by itself), paused by hand (grey ⏸: until someone
  resumes it), on hold for something else (amber hourglass), holds the window, waiting for a message (its turn ended) or done, waiting on Blender / a build / its job, idle or waiting for you (the lead: waiting for you only
  when it asked you a question or left a plan for you to approve), dead.
- **Agent tab** (click an agent). **Now:** what it is doing in its own words (a Bash call's description), the command
  under it (without the leading `cd <project>;`, temp paths shortened; "whole command" opens it), its background jobs,
  and quiet trouble chips (N failed · N denied · same command N×, with the last error's line). **Brief:** the prompt it
  was started with, and **Report:** its latest hand-back (round N; first for a finished agent), both folded to a few
  lines with "show all". **Files changed:** the files it edited, with edits and +/− lines; files a shared working tree
  shows changed by others sit apart, folded ("seen in shared tree"). Recent tools show descriptions, with failed calls
  marked; **all steps** lists every step it took, newest first: each tool call and each thing it said, read from its
  transcript (a very long one from its last 32 MB), with a line for each other day. **Messages:** one line each; click
  one for its whole text (a plan the agent sent the lead, the lead's orders, a hand-back). **Task:** its row (a
  helper's, such as a critic's, is the task it helps), the whole State under the status, and **Agents**: every agent
  the task had, newest first, its own (a designer that handed over to a fresh one at its context limit) and its
  helpers, each with when it ran, how it ended (at work, handed back, finished, stopped by you), its context at its
  last reply, and the first line of its hand-back; click one to show it. **Progress:** a long task that keeps its own
  status file (a stage rebuild's or a design task's `.autopilot/<folder>/status.md`, named in its agents' briefs)
  shows the part of it that says where the task stands now: the heading with the newest date ("Update 2026-11-19
  21:00 (lp42b)"), else the last "where it stands", "handover" or "status" heading. "Read status.md" opens the whole
  file in the reader at that part, with the task's other documents as tabs (a critic's own status file, the journal
  beside it at its newest entry, the lead's brief file). Folds remember your choice per agent, and your last choice
  becomes the default. The detail comes from `/api/agent` for the one agent on screen, so the page's data stays small.
  **Notes:** an agent that worked on a WTS
  task with a notes file (the worker's `.autopilot/worker/<N>.md`) shows them under its report, cut into their
  sections: the outcome (the fix, what changed, results, the final state, what is left open) open, the rest one line
  each; notes in parts (redo 2, redo 3) show the latest part and fold the earlier ones. Open for a finished agent,
  folded for a running one. **Read the notes** opens the whole document over the graph (the panel stays beside it):
  contents on the left, tables, the pictures the notes name (click one for full size, ← → for the others) and the
  lead's briefs as tabs. Esc closes it. On the graph, a green page badge says its task has notes:
  click the mark to read them; double-click the agent (or press Enter on the selected one) for its task view; a click
  elsewhere on the agent still just selects.
- **Task view.** Click a row in the WTS tab (or History) to open its task over the graph, with the WTS tab still beside
  it: click another row to switch, `←` `→` to step through them, the same row again or `Esc` to close; ⤢ widens it
  over the sessions list too. Its **Overview** has the task's whole text, every addendum in its own block (the row's
  tooltip shows only the start), its whole State, where its status file says it stands and the outcome of its notes;
  beside them its status and times, the agents at work on it now, every agent it had, and its tokens. Its notes,
  status file, journal and briefs are the other tabs. It follows the task live.
- **Events tab** (key `3` when there is a queue). What happened, newest first, grouped by day, to catch up after
  being away: tasks queued, started, paused, on hold, needing you, done (how long, a notes link), reviewed, accepted;
  agents started or spawned (what for, the model), finished (their last words, how long they ran), stopped, dead,
  stuck; the lead waiting for you, usage limits, its context compacted; each window hold (who, from when to when);
  alerts raised and resolved; caffeinate on and off. Chips filter by kind (Windows, the busiest, starts off). The tab
  counts what came since you last opened it (red when one needs you); those have a cyan edge. An agent's name selects
  it on the graph. Kept by the server in memory for 24 h; after a restart what the queue and the transcripts date is
  filled back in.
- **WTS tab** (only for a session with a worker queue). This is the same table as `queue.py wts`; the server imports it read-only. A group with nothing that can run (no rows, only done rows, or only paused ones) reads 🌙 idle, not running, in its heading. The header has no HP/MP/LP or window chips: this tab shows both. Next to each bound row is what
  its agent is actually doing, and amber marks a mismatch. A row in progress reads as its ▶, its start and how long
  so far (`▶ 17:24 · 3h 41m`); paused and asking rows read as their icon too, parked keeps its word, and all say for
  how long; a done row is an outlined violet pill with when it was marked done and how long its agent worked on it
  (`✓ 21:40 · 1h 59m`) and a violet bar down its left edge, the pill's colour. The start and length come from the task's latest run, the newest of: its agent in view, its own
  agent's first and last reply in the session's whole history (so older MP rows get theirs too), and the row's own
  State writes found in the transcripts (a row done inside another task). The State has HH:MM only: its day is that of
  the row's latest State write, and a day that is not today is shown as month/day (`10/24 15:06`); a done row nothing
  dates keeps its bare time. The State's own words are in the tooltip. With ⚙ "Two-line WTS rows" (on by default) a
  title runs onto a second line before it is cut, and a status with a time becomes two small pills, right aligned on
  the row's two lines: when it started or was done on the first, always with its day (`✓ 11/14 23:42`, today's too), a stopwatch and how long on the
  second (`⏱ 1h 53m`), so the title gets the width back. Every first pill in the tab has one width, the time right
  aligned in it, so the times line up; words after a done time (`11/17 22:10 (checkpoint)`) widen that pill alone,
  and a note after a paused time goes to the tip; a second pill is as wide as its length. "to review" shows as an eye,
  "waits for the window" as a window and "small fix owed" as a hammer, before the second pill and outside it (the
  words are in the tooltip); a parked row's word leaves its pill (its amber hourglass says it). A status with no time
  keeps one pill. Off,
  each row keeps one line and one pill (a row at work always shows its whole title).
  A row with notes, or with documents of its own (a status file its agents keep), has a page icon beside its number:
  click it (or a row with no agent) to read them.
  Under a row, a line says what its agent is doing now (`▶ Bash · 2m`), in that state's colour (green at work, cyan
  thinking; quiet states stay muted); the agent is named only when it is not the
  row's own (`hp291 (earlier): stopped by the lead`), and a done row whose agent is done has no line.
  A fourth table, **AG**, holds the lead's own agents (with a worker skill that has it): the agents a lead starts
  itself, outside the queue, one row each, named `ag<N>` so the row and its agent's hex ("AG 3", indigo) go together.
  They work like any row: `accept N` closes it (the lead stops its agent first). Any live agent the lead started that
  no row is tied to (a skill's own run such as /code-review, a fork, one not filed) is a row of the AG table too, so
  none is missing from the WTS view: number "—", its job for a title, "not filed" for its state, what it is doing on
  the line under it; a click selects it, and it leaves the table when it finishes. The AG count on the jump bar and
  the table's running/idle count them.
  Under a row's agent line, an indented line for each other agent working for the task: its advisor or critic
  (`adv378` under 378) and every agent spawned under one of its agents, however deep (an unfiled AG row: the ones
  spawned under it), each with its state; a click selects it on the graph. The finished ones share one muted line
  while the row is open ("17 finished · 15 stopped: weekly limit"; each in the tip).
  The arrow at the right end of a table's heading folds the table to that heading, and opens it again. The page
  remembers it for each project, through reloads too; a jump to the table, or to a row in it, opens it.
  At the bottom, **HX** (history: collapsed until you open it; the page remembers) holds the closed tasks, accepted ✔ or
  closed `n/a` (cancelled, folded into another), newest first under day headings, each with its table's tag. A click
  opens a task's notes; "folded into 312" jumps to row 312. The newest 50 come with every update, "Show all" fetches
  the rest. A row closed by mistake goes back with `reopen N`; in a terminal, `wts hx` lists the last 20.
  Its top is one bar that stays in view: the jumps to the HP, MP, LP and AG tables and HX
  (`LP 17/63`: 17 in hand of the table's 63 rows), then each window slot and the
  build lock, each only its name (`win0`, `win1`, `build`) in a pill with a rounded outline: free, outlined in green
  (slate: kept for your shows); held, filled in its colour, its tip saying who holds it, since when and which agent. The row whose agent holds a window is red, as on the graph: a red edge and number, and
  its agent line red with the lock (`holds the window · 4m`, or `holds win1 · 4m` with two slots); an
  agent waiting for the window has its line in amber with the window (violet is for done rows alone). A project whose worker config says `"lock": ""` has no shared window
  and shows none, here or in the status line. A project whose worker config names a build lock
  gets a line for it too, and a header chip (who builds, for how long). An agent waiting in the project's waiting line
  for a window (a ticket in `.autopilot/winq`) shows as waiting, not busy. Each table's heading shows the session's own limit
  (`queue.py limit hp 2`; config.json's default when it set none): `3/5/12` is 3 in hand, at most 5
  at once, 12 rows in the table; `max 0`: nothing new starts, and its queued rows show as held.
- **Alerts tab** (only while the session has alerts; the bell at the top counts every session's and opens the worst). Needs-you rows, usage limits, orphaned or stale rows, a stale lock,
  stuck agents. Each alert can be dismissed or snoozed. The header counts them by
  severity, and **Clear N** hides this session's amber and info alerts until they change (red ones, which need you,
  are dismissed one at a time, or all together with **Dismiss all**, which shows when there is a red one); **Undo**
  stays in its place until you leave the tab. "N hidden here · Show" brings
  them back, and "N in other sessions →" goes to the worst one elsewhere. A hidden alert shows again once its problem
  has been gone for 2 minutes and comes back (stuck again, another question); a running time in its title ("silent
  12m") does not count as a change. Desktop notifications are opt-in (⚙).
- **Tokens tab** (key `4`). Every API reply of the session counted once, over its whole life: the lead and every agent it
  ever had, not only those on the graph. Three tiles: **Output** (what the models wrote, thinking included), **Fresh in**
  (input + cache writes) and **Cache read** (the context read again on every reply, usually 95%+ of all tokens). Click
  one to pick the metric the rest of the tab shows: the split by role, a per-minute chart over the timeline's span, each
  agent (click one to select it on the graph) and each WTS task (its agents plus the helpers they spawned). Exact
  values are in the tooltips. The selected agent's own figures sit under its Context bar; click them to open the tab.
  Hovering over a hex shows its tokens so far: out, in (input + cache write) and cache read, and its reply count.
  The **chip at the top** shows today's output across all sessions since 00:00 (including transcripts of sessions that
  are no longer running); click it for each session's share. Counting reads each transcript once, on its own thread
  (several GB take a few seconds), then only what it gains.
- **Plan limits** (top right, beside today's tokens, apart from the session's own chips: every session shares them). The
  chip shows the weekly limit as the status line's `week 61%` does, with a bar filled to what is used and a tick where
  an even pace would be by now. It is amber once 75% is used or when this pace runs out before the reset, red from
  90%. A model's own weekly limit (the Fable week) gets a bar of its own beside it (`week ▬ 24% │ fable ▬ 40%`), and
  any other limit at 80% or more a badge (`5h 88%`). The tooltip
  says what is left, when it resets and where this pace leads ("runs out around Mon 16:40", or "about 52% by the
  reset"); click it for each window. Claude Code gives these figures only to the status line command, so the status
  line has to save them: after it reads its JSON input `d` (Python), add

  ```python
  import json, os
  rl = d.get("rate_limits")          # {"five_hour": {...}, "seven_day": {"used_percentage": 61, "resets_at": ...}}
  if rl:
      p = os.path.expanduser("~/.cache/ccprobe/rate-limits.json")
      os.makedirs(os.path.dirname(p), exist_ok=True)
      with open(p + ".tmp", "w") as f:
          json.dump({"rate_limits": rl}, f)
      os.replace(p + ".tmp", p)
  ```

  Without the file there is no chip. An idle session keeps passing on the figure from its last reply, so a status line
  that runs in several sessions should keep, per window, the later `resets_at` and for the same one the newer reading,
  stamped `seen_at` (when its session last wrote its transcript, so last had a reply); the worker skill's
  `statusline.sh` does, and writes only on a change or once a minute. Not the higher figure: a weekly limit reset by hand
  keeps its reset time. The chip dims when nothing
  was saved for 15 minutes, and says when a window has reset since the reading.

  A model's own week is not in `rate_limits`. Claude Code has it in the claude.ai usage endpoint's rows (the ones
  `/usage` draws), which it answers to an SDK `get_usage` request; the worker skill's `plan_usage.py` asks a short-lived
  headless Claude Code for them every 2 minutes while a session draws its status line (every minute while the week
  figure moves or a limit is at 90% or more), and saves them to `~/.cache/ccprobe/plan-usage.json`:

  ```
  claude -p --safe-mode --no-session-persistence --input-format stream-json --output-format stream-json --verbose
  stdin: {"type":"control_request","request_id":"1","request":{"subtype":"get_usage","skip_behaviors":true}}
  saved: {"fetched_at": <Unix seconds>, "limits": [<rate_limits.limits from the answer, as sent>]}
  ```

  No prompt, so no tokens; Claude Code signs in by itself. ccprobe reads `weekly_scoped` rows as a model's week
  (`week · Fable`) and `weekly_all` as the week, keeping per window the newer figure of the two files (`seen_at` against `fetched_at`).
- **Pause at** (only with the `pause-at` skill, `/pause-at 98`: every session on this Mac pauses at that weekly figure and
  goes on after the reset). A ⏸ badge beside the weekly figure, since it is a point on that same limit: `⏸ 98%` while it
  watches, amber `⏸ 98% near` one point before (nothing new starts), solid amber `⏸ until Thu 07:00` while all is paused,
  and `not watching` when its watcher has not checked for 5 minutes, so nothing would stop at the number. Hover over it,
  or click the chip, for how far it is, which session watches and what was stopped; the popover's bar has an amber mark
  at the number. No badge when it is off. ccprobe only reads the skill's `state.json`.
- **⚙ settings:** theme (System / Light / Dark), motion (Full / Reduced / Off), timeline span, show finished agents,
  auto-hide done agents, show all relationships, compact nodes, two-line WTS rows, notifications. A first visit starts
  dark, with auto-hide, all relationships and two-line rows on, motion Full (Reduced when the OS asks for less motion),
  timeline 45m.
- **Keys:** `1`…`5` switch tabs (in the order shown: WTS first when the session has a queue) · `[` `]` switch sessions · `F` fits the graph · double-click an agent: its task view · in the task view `←` `→` step through the WTS tab's tasks · `Esc` closes the task view, else deselects · ⌘ or Ctrl + wheel (or a pinch) zooms and
  dragging pans.
- **Panel widths:** drag the splitter on either side of the graph (or focus one and use ← →) to resize the sessions list
  or the side panel, and double-click a splitter to reset it. Both widths are remembered in this browser, and the graph
  always keeps at least 360 px.

Safety:
- The server listens on loopback only.
- Every request needs the token from `~/.config/ccprobe/token` (mode 600), and the Host header is checked.
- The page runs under a strict CSP, and no URL can name a file.
- Secrets are masked before they leave the server.
- ccprobe never writes to `~/.claude` or to any project.
- A remote machine is reached only over SSH, as you. Nothing is installed, written or opened to the network there.

Tests: `python3 -m unittest discover -s tests` (unit) · `python3 tests/smoke_live.py` (read-only check against this Mac).

Design: `docs/DESIGN.md`.

Licence: MIT (`LICENSE`). The Blender logo, used only to show that an agent waits on Blender, is a trademark of the
Blender Foundation.
