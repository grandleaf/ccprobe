'use strict';
// ccprobe page: draws the model the server streams (DESIGN.md §9). Read-only; all state is in memory or localStorage.

const $ = id => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hhmm = (t, sec) => t ? new Date(t * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: sec ? '2-digit' : undefined }) : '—';
const dur = s => { s = Math.max(0, Math.round(s)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 172800 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m` : `${Math.floor(s / 86400)}d`; };
const ago = (t, now) => !t ? '—' : (now - t < 45 ? 'just now' : dur(now - t) + ' ago');
const kfmt = n => n >= 1e6 ? parseFloat((n / 1e6).toFixed(2)) + 'M' : Math.round(n / 1e3) + 'k';
// token counts: never more than 5 characters (940 · 4.2k · 88k · 6.8M · 244M · 3.4B), exact values go in tooltips
const tfmt = n => {
  n = Math.round(n || 0);
  if (n < 1000) return String(n);
  for (const [d, u] of [[1e3, 'k'], [1e6, 'M'], [1e9, 'B']]) { const x = n / d; if (x < 999.5 || u === 'B') return (x < 99.95 ? x.toFixed(1) : Math.round(x)) + u; }
};
const exact = n => Math.round(n || 0).toLocaleString('en-US').replace(/,/g, '\u2009');
const isFable = m => /^(claude-)?fable/i.test(m || '');
const modelName = m => (m || '').replace(/^claude-/, '').replace(/\[.*\]$/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/^\w/, c => c.toUpperCase());
const clip = (s, n) => { s = String(s ?? ''); if (s.length <= n) return s; let c = s.slice(0, n - 1); const sp = c.lastIndexOf(' '); if (sp > n * .6) c = c.slice(0, sp); return c.trimEnd() + '…'; };

// ---- status vocabulary: one mapping, icons from the sprite (no emoji in the UI chrome) ----
const STATUS = {
  running: ['i-run', 'green'], thinking: ['i-think', 'cyan'], polling: ['i-wait', 'slate'], waiting_window: ['i-window', 'amber'],
  ended: ['i-done', 'slate'], ended_bg: ['i-wait', 'slate'], stuck: ['i-stuck', 'amber'], dead: ['i-dead', 'red'],
  waiting_user: ['i-ask', 'rose'], idle: ['i-done', 'slate'], shell: ['i-wait', 'slate'], unknown: ['i-wait', 'slate'], parked: ['i-park', 'slate'],
  review: ['i-eye', 'teal'],   // its task is done, the lead has not reviewed it yet (2026-11-18)
};
// paused by hand (slate ⏸: stays so until someone resumes it) is not waiting (amber: it goes on by itself)
// the window too is amber, as it goes on by itself: violet is done's alone (the user, 2026-11-18, of a violet "waiting
// for a window" beside the done rows' violet: "do you think if we need to change the subtitle's color")
// a worker waiting for its advisor's round (waits_for) reads as waiting, like one on its background job, not as done
const stLook = st => st.key === 'parked' && st.sub === 'hold' ? ['i-wait', 'amber'] : st.waits_for ? STATUS.ended_bg : STATUS[st.key] || STATUS.unknown;
const ROWKIND = {
  active: ['i-run', 'green'], queued: ['i-queue', 'queued'], paused: ['i-park', 'slate'], parked: ['i-wait', 'amber'],
  asks: ['i-ask', 'rose'], done: ['i-done', 'violet'], closed: ['i-done', 'slate'], other: ['i-wait', 'slate'],
};
// the hotter the colour, the higher the priority: HP rose, MP amber, LP green
const ROLECOL = { lead: 'cyan', worker: 'rose', mp: 'amber', lp: 'green', helper: 'violet', ag: 'indigo' };   // ag: the lead's own agents (2026-11-14)
const TASKROLES = ['worker', 'mp', 'lp', 'ag'];   // an agent with a row of its own: a big hex with its table and number
const TOOLS = new Set(['Bash', 'Read', 'Edit', 'Write', 'SendMessage', 'Agent']);
const toolCls = t => TOOLS.has(t) ? t : (t === 'MultiEdit' || t === 'NotebookEdit' ? 'Edit' : 'other');
const icon = (id, cls = 'ico12') => `<svg class="${cls}"><use href="#${id}"/></svg>`;

// ---- settings (localStorage, every access guarded) ----
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private window: settings last for this visit */ } },
};
const reducedOS = matchMedia('(prefers-reduced-motion: reduce)').matches;
const settings = Object.assign({ v: 1, theme: 'dark', motion: reducedOS ? 'reduced' : 'full', span: 2700, showFinished: true, autoHide: true, compact: false, notify: false, railSort: 'attn', hideQuiet: true, allEdges: true, wtsTwoLine: true, readerWide: false },
  store.get('ccprobe.settings', {}));
const saveSettings = () => store.set('ccprobe.settings', settings);
let dismissed = store.get('ccprobe.dismissed', {});    // alert key|sig -> until (epoch s; 1e12 dismissed, 2e12 cleared)
const CLEARED = 2e12;
const akey = a => a.key + '|' + (a.sig ?? a.title);
let hidden = store.get('ccprobe.hidden', {});          // agent id -> server time the user hid it from the diagram

// ---- page state ----
const S = {
  model: null, sid: store.get('ccprobe.sid', null), sel: 'lead', tab: null, lastMsgAt: 0, conn: 'connecting',
  seen: new Set(), first: true, prevState: new Map(), userPanned: false, vb: null, fitVb: null, away: 0,
  notified: new Set(), expandFinished: false, nodes: new Map(), edges: new Map(), cards: new Map(), res: new Map(),
  pos: new Map(), order: [], pulses: [], raf: 0, panelHtml: '', authFailed: false, det: null, open: {}, foldPref: store.get('ccprobe.folds', {}), gone: new Map(), alUndo: null,
  tokKind: store.get('ccprobe.tokKind', 'out'), tokAll: false, tokHold: false, tokOrder: { agents: [], tasks: [] },
};

function applyTheme() {
  let t = settings.theme;
  if (t === 'system') t = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  document.documentElement.setAttribute('data-motion', settings.motion);
  document.documentElement.toggleAttribute('data-compact', !!settings.compact);
  document.documentElement.toggleAttribute('data-wts2', !!settings.wtsTwoLine);   // WTS rows: a title or status wraps once
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => settings.theme === 'system' && applyTheme());

// ---- svg helpers ----
function el(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}
function setA(e, attrs) { for (const k in attrs) { const v = String(attrs[k]); if (e.getAttribute(k) !== v) e.setAttribute(k, v); } }
function setT(e, t) { t = String(t ?? ''); if (e.textContent !== t) e.textContent = t; }
// a hex's corner k (0 the top, then clockwise: 1 upper right, 2 lower right, 3 bottom, 4 lower left, 5 upper left), `out`
// px beyond it: where a badge sits, so each badge is centred on a corner of the outline, one corner each
const hexCorner = (r, k, out = 1) => { const a = Math.PI / 180 * (60 * k - 90), d = r + out; return `translate(${(d * Math.cos(a)).toFixed(1)},${(d * Math.sin(a)).toFixed(1)})`; };
const hexPts = r => Array.from({ length: 6 }, (_, k) => { const a = Math.PI / 180 * (60 * k - 90); return `${(r * Math.cos(a)).toFixed(1)},${(r * Math.sin(a)).toFixed(1)}`; }).join(' ');
const measureCtx = document.createElement('canvas').getContext('2d');
const MONO = getComputedStyle(document.documentElement).getPropertyValue('--mono') || 'monospace';
function textW(s, size = 11.5) { measureCtx.font = `${size}px ${MONO}`; return measureCtx.measureText(String(s)).width; }
// clipped to a width, not a count: an agent's labels stay inside its column, leaving the gap between columns (where
// lines run) clear
const LABEL_W = 196;
function fitW(s, size, w = LABEL_W) {
  s = String(s ?? '');
  if (textW(s, size) <= w) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (textW(s.slice(0, m).trimEnd() + '…', size) <= w) lo = m; else hi = m - 1; }
  return s.slice(0, lo).trimEnd() + '…';
}
const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// ---- connection: SSE, falling back to polling ----
let es = null, errs = 0, pollTimer = 0;
// the page's own code: the server sends a fingerprint of its files (on connect, and when they change); a new one (an
// edit, or a restarted server with new files) reloads the page, a moment after the last change so an edit across
// several files lands whole. Before, an open tab kept the old code until you reloaded it (2026-11-13).
let codeSig = null, codeTimer = 0;
function onCode(sig) {
  if (!sig) return;
  if (codeSig === null) codeSig = sig;
  clearTimeout(codeTimer);
  if (sig !== codeSig) codeTimer = setTimeout(() => location.reload(), 1500);
}
function connect() {
  try { es = new EventSource('/api/events'); } catch (e) { return startPolling(); }
  es.onmessage = e => { errs = 0; S.lastMsgAt = Date.now(); setConn('live'); try { onModel(JSON.parse(e.data)); } catch (x) { console.error(x); } };
  es.addEventListener('code', e => onCode(e.data));
  es.addEventListener('ping', e => {
    errs = 0; S.lastMsgAt = Date.now(); if (S.conn !== 'live') setConn('live');
    const t = parseFloat(e.data);
    if (S.model && t > S.model.now) { S.model.now = t; render(); }
  });
  es.onerror = () => {
    errs++;
    if (errs >= 3) { es.close(); es = null; checkAuthThenPoll(); }
  };
}
async function checkAuthThenPoll() {
  try {
    const r = await fetch('/api/health', { cache: 'no-store' });
    if (r.status === 401) { S.authFailed = true; setConn('down'); return showEmpty('Not signed in: open the URL the ccprobe server printed (it carries the access token).'); }
  } catch (e) { /* server down: keep trying below */ }
  startPolling();
}
function startPolling() {
  clearTimeout(pollTimer);
  const tick = async () => {
    if (es && es.readyState === EventSource.OPEN) return;    // the stream is back: it takes over
    try {
      const r = await fetch('/api/state', { cache: 'no-store' });
      if (r.status === 401) { S.authFailed = true; setConn('down'); return showEmpty('Not signed in: open the URL the ccprobe server printed.'); }
      onCode(r.headers.get('X-Ccprobe-Code'));
      const m = await r.json();
      S.lastMsgAt = Date.now(); setConn('live');
      if (!m.loading) onModel(m);
      if (!es && Date.now() % 5 < 1) connect();    // now and then, try the stream again
    } catch (e) { setConn('down'); }
    pollTimer = setTimeout(tick, 2000);
  };
  tick();
}
function setConn(c) { S.conn = c; updateConnPill(); }
function updateConnPill() {
  const age = (Date.now() - S.lastMsgAt) / 1000;
  let st = S.conn, txt;
  if (st === 'live' && age > 8) st = 'stale';
  if (st === 'connecting') txt = 'Connecting…';
  else if (st === 'live') txt = 'Live';
  else if (st === 'stale') txt = `Stale · ${Math.round(age)}s`;
  else txt = S.authFailed ? 'Not signed in' : 'Server unreachable · retrying';
  $('conn').dataset.state = st;
  setT($('connText'), txt);
  $('stage').classList.toggle('dimmed', st === 'down' && !!S.model);
  if (S.model) $('popFoot').textContent = `ccprobe ${S.model.server.version} · ${location.host} · tick ${S.model.server.tick_ms} ms · ${st}`;
}
setInterval(updateConnPill, 1000);

// ---- a new model ----
function onModel(m) {
  const first = !S.model;
  S.model = m;
  pruneDismissed(m);
  const ss = m.sessions = m.sessions || [];
  // a page that opens does not open on a session the list leaves out (idle, no terminal)
  const al = liveAlerts(m), listed = ss.filter(s => !(settings.hideQuiet && quiet(s, al)));
  const here = (first && listed.length ? listed : ss).find(s => s.id === S.sid);
  if (here) S.lastSess = { s: here, at: Date.now() };
  // missing from one refresh only (its files mid-rewrite): keep the last copy a moment rather than jump to another session
  else if (S.lastSess?.s.id === S.sid && Date.now() - S.lastSess.at < 15000) ss.push(S.lastSess.s);
  else {
    const pick = ss.find(s => s.wts && s.status === 'busy') || ss.find(s => s.status === 'busy') || listed[0] || ss[0];
    S.sid = pick ? pick.id : null;
    S.sel = 'lead'; S.userPanned = false;
    clearGraph();   // a different graph: cut, never morph
  }
  // new messages become pulses (never the backlog on first load, never while the tab is hidden)
  const fresh = [];
  for (const x of ss) for (const msg of x.messages || []) {
    if (S.seen.has(msg.id)) continue;
    S.seen.add(msg.id);
    if (!S.first && x.id === S.sid && m.now - msg.t < 60) {
      if (document.hidden) S.away++; else fresh.push(msg);
    }
  }
  notify(m);
  render();               // first, so the edges of new agents and new pairs exist for their pulses
  fresh.forEach(queuePulse);
  S.first = false;
}
const cur = () => (S.model?.sessions || []).find(s => s.id === S.sid) || null;

function render() {
  const m = S.model, s = cur();
  renderHeader(m, s);
  renderRail(m);
  if (!m || !(m.sessions || []).length) {
    showEmpty(m ? 'No Claude Code sessions running. Start `claude` (in tmux to see its pane) and it appears here.' : 'Connecting to the ccprobe server…');
    clearGraph();
  } else if (s && s.error) {
    showEmpty(`This session could not be read: ${s.error}`);
    clearGraph();
  } else {
    $('empty').hidden = true;
    renderGraph(s);
  }
  renderPanel();
  syncReader();
  renderTimeline(s);
}
function showEmpty(text) { $('empty').hidden = false; setT($('emptyText'), text); }

// ---- header ----
function renderHeader(m, s) {
  const w = s && s.wts && !s.wts.error ? s.wts : null;
  let h = '';
  if (w) {
    // no window or HP/MP/LP chips here: the WTS tab shows both (the user, 2026-12-31: "totally hide them, also remove
    // win0, win1 (resource lock info) at the top status bar")
    if (w.build)   // a build beside the app holds its own lock, not the window (config "build_lock")
      h += w.build.held
        ? `<span class="chip win held c-amber" data-tip="${esc('Build lock held by ' + w.build.who)}">${icon('i-build')}<span>Build: ${esc(briefWho(w.build.who))} · ${dur(m.now - (w.build.since || m.now))}</span></span>`
        : `<span class="chip soft c-green" data-tip="No build is running (the build lock is free)">${icon('i-build')}<span>Build free</span></span>`;
    if (w.caffeinate != null) {   // this lead's own keep-awake (one per Claude session since 2026-11-08); another session's
      // lasts only while its work does. None: no caffeinate on that machine (Linux), so no chip
      const o = w.awake_others || 0, others = `${o} other session${o === 1 ? '' : 's'}`;
      const [col, txt, tip] = w.caffeinate ? ['green', 'awake', 'This session keeps the Mac awake (caffeinate)']
        : o ? ['slate', 'awake (other)', `This session holds no keep-awake; ${others} keep${o === 1 ? 's' : ''} the Mac awake until their work ends`]
        : ['amber', 'may sleep', 'No session keeps the Mac awake (caffeinate is off)'];
      h += `<span class="chip soft c-${col}" data-tip="${esc(tip)}">${icon('i-cup')}<span>${txt}</span></span>`;
    }
  }
  if ($('chips').innerHTML !== h) $('chips').innerHTML = h;
  // the account's own, beside this session's: today's tokens and the plan's limits (every session shares them)
  h = '';
  const tt = m?.tokens_today;
  if (tt && tt.n) {
    const v = tt.v;
    h += `<button class="chip tok" id="tokChip" aria-haspopup="true" data-tip="${esc(`Today since 00:00 · all sessions${tt.ready ? '' : ' (still counting)'}\nOutput ${exact(v[3])} · fresh in ${tfmt(v[0] + v[1])} · cache read ${tfmt(v[2])}\n${exact(tt.n)} replies · click for each session`)}">${icon('i-tokens')}${tfmt(v[3])}<span class="wide"> out</span> today</button>`;
  }
  h += planChip(m);
  if ($('acct').innerHTML !== h) $('acct').innerHTML = h;
  if (!$('tokPop').hidden) renderTokPop(m);
  const live = liveAlerts(m);
  const n = live.length;
  const mine = live.filter(a => a.session === S.sid);   // the tab counts this session's; the bell, every session's
  for (const [id, cls, list] of [['alertCount', 'count', live], ['tabCount', 'tcount', mine]]) {
    const e = $(id), k = list.length; e.hidden = !k; e.textContent = k; e.className = cls + (list.some(a => a.sev === 'red') ? ' red' : '');
  }
  // Events: what came since you last had the tab open (the kinds you show); red when one needs you or went wrong
  const un = S.tab === 'events' || !s ? [] : feedUnread(s), ec = $('evCount');
  ec.hidden = !un.length; ec.textContent = un.length > 99 ? '99+' : un.length;
  ec.className = 'tcount ' + (un.some(x => x[2] === 'you' || x[2] === 'bad') ? 'red' : 'quiet');
  document.title = (n ? `(${n}) ` : '') + 'ccprobe';
}
// today's tokens per session (the chip's popover); clicking one opens its Tokens tab
function renderTokPop(m) {
  const tt = m?.tokens_today, pl = planPop(m);
  if (!tt || !tt.n) { if (pl && $('tokPop').innerHTML !== pl) $('tokPop').innerHTML = pl; return; }
  const ss = (m.sessions || []).filter(s => s.tokens && s.tokens.today && s.tokens.today.some(Boolean))
    .sort((a, b) => b.tokens.today[3] - a.tokens.today[3]);
  const known = [0, 0, 0, 0];
  let h = pl + `<div class="pop-h">Tokens today <span class="pmeta">since 00:00</span></div><div class="tkpop"><span></span><span>out</span><span>in</span><span>read</span>`;
  for (const s of ss) {
    const v = s.tokens.today;
    v.forEach((x, i) => { known[i] += x; });
    h += `<button data-tksid="${esc(s.id)}">${esc(pname(s))}</button><span>${tfmt(v[3])}</span><span>${tfmt(v[0] + v[1])}</span><span>${tfmt(v[2])}</span>`;
  }
  const rest = tt.v.map((x, i) => x - known[i]);
  if (rest.some(x => x > 0)) h += `<span class="pmeta" data-tip="Transcripts written today by sessions that are no longer running">other</span><span>${tfmt(rest[3])}</span><span>${tfmt(rest[0] + rest[1])}</span><span>${tfmt(rest[2])}</span>`;
  h += `<b>all</b><b>${tfmt(tt.v[3])}</b><b>${tfmt(tt.v[0] + tt.v[1])}</b><b>${tfmt(tt.v[2])}</b></div>`;
  h += `<div class="pop-foot">out: what the models wrote (thinking included) · in: input + cache writes · read: cache reads</div>`;
  if ($('tokPop').innerHTML !== h) $('tokPop').innerHTML = h;
}
// ---- the plan's limits: the 5-hour and weekly windows, as a Claude Code status line last saw them (ccprobe/plan.py) ----
const PLAN_OLD = 900;    // no status line has saved a reading for 15 min: no session is drawing one (the figure is "as of")
const dayHm = t => new Date(t * 1000).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
const durDh = s => s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor(s % 86400 / 3600)}h` : dur(s);   // "3d 22h", not dur's "3d"
// one window as of now: has it reset since the reading; where an even pace would be by now (%); where this pace leads:
// `out`, when it runs out before the reset, else `atReset`, about how much by the reset (only once a little of the
// window has gone by, so an early burst does not read as a forecast)
function planWin(x, now) {
  const reset = !!x.resets_at && x.resets_at <= now;
  const start = x.resets_at ? x.resets_at - x.span : null, gone = start != null ? Math.min(1, Math.max(0, (now - start) / x.span)) : null;
  let out = null, atReset = null;
  if (!reset && gone > 0.04 && x.used > 0 && x.used < 100) {
    const t100 = start + (now - start) * 100 / x.used;            // the same rate from the window's start to 100%
    if (t100 < x.resets_at) out = t100; else atReset = Math.min(100, x.used / gone);
  }
  const col = reset ? 'slate' : x.used >= 90 ? 'red' : x.used >= 75 || out ? 'amber' : 'green';
  return { ...x, reset, even: gone == null ? null : gone * 100, out, atReset, col };
}
const planWins = m => (m?.plan?.windows || []).map(x => planWin(x, m.now));
const planName = x => x.key === 'seven_day' ? 'Weekly limit' : x.key === 'five_hour' ? '5-hour limit' : x.label.replace(/^week/, 'Weekly limit').replace(/^5-hour/, '5-hour limit');
// the bar: filled to what is used, a tick where an even pace would be by now, a mark where /pause-at stops the work
// (SVG attributes: the page allows no inline style)
const planBar = (x, stop) => `<svg class="meter c-${x.col}" aria-hidden="true"><rect class="bg" y="2" width="100%" height="6" rx="3"/>`
  + `<rect class="fg" y="2" width="${x.reset ? 0 : x.used.toFixed(1)}%" height="6" rx="3"/>`
  + (x.even != null && !x.reset ? `<rect class="tick" x="${Math.min(x.even, 99).toFixed(1)}%" width="2" height="10" rx="1"/>` : '')
  + (stop != null ? `<rect class="stop" x="${Math.min(stop, 99).toFixed(1)}%" y="-1" width="2.5" height="12" rx="1"/>` : '') + '</svg>';
function planLines(x, now) {
  if (x.reset) return [`It reset at ${dayHm(x.resets_at)}, after this reading: the next status line gives the new figure`];
  const l = [`${Math.round(x.used)}% used, ${Math.round(100 - x.used)}% left`];
  if (x.resets_at) l.push(`Resets ${dayHm(x.resets_at)} (in ${durDh(x.resets_at - now)})`);
  if (x.out) l.push(`At this pace it runs out around ${dayHm(x.out)}, ${durDh(x.resets_at - x.out)} before the reset`);
  else if (x.atReset != null) l.push(`At this pace about ${Math.round(x.atReset)}% by the reset`);
  if (x.even != null) l.push(`An even pace would be ${Math.round(x.even)}% by now (the tick)`);
  return l;
}
// where a window's reading came from, when not the status line's own figures: a model's own week is in the usage rows
// that the status line has fetched (plan_usage.py, every minute or two while a session draws it)
const planFrom = x => x.src === 'usage' ? `Claude Code's usage rows, as of ${hhmm(x.seen)}` : '';
// ---- /pause-at N (the pause-at skill): the weekly figure at which every session pauses until the reset ----
// It is a point on the weekly limit and holds for every session, so it sits with that figure (the user, 2026-12-23: "can
// we show the result in the gui. find a good place"): a badge in the header chip, a line and a mark in its popover.
// `short` is always shown, `wide` only with room; `lines` say what it does now and who watches.
function pauseInfo(m) {
  const p = m?.pause_at;
  if (!p) return null;
  const wk = planWins(m).find(x => x.key === 'seven_day'), n = Math.round(p.at) + '%', left = wk && !wk.reset ? Math.max(0, Math.round(p.at - wk.used)) : null;
  const reset = p.resets_at ? dayHm(p.resets_at) : 'the weekly reset', lost = !p.watching;
  const own = (m.sessions || []).find(s => s.id === p.session || s.id.startsWith(p.session + '@'));
  const [col, short, wide, line] = {
    armed: ['slate', n, '', `Every session pauses at ${n}${left != null ? ` (${left} point${left === 1 ? '' : 's'} to go)` : ''} and goes on after the reset`],
    near: ['amber', n + ' near', '', `Nearly at ${n}: nothing new starts, what runs goes on; at ${n} every session pauses`],
    paused: ['amber', reset, 'until ', `Paused at ${n}${p.paused_at ? ' since ' + dayHm(p.paused_at) : ''}: nothing new starts until the reset, ${reset}${p.resets_at > m.now ? ` (in ${durDh(p.resets_at - m.now)})` : ''}`],
    skip: ['slate', n, 'after the reset: ', `You resumed early: no pause before the reset, ${reset}; then ${n} counts again`],
    over: ['slate', n, '', 'The week has reset: work may go on'],
  }[p.phase];
  const who = lost ? `Not watching${p.beat ? ' since ' + dayHm(p.beat) : ''}${own ? '' : ' (its session is closed)'}: run /pause-at ${Math.round(p.at)} again`
    : own ? `Watched by ${pname(own)}` : 'Watching';
  return { ...p, lost, col: lost ? 'amber' : col, short: short + (lost ? ' · not watching' : ''), wide, held: p.phase === 'paused',
    // unwatched, nothing stops at the number: do not promise it
    lines: [lost && (p.phase === 'armed' || p.phase === 'near') ? `Set to pause at ${n}, but nothing is watching: no session will pause` : line, who, p.note && (p.phase === 'paused' || p.phase === 'over') ? 'Stopped: ' + p.note : ''].filter(Boolean) };
}
const pauseBadge = p => !p ? '' : `<span class="lim pa c-${p.col}${p.held ? ' held' : ''}" data-tip="${esc('/pause-at ' + Math.round(p.at) + '\n' + p.lines.join('\n'))}">${icon('i-park')}<span>${p.wide ? `<span class="wide">${esc(p.wide)}</span>` : ''}${esc(p.short)}</span></span>`;
const PLAN_RANK = { slate: 0, green: 1, amber: 2, red: 3 };
// the header chip: the weekly limit (as the status line's "week 61%"), then each model's own week with a bar of its
// own (the user, 2026-11-13: "for the weekly usage bar, can we also add another one for the fable weekly?": "fable",
// lower case like "week"),
// and any other limit once it is 80% used (the 5-hour one: "5h 88%"). The icon takes the fullest bar's colour.
function planChip(m) {
  const ws = planWins(m);
  if (!ws.length) return '';
  const main = ws.find(x => x.key === 'seven_day') || ws.find(x => x.span >= 86400) || ws[0];
  const pa = pauseInfo(m), segs = [main, ...ws.filter(x => x !== main && x.key.startsWith('seven_day_'))];
  const near = ws.filter(x => !segs.includes(x) && !x.reset && x.used >= 80), old = m.now - m.plan.seen > PLAN_OLD;
  const top = segs.reduce((a, x) => PLAN_RANK[x.col] > PLAN_RANK[a.col] ? x : a, main);
  const tip = segs.map(x => planName(x) + ': ' + planLines(x, m.now).join('\n') + (planFrom(x) ? `\n(${planFrom(x)})` : ''));
  const rest = ws.filter(x => !segs.includes(x)).map(x => `${planName(x)}: ${x.reset ? 'reset since' : Math.round(x.used) + '% used'}${x.resets_at && !x.reset ? ' · resets ' + dayHm(x.resets_at) : ''}`);
  if (rest.length) tip.push(rest.join('\n'));
  tip.push(`As of ${hhmm(m.plan.seen)}${old ? ' (no session has drawn its status line since)' : ''}, from a Claude session's status line · click for details`);
  // one part per bar: its name, the bar, the figure; a part whose own reading is old (its fetch failing) dims alone
  const seg = (x, i) => `<span class="pseg c-${x.col}${!old && m.now - x.seen > PLAN_OLD ? ' old' : ''}"><span>${esc(i ? x.label.replace(/^week · /, '').toLowerCase() : x.label)}</span>${planBar(x)}`
    + `<span class="pv">${x.reset ? 'reset' : Math.round(x.used) + '%' + (i ? '' : '<span class="wide"> used</span>')}</span>${x.key === 'seven_day' ? pauseBadge(pa) : ''}</span>`;
  return `<button class="chip plan c-${top.col}${old ? ' old' : ''}" id="planChip" aria-haspopup="true" data-tip="${esc(tip.join('\n\n'))}">${icon('i-gauge')}${segs.map(seg).join('')}`
    + near.map(x => `<span class="lim c-${x.col}">${esc(x.key === 'five_hour' ? '5h' : x.label.replace(/^(week|5-hour) · /, ''))} ${Math.round(x.used)}%</span>`).join('') + '</button>';
}
// the popover's first part: each window with its bar, when it resets and where this pace leads
function planPop(m) {
  const ws = planWins(m);
  if (!ws.length) return '';
  const old = m.now - m.plan.seen > PLAN_OLD, pa = pauseInfo(m);
  let h = `<div class="pop-h">Plan limits <span class="pmeta">as of ${hhmm(m.plan.seen)}${old ? ' · no session drawing' : ''}</span></div><div class="plpop">`;
  for (const x of ws) {
    const [, ...more] = planLines(x, m.now);
    const d = x.reset ? [planLines(x, m.now)[0]] : more.filter(t => !/^An even pace/.test(t));
    if (planFrom(x)) d.push(planFrom(x));
    h += `<span class="pl-n">${esc(x.label.toLowerCase())}</span>${planBar(x, x.key === 'seven_day' ? pa?.at : null)}<span class="pl-v c-${x.col}">${x.reset ? 'reset' : Math.round(x.used) + '%'}</span>`
      + `<span class="pl-d">${esc(d.join(' · '))}</span>`;
    if (pa && x.key === 'seven_day') h += `<div class="pl-pa c-${pa.col}">${icon('i-park')}<div>${pa.lines.map(t => `<div>${esc(t)}</div>`).join('')}</div></div>`;
  }
  return h + `</div><div class="pop-foot">The bar is what is used; the tick, an even pace${pa ? '; the amber mark, where /pause-at stops the work' : ''}. Saved by the status line; a model's own week from Claude Code's usage rows, fetched every minute or two (README: "Plan limits").</div><div class="pop-sep"></div>`;
}
// a session's name, with the machine it runs on when that is not this one
const pname = s => s.project + (s.host ? ' @' + s.host : '');
const shortWho = who => String(who || '').replace(/\s+\w{3} \w{3}\s+\d+ [\d:]+ \w{3,4} \d{4}$/, '').replace(/\s+\w{3} \w{3}\s+\d+ /, ' ');
// without the time it was taken and the pid ("hp184 capture 22:33 pid=45165" → "hp184 capture"): the duration says it
const briefWho = who => shortWho(who).replace(/\s+pid=\d+$/, '').replace(/\s+\d{1,2}:\d{2}$/, '');
// the window slots (two game windows side by side, or the one lock): which ones an agent holds, and their names
const winSlots = w => w?.window?.slots || [];
const heldBy = (w, id) => winSlots(w).flatMap((x, i) => x.held && x.holder === id ? [i] : []);
const heldSince = (w, idx) => Math.min(...idx.map(i => winSlots(w)[i]?.since || Infinity));
const slotName = (w, i) => winSlots(w).length > 1 ? `win${i}` : 'Window';   // 0-based, as the worker skill names them
const SLOTCOL = ['red', 'win2', 'win3'];   // a held slot's colour: red, orange, gold (then round again)
const slotCol = i => SLOTCOL[i % SLOTCOL.length];
// a slot's colour and icon: its own colour while held, slate while kept free for your shows, else green
const slotLook = (x, i) => x.held ? [slotCol(i), 'i-lock'] : x.reserved ? ['slate', 'i-lock'] : ['green', 'i-unlock'];
const lkClass = i => slotCol(i) === 'red' ? '' : ' lk-' + slotCol(i);
function holdsText(w, idx) {   // as the model words it
  const k = winSlots(w).length;
  return k < 2 ? 'holds the window' : idx.length === k ? (k === 2 ? 'holds both windows' : 'holds every window') : `holds ${idx.map(i => 'win' + i).join(' and ')}`;
}

// ---- rail: the sessions, sorted four ways; in Custom the cards are dragged into place (iOS style) ----
let railOrder = store.get('ccprobe.railOrder', { v: 1, keys: [] });   // Custom: session keys (cwd) in the user's order
const railCards = new Map();      // session key -> its card
const RAIL_EASE = 'cubic-bezier(.2,.8,.2,1)';
Object.assign(S, { railShown: [], railOrderAt: 0, railHold: false, railMode: null, railForce: false, railDrag: null, railDirty: false });

const byAZ = (a, b) => a.project.localeCompare(b.project, undefined, { numeric: true, sensitivity: 'base' })
  || (a.cwd || '').localeCompare(b.cwd || '') || (a.started || 0) - (b.started || 0) || a.id.localeCompare(b.id);
const activity = s => Math.max(s.lead?.last_ts || 0, s.status_since || 0, ...(s.agents || []).map(a => a.last_ts || 0));
// a session's lasting identity: its directory (ids change on restart, project names can repeat); a second live
// session in the same directory, by start time, is "cwd#2"
function railEntries(ss) {
  const seen = new Map();
  return ss.slice().sort((a, b) => (a.started || 0) - (b.started || 0)).map(s => {
    const dir = (s.host ? s.host + ':' : '') + (s.cwd || s.id);   // another machine's directory is its own
    const n = (seen.get(dir) || 0) + 1; seen.set(dir, n);
    return { s, key: n > 1 ? `${dir}#${n}` : dir };
  });
}
function sortRail(list, m, alerts) {
  const prev = new Map(S.railShown.map((k, i) => [k, i]));
  const recent = (x, y) => Math.floor(activity(y.s) / 30) - Math.floor(activity(x.s) / 30)
    || (prev.get(x.key) ?? 1e9) - (prev.get(y.key) ?? 1e9) || byAZ(x.s, y.s);   // 30 s buckets: busy pairs do not swap every tick
  const mode = settings.railSort;
  if (mode === 'az') return list.slice().sort((x, y) => byAZ(x.s, y.s));
  if (mode === 'recent') return list.slice().sort(recent);
  if (mode === 'custom') return customOrder(list);
  const rank = s => {
    const mine = alerts.filter(a => a.session === s.id);
    const st = s.lead?.state || {};
    if (!s.alive || s.error) return 4;
    if (mine.some(a => a.sev === 'red') || st.key === 'waiting_user') return 0;   // a question or plan for you
    if (mine.some(a => a.sev === 'amber')) return 1;
    return (BUSY.includes(st.key) || s.status === 'busy' || atWork(s).length || leadOnJob(s) ? 2 : 3) + (unseen(s) ? .5 : 0);   // unseen after the ones on screen
  };
  const r = new Map(list.map(x => [x.key, rank(x.s)]));
  return list.slice().sort((x, y) => r.get(x.key) - r.get(y.key) || recent(x, y));
}
// Custom: the saved order, with sessions it has never seen slotted in by A–Z (after their A–Z predecessor, else
// before their successor); with nothing saved it is A–Z
function customOrder(list) {
  const az = list.slice().sort((x, y) => byAZ(x.s, y.s));
  const at = new Map(list.map(x => [x.key, x]));
  const out = railOrder.keys.filter(k => at.has(k)).map(k => at.get(k));
  const placed = new Set(out.map(x => x.key));
  az.forEach((x, i) => {
    if (placed.has(x.key)) return;
    let j = -1;
    for (let p = i - 1; p >= 0 && j < 0; p--) if (placed.has(az[p].key)) j = out.findIndex(o => o.key === az[p].key) + 1;
    for (let q = i + 1; q < az.length && j < 0; q++) if (placed.has(az[q].key)) j = out.findIndex(o => o.key === az[q].key);
    out.splice(j < 0 ? out.length : j, 0, x); placed.add(x.key);
  });
  return out;
}
// saved only on a move by the user: the visible order, with sessions not running now kept after the key they followed
function saveCustom(keys) {
  const out = keys.slice(), vis = new Set(keys), old = railOrder.keys;
  old.forEach((k, i) => {
    if (vis.has(k)) return;
    const after = old.slice(0, i).reverse().find(p => out.includes(p));
    out.splice(after ? out.indexOf(after) + 1 : out.length, 0, k);
  });
  while (out.length > 100) { const i = out.findIndex(k => !vis.has(k)); if (i < 0) break; out.splice(i, 1); }
  railOrder = { v: 1, keys: out }; store.set('ccprobe.railOrder', railOrder);
}
// the agents still at work while the lead is idle: running, thinking, polling, waiting on their own job or for the
// window. Such a session is not idle, its dot not idle's amber (the user, 2026-11-22: "there is a HP task waiting for
// its own background task, so the left side panel's status dot should not be yellow/orange")
const AT_WORK = ['running', 'thinking', 'polling', 'stuck', 'ended_bg', 'waiting_window'];
// (a lead waiting for you, a question left open while Claude Code says idle, keeps saying so: that is yours to answer)
const atWork = s => s.alive && s.status === 'idle' && s.lead?.state?.key !== 'waiting_user'
  ? (s.agents || []).filter(a => !a.finished && AT_WORK.includes(a.state?.key)) : [];
// a lead whose turn is over while a background job it started runs (a build): at work too, the same ring (the user,
// 2026-11-28: "now the lead is busy, but the status shows idle")
const leadOnJob = s => s.alive && s.lead?.state?.key === 'ended_bg';
function cardHtml(s, alerts, now) {
  const na = (s.agents || []).filter(a => !a.finished).length;
  const nal = alerts.filter(a => a.session === s.id && a.sev !== 'info').length;
  const st = s.alive ? s.status : 'dead', aw = atWork(s).length;
  const ring = aw || leadOnJob(s);
  const what = aw ? `${aw} agent${aw > 1 ? 's' : ''} at work` : s.lead?.state?.label || st;
  return `<div class="n"><span class="st ${esc(st)}${ring ? ' bg' : ''}"></span><span class="nm">${esc(s.project)}</span>${s.host ? `<span class="host" data-tip="${esc(`Runs on ${s.host}, another machine (over SSH)`)}">${icon('i-remote', 'ico10')}${esc(s.host)}</span>` : ''}${nal ? `<span class="b alert">${nal}</span>` : na ? `<span class="b">${na} agent${na > 1 ? 's' : ''}</span>` : ''}</div>
      <div class="m">${esc(what)} · ${ago(s.lead?.state?.since || s.status_since, now)}</div>
      <div class="m">${s.tmux ? 'tmux ' + esc(s.tmux.session) + ':' + esc(s.tmux.pane) + (unseen(s) ? ' · no terminal' : '') : 'not in tmux'} · v${esc(s.version)}</div>`;
}
// a tmux session no terminal shows (its window was closed): it still runs, unseen
const unseen = s => !!s.tmux && s.tmux.attached === 0;
// ... and with nothing going on in it: its lead idle, no agent and no background job at work, no alert. Claude Code's own
// helpers (git's file watchers) are not work. The list leaves such a session out until the button shows them (the user,
// 2026-12-22: "remove [it] from the left panel if the only running things is the git daemon")
const quiet = (s, alerts) => unseen(s) && s.alive && !s.error && s.status !== 'busy' && s.lead?.state?.key === 'idle'
  && !atWork(s).length && !alerts.some(a => a.session === s.id && a.sev !== 'info');
function renderRail(m) {
  const all = m?.sessions || [];
  const alerts = liveAlerts(m);
  // the toggle hides idle sessions no terminal shows, the one you are looking at too (the user, 2026-12-22: it "has no terminal, but it
  // still shown": it was the one selected)
  const ss = settings.hideQuiet ? all.filter(s => !quiet(s, alerts)) : all;
  const ub = $('unseenBtn'), nu = all.filter(s => quiet(s, alerts)).length;
  ub.classList.toggle('on', !!settings.hideQuiet); ub.setAttribute('aria-pressed', String(!!settings.hideQuiet));
  ub.dataset.tip = `${settings.hideQuiet ? 'Show' : 'Hide'} the ${nu} idle session${nu === 1 ? '' : 's'} with no terminal (tmux window closed, nothing running)`;
  const nt = all.filter(s => s.tmux).length;
  const shown = ss.length < all.length ? `${ss.length} of ${all.length}` : `${all.length}`;
  setT($('railCount'), ss.length < all.length ? shown : `${shown} session${all.length === 1 ? '' : 's'}`);   // "2 of 4": short enough for a narrow rail
  $('railCount').dataset.tip = `${shown} session${all.length === 1 ? '' : 's'} · ${nt} in tmux${all.length > ss.length ? ` · ${all.length - ss.length} idle with no terminal, hidden` : ''}`;
  $('rail').classList.toggle('custom', settings.railSort === 'custom');
  // another machine gets a line only while its link is not live, so a lost link never passes for a quiet machine
  const hh = (m?.server?.remotes || []).filter(r => r.state !== 'live').map(r => {
    const what = r.state === 'down' ? 'not reachable' : 'connecting…';
    const tip = `${r.name}, over SSH · ${r.state} since ${hhmm(r.since)}${r.error ? '\n' + r.error : ''}`;
    return `<div class="hostrow" data-tip="${esc(tip)}"><span class="hd ${esc(r.state)}"></span>${esc(r.name)} · ${what}</div>`;
  }).join('');
  if ($('hosts').innerHTML !== hh) $('hosts').innerHTML = hh;
  const list = railEntries(ss);
  for (const { s, key } of list) {          // contents: every tick, each card only when its text changed
    let b = railCards.get(key);
    if (!b) { b = document.createElement('button'); b.className = 'sess'; b.setAttribute('role', 'listitem'); b.dataset.key = key; railCards.set(key, b); }
    const h = cardHtml(s, alerts, m.now);
    if (b._html !== h) { b.innerHTML = h; b._html = h; }
    b.dataset.sid = s.id; b.classList.toggle('on', s.id === S.sid); b.classList.toggle('unseen', unseen(s));
    const aw = atWork(s).length;
    b.setAttribute('aria-label', `${pname(s)}, ${s.lead?.state?.label || s.status}${aw ? `, ${aw} agent${aw > 1 ? 's' : ''} at work` : ''}${unseen(s) ? ', no terminal open' : ''}`);
    if (unseen(s)) b.dataset.tip = `No terminal shows this tmux session (its window was closed). It still runs; to see it: ${s.host ? `ssh -t ${s.ssh || s.host} ` : ''}tmux attach -t ${s.tmux.session}`;
    else delete b.dataset.tip;
  }
  if (S.railDrag) { S.railDirty = true; return; }   // never reorder under a card being dragged
  const keys = new Set(list.map(x => x.key));
  for (const [k, b] of railCards) if (!keys.has(k)) { b.remove(); railCards.delete(k); }
  const want = sortRail(list, m, alerts).map(x => x.key);
  const dom = [...$('railList').children].map(b => b.dataset.key);
  const fresh = want.some(k => !railCards.get(k).isConnected);
  if (!fresh && want.join('\n') === dom.join('\n')) { S.railMode = settings.railSort; return; }
  const force = S.railForce || S.railMode !== settings.railSort;
  // live reorders wait: at most one every 4 s, and none while the pointer or focus is in the rail
  if (!force && !fresh && (S.railHold || performance.now() - S.railOrderAt < 4000)) return;
  applyRailOrder(want, dom.length > 0 && (force || settings.motion === 'full'));
  S.railMode = settings.railSort; S.railForce = false;
}
// FLIP: read every card, move the nodes, read again, then slide each from where it was
function applyRailOrder(keys, animate) {
  const listEl = $('railList');
  animate = animate && settings.motion !== 'off' && !document.hidden;
  const first = new Map();
  if (animate) for (const b of listEl.children) first.set(b.dataset.key, b.getBoundingClientRect());
  const focused = document.activeElement;
  keys.forEach((k, i) => { const b = railCards.get(k); if (listEl.children[i] !== b) listEl.insertBefore(b, listEl.children[i] || null); });
  if (focused && focused !== document.activeElement && listEl.contains(focused)) focused.focus();
  S.railShown = keys; S.railOrderAt = performance.now();
  if (!animate) return;
  const last = keys.map(k => [railCards.get(k), railCards.get(k).getBoundingClientRect(), first.get(k)]);
  const moved = [];
  for (const [b, l, f] of last) {
    if (!f) { b.classList.add('enter'); setTimeout(() => b.classList.remove('enter'), 250); continue; }
    const dx = f.left - l.left, dy = f.top - l.top;
    if (dx || dy) { b.style.transition = 'none'; b.style.translate = `${dx}px ${dy}px`; moved.push(b); }
  }
  if (!moved.length) return;
  void listEl.offsetHeight;
  const ms = settings.motion === 'full' ? 260 : 0;
  for (const b of moved) { b.style.transition = ms ? `translate ${ms}ms ${RAIL_EASE}` : 'none'; b.style.translate = ''; }
  setTimeout(() => moved.forEach(b => { b.style.transition = ''; }), ms + 50);
}
const railHold = on => {
  S.railHold = on;
  clearTimeout(S.railHoldTimer);
  if (!on) S.railHoldTimer = setTimeout(() => S.model && renderRail(S.model), 600);
};
$('rail').addEventListener('pointerenter', () => railHold(true));
$('rail').addEventListener('pointerleave', () => railHold($('rail').contains(document.activeElement)));
$('rail').addEventListener('focusin', () => railHold(true));
$('rail').addEventListener('focusout', e => { if (!$('rail').contains(e.relatedTarget)) railHold($('rail').matches(':hover')); });

$('unseenBtn').addEventListener('click', () => {
  settings.hideQuiet = !settings.hideQuiet; saveSettings();
  S.railForce = true; hideTip(); renderRail(S.model);
});
$('railList').addEventListener('click', e => {
  const b = e.target.closest('.sess'); if (!b) return;
  selectSession(b.dataset.sid);
});

// ---- rail: drag to reorder (Custom only); the DOM stays put until the drop, the other cards slide aside ----
let railPress = null;
const railAxis = () => { const cs = getComputedStyle($('railList')); return cs.display.includes('flex') && cs.flexDirection === 'row' ? 'x' : 'y'; };   // the strip under 1100 px
const railTr = (axis, v) => v ? (axis === 'y' ? `0 ${v}px` : `${v}px 0`) : '';
$('railList').addEventListener('pointerdown', ev => {
  if (settings.railSort !== 'custom' || ev.button !== 0 || ev.pointerType === 'touch') return;
  const b = ev.target.closest('.sess');
  if (b) railPress = { b, id: ev.pointerId, x: ev.clientX, y: ev.clientY };
});
addEventListener('pointermove', ev => {
  if (S.railDrag) { S.railDrag.last = ev; railDragMove(); return; }
  if (railPress && ev.pointerId === railPress.id && Math.hypot(ev.clientX - railPress.x, ev.clientY - railPress.y) > 5) railDragStart(ev);
});
addEventListener('pointerup', () => { railPress = null; if (S.railDrag) railDragEnd(true); });
addEventListener('pointercancel', () => { railPress = null; if (S.railDrag) railDragEnd(false); });
addEventListener('blur', () => { if (S.railDrag) railDragEnd(false); });

function railDragStart(ev) {
  const b = railPress.b; railPress = null;
  const listEl = $('railList'), sc = $('rail'), axis = railAxis();
  const cards = [...listEl.children], from = cards.indexOf(b);
  const lo = axis === 'y' ? 'top' : 'left', hi = axis === 'y' ? 'bottom' : 'right';
  const scroll = () => axis === 'y' ? sc.scrollTop : sc.scrollLeft;
  const rects = cards.map(c => c.getBoundingClientRect());
  const s0 = scroll();
  const lows = rects.map(r => r[lo] + s0), highs = rects.map(r => r[hi] + s0);   // in content coordinates
  const gap = cards.length > 1 ? (from + 1 < cards.length ? lows[from + 1] - highs[from] : lows[from] - highs[from - 1]) : 0;
  const step = highs[from] - lows[from] + gap;
  S.railDrag = { b, cards, from, to: from, axis, lows, highs, step, start: axis === 'y' ? ev.clientY : ev.clientX, s0, scroll, last: ev, v: 0 };
  hideTip(); document.body.classList.add('sorting');
  const full = settings.motion === 'full';
  b.style.transition = full ? 'scale .15s, box-shadow .15s' : 'none';
  b.classList.add('lifted');
  for (const c of cards) if (c !== b) c.style.transition = full ? `translate 200ms ${RAIL_EASE}` : 'none';
  railDragMove();
}
function railDragMove() {
  const d = S.railDrag, sc = $('rail');
  const pos = d.axis === 'y' ? d.last.clientY : d.last.clientX;
  const n = d.cards.length, half = (d.highs[d.from] - d.lows[d.from]) / 2;
  let delta = pos - d.start + d.scroll() - d.s0;
  delta = Math.max(d.lows[0] - d.lows[d.from] - half, Math.min(d.highs[n - 1] - d.highs[d.from] + half, delta));
  d.b.style.translate = railTr(d.axis, delta);
  const mid = (d.lows[d.from] + d.highs[d.from]) / 2 + delta;
  let to = 0;
  for (let i = 0; i < n; i++) if (i !== d.from && (d.lows[i] + d.highs[i]) / 2 < mid) to++;
  if (to !== d.to) {
    d.to = to;
    d.cards.forEach((c, i) => {
      if (i === d.from) return;
      const shift = d.from < i && i <= to ? -d.step : to <= i && i < d.from ? d.step : 0;
      c.style.translate = railTr(d.axis, shift);
    });
  }
  // autoscroll near the ends (below the sticky header), faster the deeper in
  const r = sc.getBoundingClientRect(), head = d.axis === 'y' ? sc.querySelector('.rail-h').getBoundingClientRect().height : sc.querySelector('.rail-h').getBoundingClientRect().width;
  const a = (d.axis === 'y' ? r.top : r.left) + head, z = d.axis === 'y' ? r.bottom : r.right;
  d.v = pos < a + 32 ? -Math.min(12, (a + 32 - pos) / 32 * 12) : pos > z - 32 ? Math.min(12, (pos - z + 32) / 32 * 12) : 0;
  if (d.v && !d.raf) d.raf = requestAnimationFrame(function tick() {
    d.raf = 0;
    if (S.railDrag !== d || !d.v) return;
    if (d.axis === 'y') sc.scrollTop += d.v; else sc.scrollLeft += d.v;
    railDragMove();
  });
}
function railDragEnd(commit) {
  const d = S.railDrag; if (!d || d.ending) return;
  d.ending = true; d.v = 0;
  const to = commit ? d.to : d.from;
  const slot = to > d.from ? d.highs[to] - d.highs[d.from] : d.lows[to] - d.lows[d.from];
  const ms = settings.motion === 'full' ? 180 : 0;
  d.b.style.transition = ms ? `translate ${ms}ms ${RAIL_EASE}, scale ${ms}ms, box-shadow ${ms}ms` : 'none';
  d.b.style.translate = railTr(d.axis, slot);
  d.b.classList.remove('lifted');
  if (!commit) for (const c of d.cards) if (c !== d.b) c.style.translate = '';
  // the click that follows the drop must not select the card
  const eat = e => { e.stopPropagation(); e.preventDefault(); };
  addEventListener('click', eat, true); setTimeout(() => removeEventListener('click', eat, true), 0);
  setTimeout(() => {   // not transitionend: with motion off it never fires
    const listEl = $('railList');
    for (const c of d.cards) { c.style.transition = 'none'; c.style.translate = ''; }
    if (to !== d.from) {
      const rest = d.cards.filter(c => c !== d.b);
      listEl.insertBefore(d.b, rest[to] || null);
    }
    void listEl.offsetHeight;
    for (const c of d.cards) c.style.transition = '';
    document.body.classList.remove('sorting');
    S.railDrag = null;
    if (commit && to !== d.from) {
      const keys = [...listEl.children].map(c => c.dataset.key);
      saveCustom(keys); S.railShown = keys; S.railOrderAt = performance.now();
      railSay(d.b, to, keys.length);
    }
    if (S.railDirty) { S.railDirty = false; renderRail(S.model); }
  }, ms ? ms + 50 : 0);
}
function railSay(b, i, n) { setT($('railLive'), `${b.querySelector('.nm')?.textContent || 'session'} moved to ${i + 1} of ${n}`); }

// keyboard: arrows move the focus; in Custom, Alt+arrows move the card (Alt+Shift: to the end)
$('railList').addEventListener('keydown', e => {
  const b = e.target.closest('.sess'); if (!b) return;
  const back = e.key === 'ArrowUp' || e.key === 'ArrowLeft', fwd = e.key === 'ArrowDown' || e.key === 'ArrowRight';
  const ends = e.altKey && (e.key === 'Home' || e.key === 'End');
  if (!back && !fwd && !ends) return;
  e.preventDefault();
  const cards = [...$('railList').children], i = cards.indexOf(b);
  if (!e.altKey) { (cards[i + (fwd ? 1 : -1)] || b).focus(); return; }
  if (settings.railSort !== 'custom') { showTip(b, 'Switch to Custom order to reorder'); setTimeout(hideTip, 1500); return; }
  let j = ends ? (e.key === 'Home' ? 0 : cards.length - 1) : e.shiftKey ? (back ? 0 : cards.length - 1) : i + (back ? -1 : 1);
  j = Math.max(0, Math.min(cards.length - 1, j));
  if (j === i) return;
  const keys = cards.map(c => c.dataset.key);
  keys.splice(j, 0, keys.splice(i, 1)[0]);
  saveCustom(keys);
  applyRailOrder(keys, true);
  b.focus(); railSay(b, j, keys.length);
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && S.railDrag) { e.stopImmediatePropagation(); railDragEnd(false); } }, true);
function selectSession(sid) {
  if (sid === S.sid) return;
  S.sid = sid; store.set('ccprobe.sid', sid); S.sel = 'lead'; S.tab = null; S.tabWas = null; S.userPanned = false; S.expandFinished = false;   // a session opens on its first tab
  clearGraph(); render();
}

// ---- hiding agents by hand: until they write anything new, then they come back by themselves ----
const BUSY = ['running', 'thinking', 'polling'];
// what "Clear N done" may hide: not the lead, nor an agent at work; a paused one (or one waiting for the window) still
// has its task in hand
const canHide = n => n && n.id !== 'lead' && n.role !== 'lead' && !BUSY.includes(n.state?.key) && !isParked(n);
// done means finished (its work handed back, or an earlier agent of a reused name) or dead; idle and parked agents are not done
const isDone = a => a.finished || a.state.key === 'dead';
function isHidden(a) {
  const t = hidden[a.id];
  if (t == null) return false;
  if ((a.last_ts || 0) > t) { delete hidden[a.id]; store.set('ccprobe.hidden', hidden); return false; }   // at work again
  return true;
}
// "Auto-hide done agents": Clear done by itself, for an agent done a minute (the one selected stays); once per finish,
// so one brought back with "N hidden · show" stays until it works and is done again
let autoHid = store.get('ccprobe.autoHid', {});        // agent id -> [its last_ts, when] it hid by itself
function autoHide(s, now) {
  if (!settings.autoHide) return;
  let n = 0;
  for (const a of s.agents || []) {
    if (a.id === S.sel || a.id in hidden || !canHide(a) || !isDone(a) || now - (a.state.since || now) < 60 || autoHid[a.id]?.[0] === (a.last_ts || 0)) continue;
    hidden[a.id] = now; autoHid[a.id] = [a.last_ts || 0, now]; n++;
  }
  if (!n) return;
  for (const k in autoHid) if (!Array.isArray(autoHid[k]) || autoHid[k][1] < now - 86400) delete autoHid[k];
  store.set('ccprobe.hidden', hidden); store.set('ccprobe.autoHid', autoHid);
}
function hideAgents(ids) {
  if (!ids.length || !S.model) return;
  const now = S.model.now;
  for (const k in hidden) if (hidden[k] < now - 86400) delete hidden[k];   // long gone from the model's window
  for (const id of ids) hidden[id] = now;
  store.set('ccprobe.hidden', hidden);
  if (ids.includes(S.sel)) S.sel = 'lead';
  hideTip(); render();
}
function unhideAgents(ids) {
  let n = 0;
  for (const id of ids) if (id in hidden) { delete hidden[id]; n++; }
  if (n) store.set('ccprobe.hidden', hidden);
  return n;
}

// ---- graph: nodes ----
function buildNodes(s) {
  const now = S.model.now;
  const lead = s.lead || {};
  const nodes = [{
    id: 'lead', role: 'lead', label: s.project, sub: clip(s.title || s.name || '', 26), state: lead.state || { key: 'unknown', label: '?' },
    ctx: lead.ctx, ctx_max: lead.ctx_max, said: lead.said, recent: lead.recent || [], last_ts: lead.last_ts, model: lead.model,
  }];
  const rowOf = rowIndex(s);
  const wq = s.wts && !s.wts.error ? s.wts : null;
  nodes[0].holds = heldBy(wq, 'lead');
  autoHide(s, now);
  for (const a of s.agents || []) {
    if (isHidden(a) || a.finished && !settings.showFinished) continue;
    const row = a.task != null ? rowOf.get(a.task) : null;
    nodes.push(Object.assign({}, a, {
      sub: clip(a.task_title || a.desc || '', 26), rowKind: row ? waitsQueued(row) ? 'queued' : row.kind : null, holds: heldBy(wq, a.id),
      collapsed: a.finished && now - (a.state.since || now) > 240 && !S.expandFinished,
    }));
  }
  return nodes;
}
// a row shown as waiting only for the task its State names ("queued: after 542 is done"): nobody put it on hold, so its
// agent keeps its own mark (wts.py's waits_queued)
const waitsQueued = r => r.kind === 'parked' && /^[\s⏳*`]*queued\b/i.test(r.state || '');
function rowIndex(s) {
  const m = new Map();
  const w = s.wts;
  if (w && w.groups) for (const g in w.groups) for (const r of w.groups[g]) m.set(r.n, Object.assign({ group: g }, r));
  return m;
}
// held: paused or on hold, by you or its row (not one waiting for the window: that one wants to go on). Its lines do not
// flow (the user, 2026-11-29: "when I hex is paused, lines related to it should be no animation"): the PAUSE message
// just sent along each one made them all run for minutes while nothing moved
const isHeld = n => n.state.key === 'parked' || (n.rowKind === 'paused' || n.rowKind === 'parked') && !['running', 'thinking', 'polling'].includes(n.state.key);
const isParked = n => n.state.key === 'waiting_window' || n.state.key === 'parked' || (n.rowKind === 'paused' || n.rowKind === 'parked') && !['running', 'thinking', 'polling'].includes(n.state.key);
const radius = n => {
  const c = settings.compact;
  return n.role === 'lead' ? (c ? 40 : 52) : TASKROLES.includes(n.role) ? (c ? 32 : 42) : (n.finished ? 22 : c ? 22 : 30);
};

// ---- layout: rows by role (lead · agents · helpers · finished · shelf), every agent in a sticky column ----
// Known methods, kept simple: a layered (Sugiyama-style) drawing whose order within a row is chosen to cut crossings,
// made incremental the way DynaDAG and yFiles' incremental mode are: what is on screen keeps its place, newcomers go
// into the gap that suits them best, and a freed place stays free for a while. Tidying (closing gaps, swapping
// neighbours to remove crossings) happens only at a quiet moment, or when you press Tidy.
const LEAD_X = 550, COLW = 240, Y_AGENTS = 420, ROW_GAP = 270, QUIET_MS = 120000, REORDER_MS = 300000;
// columns −MAXC…MAXC: 5, 7 or 9, per session, whichever draws the graph biggest in the space it has (cols)
const MAXC_MIN = 2, MAXC_MAX = 4;
let MAXC = MAXC_MIN;
// how long a place stays free after its agent went: 2 minutes, or 5 for a place with an heir (the HP worker's, a reused
// name's), so the next worker still lands where the last one was
const GHOST_MS = 120000, HEIR_MS = 300000;
const heirKey = k => k === 'worker' || k.startsWith('worker:') || k.startsWith('name:');
// rows: the lead 0; then one grid of rows 1, 1.1, 1.2 … (five slots each, columns −2…2) at fixed heights, shared by
// agents and helpers (a helper's place is under its anchor, one row down); finished 3; the shelf 4. Because every row
// has a fixed height, a new row never pushes anything.
const BAND = { lead: 0, agents: 1, finished: 3, shelf: 4 };
S.mem = new Map();   // session id -> { agents: Map(key -> {sub, col, seen}), sig, since, lastReorder }
// the place belongs to a line of succession: the HP worker's place passes to the next hp<N>, a name's to its successor
// (one per running HP task, so two at once keep their own places)
const lineage = n => n.role === 'worker' ? 'worker:' + (n.task ?? n.id) : n.name ? 'name:' + n.name : n.id;
const slotKey = (sub, col) => sub + ':' + col;
function memFor(sid) {
  let m = S.mem.get(sid);
  if (!m) {
    m = { agents: new Map(), sig: '', since: performance.now(), lastReorder: 0, tidyOnce: true };   // a page load tidies each session once, when first drawn
    const saved = store.get('ccprobe.layout', {})[sid];   // a reload keeps the places
    if (saved) for (const [k, sub, col] of saved.agents || []) if (Math.abs(col) <= MAXC_MAX) m.agents.set(k, { sub, col, seen: performance.now() });
    if (saved?.maxc) m.maxc = saved.maxc;
    S.mem.set(sid, m);
  }
  return m;
}
function saveMem(sid, m) {
  const all = store.get('ccprobe.layout', {});
  all[sid] = { agents: [...m.agents].map(([k, e]) => [k, e.sub, e.col]), maxc: m.maxc, t: Date.now() };
  for (const k of Object.keys(all)) if (Date.now() - (all[k].t || 0) > 7 * 86400e3) delete all[k];
  store.set('ccprobe.layout', all);
}
// which lines count for the layout (and are drawn without a selection): see edgeShow
function layoutEdges(s, now, born) {
  return (s.edges || []).filter(e => edgeShow(e, now, born, null).show).map(e => [e.from, e.to]);
}
// lines that say something: tasks, recent messages, one agent spawning another, a newborn's spawn (2 min), and the
// lines the server keeps (a current worker's line from the lead, a helper's to the worker of its task); the rest only
// for the selected agent
function edgeShow(e, now, born, sel, all = false) {   // all: the "Show all relationships" setting
  const age = now - (e.last || 0), talked = e.last > 0 && age < 600;
  const mine = !!sel && sel !== 'lead' && (e.from === sel || e.to === sel);
  const kind = e.kind === 'spawn' && talked ? 'msg' : e.kind;
  let show = e.kind === 'task' || talked || e.keep || (e.kind === 'spawn' && e.from !== 'lead') || (e.kind === 'spawn' && now - (born.get(e.to) || 0) < 120);
  if (!show && (mine || all)) show = true;
  return { show, kind, faint: kind === 'msg' && !e.hot, dim: !!sel && sel !== 'lead' && !mine };
}
// line crossings with rows and columns: two lines between the same pair of rows cross when their ends swap order;
// two dips under one row cross when they interleave
function crossings(E, at) {
  let n = 0;
  for (let i = 0; i < E.length; i++) {
    let p = at(E[i][0]), q = at(E[i][1]); if (!p || !q) continue;
    if (p.row > q.row) [p, q] = [q, p];
    for (let j = i + 1; j < E.length; j++) {
      if (E[j][0] === E[i][0] || E[j][0] === E[i][1] || E[j][1] === E[i][0] || E[j][1] === E[i][1]) continue;
      let r = at(E[j][0]), t = at(E[j][1]); if (!r || !t) continue;
      if (r.row > t.row) [r, t] = [t, r];
      if (p.row === q.row && r.row === t.row && p.row === r.row) {
        const a = Math.min(p.col, q.col), b = Math.max(p.col, q.col), c = Math.min(r.col, t.col), d = Math.max(r.col, t.col);
        if ((a < c && c < b && b < d) || (c < a && a < d && d < b)) n++;
      } else if (p.row === r.row && q.row === t.row && p.row !== q.row && (p.col - r.col) * (q.col - t.col) < 0) n++;
    }
  }
  return n;
}
// the grid: remembered slots first; then each newcomer takes the free slot that costs least (distance from the slot it
// wants, 5 per row away from the row it wants, plus 2 per crossing it adds, plus .3 per column the row's middle moves
// off the lead; on a tie the worker goes left, others right); the slots of agents that left stay reserved for GHOST_MS
// (HEIR_MS when a successor may come)
function placeRow(rm, members, want, E, at, now, slots, isHelper) {   // fills `slots` (id -> {sub, col}), which `at` reads
  const keyOf = new Map();
  for (const n of members.slice().sort((a, b) => (b.born || 0) - (a.born || 0))) {   // the newest of a line inherits
    const k = lineage(n);
    keyOf.set(n.id, [...keyOf.values()].includes(k) ? n.id : k);
  }
  const present = new Set(keyOf.values());
  for (const [k, e] of rm) if (!present.has(k) && now - e.seen > (heirKey(k) ? HEIR_MS : GHOST_MS)) rm.delete(k);
  const used = new Set();
  for (const n of members) {
    const e = rm.get(keyOf.get(n.id));
    if (e && !used.has(slotKey(e.sub, e.col))) { slots.set(n.id, { sub: e.sub, col: e.col }); used.add(slotKey(e.sub, e.col)); }
  }
  // a new HP worker (a new task's) takes the place of the worker that went last, so the next one lands where it was
  for (const n of members) {
    const k = keyOf.get(n.id);
    if (slots.has(n.id) || !k.startsWith('worker') || rm.has(k)) continue;
    const [gk, ge] = [...rm].filter(([x]) => x.startsWith('worker') && !present.has(x)).sort((a, b) => b[1].seen - a[1].seen)[0] || [];
    if (gk && !used.has(slotKey(ge.sub, ge.col))) { rm.delete(gk); slots.set(n.id, { sub: ge.sub, col: ge.col }); used.add(slotKey(ge.sub, ge.col)); }
  }
  const ghosts = [...rm].filter(([k]) => !present.has(k)).map(([, e]) => slotKey(e.sub, e.col));
  let fresh = members.filter(n => !slots.has(n.id));
  if (!slots.size && !ghosts.length) {
    // nothing remembered (first sight): the agents in role order, in full rows centred under the lead
    const rank = { worker: 0, mp: 1, lp: 2, ag: 3, helper: 4 };
    const first = fresh.filter(n => !isHelper(n)).sort((a, b) => (rank[a.role] ?? 4) - (rank[b.role] ?? 4) || (a.task || 0) - (b.task || 0) || (a.born || 0) - (b.born || 0));
    first.forEach((n, i) => slots.set(n.id, flowSlot(i, first.length)));
    fresh = fresh.filter(n => !slots.has(n.id));
  }
  // the place right under an agent that a helper serves is that helper's seat (the advisor ↔ task pair reads top to
  // bottom, the user, 2026-11-13: "put adv320 under hp320, they have direct relationship"): the helper takes it when it
  // is free, and nobody else takes it, the agents placed before their helpers included
  const byId = new Map(members.map(m => [m.id, m]));
  const seatOf = m => isHelper(m) && !isHelper(byId.get(m.anchor)) && slots.has(m.anchor)
    ? { sub: slots.get(m.anchor).sub + 1, col: slots.get(m.anchor).col } : null;
  for (const n of fresh.sort((a, b) => (isHelper(a) - isHelper(b)) || (a.born || 0) - (b.born || 0))) {   // helpers after their anchors
    const busy = new Set([...[...slots.values()].map(v => slotKey(v.sub, v.col)), ...ghosts]);
    const mine = seatOf(n);
    if (mine && !busy.has(slotKey(mine.sub, mine.col))) { slots.set(n.id, mine); continue; }
    for (const m of members) { const s = m !== n && seatOf(m); if (s) busy.add(slotKey(s.sub, s.col)); }
    const maxSub = Math.max(0, ...[...slots.values()].map(v => v.sub), ...ghosts.map(g => +g.split(':')[0]));
    const w = want(n, slots), side = n.role === 'worker' ? .001 : -.001;
    const rowSum = sub => members.reduce((a, m) => { const v = slots.get(m.id); return a + (m !== n && !isHelper(m) && v?.sub === sub ? v.col : 0); }, 0);   // agents only, as compactRow
    let best = null;
    for (let sub = 0; sub <= Math.max(maxSub, w.sub) + 1; sub++) for (let col = -MAXC; col <= MAXC; col++) {
      if (busy.has(slotKey(sub, col))) continue;
      slots.set(n.id, { sub, col });
      const cost = Math.abs(col - w.col) + 5 * Math.abs(sub - w.sub) + 2 * crossings(E, at) + .3 * Math.abs(rowSum(sub) + col)
        + .01 * Math.abs(col) + side * col;
      if (!best || cost < best.cost) best = { sub, col, cost };
    }
    slots.set(n.id, { sub: best.sub, col: best.col });
  }
  for (const n of members) { const v = slots.get(n.id); rm.set(keyOf.get(n.id), { sub: v.sub, col: v.col, seen: now }); }
  return { keyOf, ghosts: ghosts.length };
}
// the i-th of n agents flowed into full rows of 2·MAXC+1, each row centred under the lead (an even one split about it,
// as compactRow leaves it)
function flowSlot(i, n) {
  const per = 2 * MAXC + 1, sub = Math.floor(i / per), inRow = Math.min(per, n - sub * per), j = i % per, half = inRow / 2;
  return { sub, col: inRow % 2 ? j - (inRow - 1) / 2 : j < half ? j - half : j - half + 1 };
}
// how many columns: the count that lets Fit draw the graph biggest (it never zooms past 1:1), the more on a near tie
// (within 4%): a wide window takes many agents side by side instead of stacking rows that shrink everything.
function bestMaxc(agents, helpers, fin) {
  const svg = $('graph'), W = svg?.clientWidth, H = svg?.clientHeight;
  if (!W || !H) return MAXC;
  const k = [];
  for (let c = MAXC_MIN; c <= MAXC_MAX; c++) {
    const per = 2 * c + 1, rows = Math.max(1, Math.ceil(agents / per)) + (helpers ? 1 : 0);
    const w = Math.max((Math.min(agents, per) - 1) * COLW + 2 * LABEL_W, 1000) + 100;
    const h = Y_AGENTS + (rows - 1) * ROW_GAP + 260 + (fin ? 230 : 0) + 130;
    k[c] = Math.min(1, W / w, H / h);
  }
  const top = Math.max(...k.filter(Boolean));
  for (let c = MAXC_MAX; c > MAXC_MIN; c--) if (k[c] >= .96 * top) return c;
  return MAXC_MIN;
}
// close the gaps within each row, toward the one nearest the centre (nobody changes rows or order); then slide the row
// so it sits under the lead (its ends at most half a column off centre). An even row splits evenly about the lead
// instead (−1 1, −2 −1 1 2), a V under it, when none of those places is held. `fixed` slots (helpers under their
// anchors) stay where they are and are stepped over. dry: only say whether anything would move.
function compactRow(rm, keys, fixed = [], dry = false) {
  const rows = new Map(), held = new Set(fixed.map(e => slotKey(e.sub, e.col)));
  for (const k of keys) { const e = rm.get(k); if (!rows.has(e.sub)) rows.set(e.sub, []); rows.get(e.sub).push(dry ? { col: e.col } : e); }
  let moved = 0;
  for (const [sub, items] of rows) {
    items.sort((a, b) => a.col - b.col);
    const pivot = items.reduce((b, it, i) => Math.abs(it.col) < Math.abs(items[b].col) ? i : b, 0);
    const free = c => !held.has(slotKey(sub, c)) && Math.abs(c) <= MAXC;
    const was = items.map(it => it.col), cols = was.slice();
    // the one nearest the centre stays, unless it sits on a held place (a helper's seat): then the nearest free one
    for (let d = 1; !free(cols[pivot]) && d <= 2 * MAXC; d++) {
      const c0 = was[pivot], to = [c0 - Math.sign(c0 || 1) * d, c0 + Math.sign(c0 || 1) * d].find(free);
      if (to !== undefined) cols[pivot] = to;
    }
    let c = cols[pivot];
    for (let i = pivot + 1; i < items.length; i++) { c++; while (!free(c) && c < MAXC) c++; cols[i] = c; }
    c = cols[pivot];
    for (let i = pivot - 1; i >= 0; i--) { c--; while (!free(c) && c > -MAXC) c--; cols[i] = c; }
    if (!cols.every(free)) cols.splice(0, cols.length, ...was);   // held places in the way: leave the row as it is
    const n = items.length, half = n / 2, split = cols.map((_, i) => i < half ? i - half : i - half + 1);
    if (n % 2 === 0 && n <= 2 * MAXC && split.every(free)) cols.splice(0, n, ...split);
    // else the smallest slide that centres the row, if every place it lands on is free
    const off = cols[0] + cols[cols.length - 1];
    if (Math.abs(off) > 1) for (const d of [-Math.trunc(off / 2), -Math.trunc(off / 2) - Math.sign(off)]) {
      if (Math.abs(off + 2 * d) <= 1 && cols.every(x => free(x + d))) { cols.forEach((x, i) => cols[i] = x + d); break; }
    }
    items.forEach((it, i) => { if (cols[i] !== was[i]) { moved++; if (!dry) it.col = cols[i]; } });
  }
  return moved;
}
// swap neighbours within a row while that removes crossings; returns how many it removed
function untangleRow(rm, keyOf, members, E, at) {
  let removed = 0;
  for (let pass = 0; pass < 8; pass++) {
    const order = members.map(n => rm.get(keyOf.get(n.id))).sort((a, b) => a.sub - b.sub || a.col - b.col);
    let better = false;
    for (let i = 0; i + 1 < order.length; i++) {
      const A = order[i], B = order[i + 1];
      if (A.sub !== B.sub) continue;
      const before = crossings(E, at);
      [A.col, B.col] = [B.col, A.col];
      const after = crossings(E, at);
      if (after < before) { removed += before - after; better = true; } else [A.col, B.col] = [B.col, A.col];
    }
    if (!better) break;
  }
  return removed;
}

function layout(nodes, s) {
  const now = performance.now(), mem = memFor(s.id);
  const pos = new Map(), vis = nodes.filter(n => !n.collapsed);
  pos.set('lead', { x: LEAD_X, y: 110, r: radius(vis[0]) });
  const agents = vis.slice(1), fin = agents.filter(n => n.finished), live = agents.filter(n => !n.finished);
  const liveIds = new Set(live.map(n => n.id));
  // a helper that serves another agent on screen wants the slot under it
  const isHelper = n => n.role === 'helper' && n.anchor && n.anchor !== 'lead' && n.anchor !== n.id && liveIds.has(n.anchor);
  const born = new Map(agents.map(n => [n.id, n.born || 0]));
  const E = layoutEdges(s, S.model.now, born);
  const slot = new Map();
  const at = id => id === 'lead' ? { row: 0, col: 0 } : slot.has(id) ? { row: 1 + slot.get(id).sub / 10, col: slot.get(id).col } : null;
  const nbrs = id => E.filter(e => e[0] === id || e[1] === id).map(e => e[0] === id ? e[1] : e[0]);
  // where a newcomer wants to be: a helper under its anchor; an agent among those it talks to (the lead counts as the
  // middle of the top row), else the middle of the top row
  const want = (n, slots) => {
    if (isHelper(n) && slots.has(n.anchor)) return { sub: slots.get(n.anchor).sub + 1, col: slots.get(n.anchor).col };
    const near = nbrs(n.id).map(x => x === 'lead' ? { sub: 0, col: 0 } : slots.get(x)).filter(Boolean);
    if (near.length) return { sub: Math.min(...near.map(v => v.sub)), col: near.reduce((a, v) => a + v.col, 0) / near.length };
    return { sub: 0, col: 0 };
  };
  // quiet-time upkeep: once nothing has come or gone for QUIET_MS, close the gaps within rows (stepping around places
  // still held for an agent that went), put a helper left away from the agent it serves back under it, and, rarely,
  // swap neighbours that remove 2+ crossings; once, until the arrangement changes (see upSig). Tidy does it all now,
  // held places included.
  const sig = live.map(n => n.id).sort().join();
  if (sig !== mem.sig) { mem.sig = sig; mem.since = now; }
  const quiet = now - mem.since > QUIET_MS, tidy = S.tidyNow || mem.tidyOnce;
  S.tidyNow = mem.tidyOnce = false;   // asked once, done once (never left set if anything below fails)
  // the column count suits the window and the number of agents; it is set at first sight and changes only at a quiet
  // moment or on Tidy, when the agents flow into the new rows
  const nAgents = live.filter(n => !isHelper(n)).length, maxc = bestMaxc(nAgents, live.length - nAgents, fin.length);
  const recount = mem.maxc !== undefined && maxc !== mem.maxc && (quiet || tidy);
  if (mem.maxc === undefined || recount) mem.maxc = maxc;
  MAXC = mem.maxc;
  const g = placeRow(mem.agents, live, want, E, at, now, slot, isHelper);
  const reserved = () => [...mem.agents.keys()].filter(k => ![...g.keyOf.values()].includes(k));
  // the quiet-time upkeep runs once for each arrangement it is given (who is on screen, whom each helper serves, the
  // column count, the places still held for agents that went), not on every tick. Its steps need not undo each other
  // exactly, and they did not: fourteen agents, four of them with a helper's seat in the row below, flowed into two
  // full rows, the agents on the seats made way into a third, and that third row asked for the flow again, so two
  // agents swapped places on every tick for as long as the session stayed quiet (the user, 2026-11-15: "a couple of
  // the agent keep on shuffling around with animation without stop"). Now nothing moves until one of those changes,
  // or Tidy is pressed.
  const upSig = () => JSON.stringify([live.map(n => n.id + (isHelper(n) ? '>' + n.anchor : '')).sort(), mem.maxc, maxc, reserved().sort()]);
  const upkeep = quiet && mem.upSig !== upSig();
  const sync = () => { for (const n of live) { const e = mem.agents.get(g.keyOf.get(n.id)); if (e) slot.set(n.id, { sub: e.sub, col: e.col }); } };   // helpers being re-placed have none yet
  // a helper sits under a regular agent (helpers anchored to helpers keep their own place)
  const byId = new Map(live.map(n => [n.id, n]));
  const underAgent = n => isHelper(n) && !isHelper(byId.get(n.anchor));
  const agentKeys = live.filter(n => !isHelper(n)).map(n => g.keyOf.get(n.id));
  const helperSlots = () => live.filter(isHelper).map(n => mem.agents.get(g.keyOf.get(n.id))).filter(Boolean);
  // the seats: the place under each agent that a helper serves (see placeRow), held when the rows close up
  const seats = () => {
    const out = new Map();
    for (const n of live) if (underAgent(n) && slot.has(n.anchor)) { const a = slot.get(n.anchor); out.set(slotKey(a.sub + 1, a.col), { sub: a.sub + 1, col: a.col }); }
    return [...out.values()];
  };
  // a helper is astray off its seat; beside it (a column off) is fine only while another helper of that agent has it
  const isAstray = n => {
    if (!underAgent(n) || !slot.has(n.anchor) || !slot.has(n.id)) return false;
    const a = slot.get(n.anchor), v = slot.get(n.id);
    if (v.sub !== a.sub + 1 || Math.abs(v.col - a.col) > 1) return true;
    return v.col !== a.col && !live.some(m => m !== n && m.anchor === n.anchor && slot.get(m.id)?.sub === a.sub + 1 && slot.get(m.id)?.col === a.col);
  };
  // the pairs, on Tidy and when the rows flow (the helpers serving an agent lifted first): the agents close up around
  // the seats (twice: a row that closed up moves the seats under it), one still on a seat makes way, then each helper
  // takes its seat
  const settle = () => {
    for (let i = 0; i < 2; i++) { compactRow(mem.agents, agentKeys, [...helperSlots(), ...seats()]); sync(); }
    const taken = new Set(seats().map(e => slotKey(e.sub, e.col)));
    for (const n of live) {
      const v = !isHelper(n) && slot.get(n.id);
      if (v && taken.has(slotKey(v.sub, v.col))) { mem.agents.delete(g.keyOf.get(n.id)); slot.delete(n.id); }
    }
    placeRow(mem.agents, live, want, E, at, now, slot, isHelper); sync();
  };
  // the agents spread over more rows than they fill (the top row freed up after they came), or the column count
  // changed: they flow, in reading order, into full rows centred under the lead, and the helpers go back under them
  const rowsOf = keys => new Set(keys.map(k => mem.agents.get(k)?.sub)).size;
  let vain = false;
  if (recount || ((upkeep || tidy) && rowsOf(agentKeys) > Math.ceil(agentKeys.length / (2 * MAXC + 1)))) {
    const rows0 = rowsOf(agentKeys), was = [...mem.agents].map(([k, e]) => [k, { ...e }]);
    for (const k of reserved()) mem.agents.delete(k);
    const order = agentKeys.map(k => mem.agents.get(k)).sort((a, b) => a.sub - b.sub || a.col - b.col);
    order.forEach((e, i) => Object.assign(e, flowSlot(i, order.length)));
    for (const n of live.filter(isHelper)) { mem.agents.delete(g.keyOf.get(n.id)); slot.delete(n.id); }
    sync(); settle();
    // a flow that saves no row moves everyone for nothing (the agents on the seats make way into a new row again):
    // all back as it was
    if (!recount && rowsOf(agentKeys) >= rows0) { mem.agents = new Map(was); slot.clear(); sync(); vain = true; }
  }
  if (tidy) {
    for (const k of reserved()) mem.agents.delete(k);
    // the agents close up first; then the helpers that serve one go back under it
    const hs = live.filter(underAgent);
    for (const n of hs) { mem.agents.delete(g.keyOf.get(n.id)); slot.delete(n.id); }
    settle();
  } else if (upkeep) {
    // the helpers under an agent that slid along slide with it, when their own row has room
    const was = live.filter(underAgent).map(n => [n, slot.get(n.anchor)?.col]);
    compactRow(mem.agents, agentKeys, [...helperSlots(), ...seats(), ...reserved().map(k => mem.agents.get(k))]); sync();
    const moves = was.map(([n, c0]) => [mem.agents.get(g.keyOf.get(n.id)), (slot.get(n.anchor)?.col ?? c0) - c0]).filter(([e, d]) => e && d);
    for (const [e, d] of moves.sort((p, q) => q[0].col * Math.sign(q[1]) - p[0].col * Math.sign(p[1]))) {
      const col = e.col + d;
      if (Math.abs(col) <= MAXC && ![...mem.agents.values()].some(o => o !== e && o.sub === e.sub && o.col === col)) e.col = col;
    }
    sync();
    // a stray helper goes back under its agent, one at a time, and only when a place there is free (else it stays put);
    // like the rest of the upkeep, tried once for each arrangement, so a helper that cannot get there is not shuffled about
    for (const n of live.filter(isAstray)) {
      const k = g.keyOf.get(n.id), old = mem.agents.get(k);
      mem.agents.delete(k); slot.delete(n.id);
      placeRow(mem.agents, live, want, E, at, now, slot, isHelper); sync();
      if (isAstray(n)) { mem.agents.set(k, old); slot.set(n.id, { sub: old.sub, col: old.col }); }
    }
  }
  // the untangling has its own once-per-arrangement mark: an arrangement that went quiet within REORDER_MS of the last
  // swap still gets its try once that time is up (the upkeep's own mark is set by then)
  const reorder = quiet && mem.reorderSig !== upSig() && now - mem.lastReorder > REORDER_MS;
  if (tidy || reorder) {
    const saved = [...mem.agents.values()].map(e => [e, e.col]);
    const gain = untangleRow(mem.agents, g.keyOf, live, E, id => (sync(), at(id)));
    if (gain >= (tidy ? 1 : 2)) mem.lastReorder = now;
    else for (const [e, c] of saved) e.col = c;   // not worth moving anyone
    sync();
  }
  if (tidy) mem.lastReorder = now;
  if (upkeep || tidy) mem.upSig = upSig();   // done for this arrangement
  if (reorder || tidy) mem.reorderSig = upSig();
  const key = JSON.stringify([...mem.agents].map(([k, e]) => [k, e.sub, e.col]));
  if (vain) mem.vainFlow = key;   // a flow here saves no row: it is not something Tidy can do
  // can Tidy do anything? (a row with a gap or off centre, a reserved slot, or a helper away from its anchor)
  // (held as Tidy holds them: Tidy lifts the helpers under an agent before closing up, so they do not count here)
  const loose = compactRow(mem.agents, agentKeys, [...live.filter(n => isHelper(n) && !underAgent(n)).map(n => mem.agents.get(g.keyOf.get(n.id))).filter(Boolean), ...seats()], true) > 0;
  const astray = live.some(isAstray);
  const reflow = maxc !== mem.maxc || (rowsOf(agentKeys) > Math.ceil(agentKeys.length / (2 * MAXC + 1)) && mem.vainFlow !== key);
  S.canTidy = loose || reserved().length > 0 || astray || reflow;
  if (key !== mem.savedKey) { mem.savedKey = key; saveMem(s.id, mem); }

  // rows at fixed heights from Y_AGENTS down; then finished; then the shelf
  let maxY = 110;
  for (const n of live) { const v = slot.get(n.id), y = Y_AGENTS + v.sub * ROW_GAP; pos.set(n.id, { x: LEAD_X + v.col * COLW, y, r: radius(n) }); maxY = Math.max(maxY, y); }
  let y = maxY + (maxY > 110 ? 260 : 300);
  if (fin.length) {
    fin.sort((p, q) => (p.born || 0) - (q.born || 0)).forEach((n, i) => pos.set(n.id, { x: LEAD_X + (i - (fin.length - 1) / 2) * 150, y, r: radius(n) }));
    y += 230;
  }
  // which row everything is in, for the line router
  S.band = new Map([['lead', BAND.lead]]);
  for (const n of live) S.band.set(n.id, BAND.agents + slot.get(n.id).sub / 10);
  for (const n of fin) S.band.set(n.id, BAND.finished);
  S.order = [...new Set(['lead', ...live.slice().sort((p, q) => slot.get(p.id).sub - slot.get(q.id).sub || slot.get(p.id).col - slot.get(q.id).col).map(n => n.id), ...fin.map(n => n.id)])];
  // the shelf as far below the last row as the first agents' row is below the lead (the user, 2026-11-20: the window
  // cards were "too close to the second row")
  return { pos, res: { y, collapsed: nodes.filter(n => n.collapsed) } };
}

function clearGraph() {
  for (const g of ['gEdges', 'gNodes', 'gTethers', 'gCards', 'gPulse']) $(g).textContent = '';
  S.nodes.clear(); S.edges.clear(); S.cards.clear(); S.res.clear(); S.pulses = []; S.prevState.clear();
  S.disp.clear(); S.leaving.clear(); S.vbD = null; S.fitVb = null; S.snapNext = true; S.prevCollapsed = new Set(); S.fadeUntil = 0;
  $('hiddenBtn').hidden = $('clearBtn').hidden = $('finBtn').hidden = true;   // renderGraph shows them again when they apply
}

// ---- motion: renderGraph sets targets once per tick; one spring loop moves nodes, resources, cards and the view,
// and redraws the edges and tethers from what is on screen every frame ----
Object.assign(S, { disp: new Map(), leaving: new Set(), vbD: null, snapNext: true, prevCollapsed: new Set(), fadeUntil: 0, loopT: 0 });
const W0 = 12;   // a critically damped spring (ω, rad/s): ~90 % of a move in 0.3 s, at rest by ~0.7 s, no overshoot
const posAnim = () => settings.motion === 'full' && !document.hidden && !S.snapNext;
const fadeAnim = () => settings.motion !== 'off' && !document.hidden && !S.snapNext;
// one step in closed form (stable for any dt); a new target mid-flight keeps position and velocity: no restart
function spr(o, k, v, t, dt, eps = .3, veps = 5) {
  const d = o[k] - o[t];
  if (!d && !o[v]) return false;
  const e = Math.exp(-W0 * dt), a = o[v] + W0 * d;
  o[k] = o[t] + (d + a * dt) * e; o[v] = (o[v] - W0 * a * dt) * e;
  if (Math.abs(o[k] - o[t]) < eps && Math.abs(o[v]) < veps) { o[k] = o[t]; o[v] = 0; return false; }
  return true;
}
function fadeTo(o, to, ms, delay = 0) {
  const now = performance.now();
  o.f0 = opNow(o, now); o.f1 = to; o.ft = now + delay; o.fd = ms;
  S.fadeUntil = Math.max(S.fadeUntil, o.ft + ms);
}
function opNow(o, now) {
  if (!o) return 1;
  if (!o.fd) return o.f1 ?? 1;
  const k = Math.min(1, Math.max(0, (now - o.ft) / o.fd));
  return o.f0 + (o.f1 - o.f0) * k;
}
const opStr = v => v >= .999 ? '1' : Math.max(0, v).toFixed(3);
function put(e, a, v) { if (e['_' + a] !== v) { e['_' + a] = v; e.setAttribute(a, v); } }   // per-frame writes, cached
// a node's or resource's target; a new one grows out of `from()` (its parent, or the finished button)
function target(id, x, y, kind, from) {
  let d = S.disp.get(id);
  if (!d) {
    d = { kind, x, y, vx: 0, vy: 0, tx: x, ty: y, s: 1, vs: 0, ts: 1, f1: 1, born: performance.now() };
    S.disp.set(id, d);
    const f = posAnim() && from && from();
    if (f) { d.x = f.x; d.y = f.y; d.s = .5; }
    if (fadeAnim()) { d.f1 = 0; fadeTo(d, 1, posAnim() ? 220 : 150); }
    return d;
  }
  if (d.leaving) { unleave(d); d.ts = 1; }
  if (Math.abs(d.tx - x) > .5 || Math.abs(d.ty - y) > .5) {
    d.tx = x; d.ty = y;
    if (S.tipAnchor && S.nodes.get(id)?.outer.contains(S.tipAnchor)) hideTip();   // its tip would point at the old spot
  }
  if (!posAnim()) { d.x = d.tx; d.y = d.ty; d.vx = d.vy = 0; d.s = d.ts; d.vs = 0; }
  return d;
}
// on the way out: fade (and move or shrink) for `ms`, then `drop` removes it; with motion off it goes at once
function leave(o, ms, drop, hold = 0) {
  o.drop = drop;
  if (!fadeAnim()) { drop(); return; }
  if (!posAnim() && 'tx' in o) { o.tx = o.x; o.ty = o.y; o.ts = o.s; ms = 150; hold = 0; }   // reduced: fade in place
  o.leaving = true; o.until = performance.now() + ms;
  fadeTo(o, 0, ms - hold, hold); S.leaving.add(o);
}
function unleave(o) {
  if (!o.leaving) return;
  o.leaving = false; S.leaving.delete(o);
  fadeTo(o, 1, fadeAnim() ? 150 : 0);
}
// where an edge or tether meets a node or resource as drawn now
function geom(id, target = false) {   // target: where it is heading (for placing cards against the lines' final course)
  const d = S.disp.get(id); if (!d) return null;
  const x = target ? d.tx : d.x, y = target ? d.ty : d.y, k = target ? (d.ts ?? d.s) : d.s;
  if (d.kind === 'res') return { x, y, r: d.rr, rect: d.w ? { w: d.w, h: d.h } : null, top: (d.h || 2 * d.rr) / 2, bottom: (d.h || 2 * d.rr) / 2 };
  return { x, y, r: d.r * k, top: (d.top || 0) * k, bottom: (d.bottom || 0) * k, half: (d.half || d.r) * k };
}
// a path's segments (M, L, Q, C), each {t, p: [[x, y], …]}: the one parser for reversePath and pathPts
const pathSegs = d => (d.match(/[MLQC][^MLQC]*/g) || []).map(s => ({ t: s[0], p: s.slice(1).trim().split(/\s+/).map(v => v.split(',').map(Number)) }));
// points along a path, about every 10 units
function pathPts(d) {
  const pts = []; let cur = null;
  for (const seg of pathSegs(d)) {
    const p = seg.p.map(([x, y]) => ({ x, y }));
    if (seg.t === 'M') { cur = p[0]; pts.push(cur); continue; }
    const end = p[p.length - 1], n = Math.max(2, Math.ceil(Math.hypot(end.x - cur.x, end.y - cur.y) / 10));
    for (let i = 1; i <= n; i++) {
      const t = i / n, u = 1 - t;
      if (seg.t === 'L') pts.push({ x: cur.x + (end.x - cur.x) * t, y: cur.y + (end.y - cur.y) * t });
      else if (seg.t === 'Q') pts.push({ x: u * u * cur.x + 2 * u * t * p[0].x + t * t * end.x, y: u * u * cur.y + 2 * u * t * p[0].y + t * t * end.y });
      else pts.push({ x: u * u * u * cur.x + 3 * u * u * t * p[0].x + 3 * u * t * t * p[1].x + t * t * t * end.x,
                      y: u * u * u * cur.y + 3 * u * u * t * p[0].y + 3 * u * t * t * p[1].y + t * t * t * end.y });
    }
    cur = end;
  }
  return pts;
}
function moving() {
  const now = performance.now();
  if (S.leaving.size || now < S.fadeUntil || S.pulses.length) return true;
  for (const d of S.disp.values()) if (d.x !== d.tx || d.y !== d.ty || d.s !== d.ts) return true;
  for (const k of S.cards.values()) if (k.swapAt || k.ox !== k.tox || k.oy !== k.toy) return true;
  const v = S.vbD;
  return !!v && (v.x !== v.tx || v.y !== v.ty || v.w !== v.tw || v.h !== v.th);
}
function kick() { if (!S.raf) { S.loopT = performance.now(); S.raf = requestAnimationFrame(tick); } }
function tick(now) {
  S.raf = 0;
  if (document.hidden) { settleAll(); return; }
  const dt = Math.min(.064, Math.max(0, (now - S.loopT) / 1000)); S.loopT = now;
  for (const d of S.disp.values()) { spr(d, 'x', 'vx', 'tx', dt); spr(d, 'y', 'vy', 'ty', dt); spr(d, 's', 'vs', 'ts', dt, .002, .03); }
  const t0 = performance.now();
  for (const k of S.cards.values()) {
    if (!k.swapAt) { spr(k, 'ox', 'vox', 'tox', dt); spr(k, 'oy', 'voy', 'toy', dt); }
    else if (t0 >= k.swapAt) { k.ox = k.tox; k.oy = k.toy; k.vox = k.voy = 0; k.swapAt = 0; fadeTo(k, 1, 150); }
  }
  const v = S.vbD;
  if (v) { spr(v, 'x', 'vx', 'tx', dt); spr(v, 'y', 'vy', 'ty', dt); spr(v, 'w', 'vw', 'tw', dt); spr(v, 'h', 'vh', 'th', dt); }
  const t = performance.now();
  for (const o of S.leaving) if (t >= o.until) { S.leaving.delete(o); o.leaving = false; o.drop(); }
  drawFrame(t);
  stepPulses(now);
  if (moving()) S.raf = requestAnimationFrame(tick);
}
// a hidden tab, or coming back to one: everything straight to where it belongs
function settleAll() {
  for (const d of S.disp.values()) { d.x = d.tx; d.y = d.ty; d.s = d.ts; d.vx = d.vy = d.vs = 0; d.fd = 0; }
  for (const k of S.cards.values()) { k.ox = k.tox; k.oy = k.toy; k.vox = k.voy = 0; k.fd = 0; k.swapAt = 0; k.f1 = k.leaving ? 0 : 1; }
  for (const e of S.edges.values()) e.fd = 0;
  for (const o of [...S.leaving]) { S.leaving.delete(o); o.leaving = false; o.drop(); }
  const v = S.vbD;
  if (v) { v.x = v.tx; v.y = v.ty; v.w = v.tw; v.h = v.th; v.vx = v.vy = v.vw = v.vh = 0; }
  for (const p of S.pulses) { p.dot.remove(); p.halo.remove(); }
  S.pulses = []; S.fadeUntil = 0;
  drawFrame(performance.now());
}
function drawFrame(now) {
  const tf = d => `translate(${d.x.toFixed(1)},${d.y.toFixed(1)})` + (Math.abs(d.s - 1) > .001 ? ` scale(${d.s.toFixed(3)})` : '');
  for (const [id, p] of S.nodes) {
    const d = S.disp.get(id); if (!d) continue;
    put(p.outer, 'transform', tf(d)); put(p.outer, 'opacity', opStr(opNow(d, now)));
  }
  for (const [id, r] of S.res) {
    const d = S.disp.get(id); if (!d) continue;
    put(r.g, 'transform', tf(d)); put(r.g, 'opacity', opStr(opNow(d, now)));
  }
  for (const [key, e] of S.edges) {
    const a = geom(e.a), b = geom(e.b);
    if (!a || !b) { e.g.remove(); S.edges.delete(key); S.leaving.delete(e); continue; }
    const { d, mid } = routeEdge(key, a, b, e.a, e.b, e.bend);
    put(e.path, 'd', d);
    put(e.lbl, 'x', (mid.x + 8).toFixed(1)); put(e.lbl, 'y', (mid.y - 6).toFixed(1));
    put(e.g, 'opacity', opStr(Math.min(opNow(S.disp.get(e.a), now), opNow(S.disp.get(e.b), now), opNow(e, now))));
  }
  for (const [key, k] of S.cards) {
    const n = geom(k.node);
    if (!n) { k.g.remove(); k.t.remove(); S.cards.delete(key); S.leaving.delete(k); continue; }
    const sx = n.x + k.ox, sy = n.y + k.oy;
    put(k.g, 'transform', `translate(${sx.toFixed(1)},${sy.toFixed(1)})`);
    const o = Math.min(opNow(k, now), opNow(S.disp.get(k.node), now));
    put(k.g, 'opacity', opStr(o));
    // the tether: from the node's rim to the nearest point of the card
    const cx = Math.max(sx, Math.min(n.x, sx + k.w)), cy = Math.max(sy, Math.min(n.y, sy + k.h));
    const dx = cx - n.x, dy = cy - n.y, L = Math.hypot(dx, dy) || 1;
    put(k.t, 'x1', (n.x + dx / L * (n.r + 6)).toFixed(1)); put(k.t, 'y1', (n.y + dy / L * (n.r + 6)).toFixed(1));
    put(k.t, 'x2', cx.toFixed(1)); put(k.t, 'y2', cy.toFixed(1));
    const under = sx <= n.x && n.x <= sx + k.w && sy > n.y;   // right below its agent: plainly its own, and a tether would cut the labels
    const ts = opStr(under ? 0 : o * .55); if (k.t._op !== ts) { k.t._op = ts; k.t.style.opacity = ts; }
  }
  const v = S.vbD;
  if (v) { S.vb = { x: v.x, y: v.y, w: v.w, h: v.h }; applyVb(); }
}
// ---- line routing: lines travel in the channels between rows and down the gaps between columns, never across an
// agent. Neighbouring rows: an S-curve from under the upper agent's labels to the top of the lower one. Same row: a dip
// into the channel below it. Rows in between: along the channel, down the nearest column gap, across, and in.
const P = p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
function curve(p0, c1, c2, p3) {
  return { d: `M${P(p0)} C${P(c1)} ${P(c2)} ${P(p3)}`, mid: { x: (p0.x + 3 * c1.x + 3 * c2.x + p3.x) / 8, y: (p0.y + 3 * c1.y + 3 * c2.y + p3.y) / 8 } };
}
function rounded(pts, r) {
  pts = pts.filter((p, i) => !i || Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) > .5);
  let d = `M${P(pts[0])}`, total = 0;
  const lens = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i].x, p.y - pts[i].y));
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1], l1 = lens[i - 1], l2 = lens[i], k = Math.min(r, l1 / 2, l2 / 2);
    d += ` L${P({ x: b.x + (a.x - b.x) / l1 * k, y: b.y + (a.y - b.y) / l1 * k })} Q${P(b)} ${P({ x: b.x + (c.x - b.x) / l2 * k, y: b.y + (c.y - b.y) / l2 * k })}`;
  }
  d += ` L${P(pts[pts.length - 1])}`;
  for (const l of lens) total += l;
  let half = total / 2, mid = pts[0];
  for (let i = 0; i < lens.length; i++) { if (half <= lens[i]) { const f = half / (lens[i] || 1); mid = { x: pts[i].x + (pts[i + 1].x - pts[i].x) * f, y: pts[i].y + (pts[i + 1].y - pts[i].y) * f }; break; } half -= lens[i]; }
  return { d, mid };
}
// every line drawn gets its own lane, so two horizontal runs along one channel (the queue's and an advisor's, say) never
// lie on top of each other: 0, +7, -7, +14, … px from the channel's middle, in a fixed order so a line keeps its lane
const LANES = [0, 7, -7, 14, -14, 21, -21, 28, -28];
function laneMap(keys) {
  return new Map([...keys].sort().map((k, i) => [k, LANES[i % LANES.length]]));
}
function routeEdge(key, A, B, ida, idb, bend) {
  const band = id => S.band?.get(id) ?? (S.disp.get(id)?.kind === 'res' ? BAND.shelf : null);
  const ba = band(ida), bb = band(idb);
  if (ba == null || bb == null || !S.chan) return edgePath(A, B, bend);
  const flip = ba > bb || (ba === bb && A.x > B.x);
  const [U, L, bu, bl] = flip ? [B, A, bb, ba] : [A, B, ba, bb];
  const lane = S.lanes?.get(key) ?? ((hash(key) % 5) - 2) * 6;   // parallel runs sit apart: each line has its own lane
  const up = { x: U.x, y: U.y + U.bottom + 4 };
  let out;
  if (bu === bl) {
    const lp = { x: L.x, y: L.y + L.bottom + 4 }, cy = (S.chan.get(bu) ?? up.y + 60) + lane + Math.min(30, Math.abs(L.x - U.x) / 25);
    out = curve(up, { x: up.x, y: cy }, { x: lp.x, y: cy }, lp);
  } else {
    const lo = { x: L.x, y: L.y - L.top - 4 };
    const between = (S.bands || []).filter(b => b > bu && b < bl);
    if (!between.length) {
      // an S over the whole gap: the handles reach past the middle so both turns are wide, and only the arrowhead's
      // length at the end runs straight, so the arrowhead sits on a straight piece (it stays where it is)
      // the lead's lines fan out without crossing: the farther the end, the higher the line turns (a hash-picked lane
      // could send a near line's turn above a far one's, and they crossed); other lines keep their lane
      const st = { x: lo.x, y: lo.y - 12 }, h = (st.y - up.y) * .62;
      const fan = (flip ? idb : ida) === 'lead' ? 12 - Math.min(4, Math.abs(lo.x - up.x) / COLW) * 6 : lane;
      out = curve(up, { x: up.x, y: up.y + h + fan }, { x: st.x, y: st.y - h + fan }, st);
      out.d += ` L${P(lo)}`;
    } else {
      const c1 = S.chan.get(bu), c2 = S.chan.get(between[between.length - 1]) + lane;
      // the column gap next to the lower end, on the side the line comes from
      const k = (lo.x - LEAD_X) / COLW, side = up.x < lo.x ? -.5 : .5;
      const gx = LEAD_X + (Math.round(k) + side) * COLW + lane;
      if ((flip ? idb : ida) === 'lead') {
        // a line the lead sends further down: into the gap by an S-curve, like its lines to the next row and under the
        // same fan rule (a square turn along the channel cut across those curves); then down the gap, across, and in
        const Y = Math.min(2 * c1 - up.y, c2 - 40), h = (Y - up.y) * .62, fan = 12 - Math.min(4, Math.abs(gx - up.x) / COLW) * 6;
        const head = curve(up, { x: up.x, y: up.y + h + fan }, { x: gx, y: Y - h + fan }, { x: gx, y: Y });
        const tail = rounded([{ x: gx, y: Y }, { x: gx, y: c2 }, { x: lo.x, y: c2 }, lo], 28);
        out = { d: head.d + tail.d.replace(/^M\S+/, ''), mid: tail.mid };
      } else out = rounded([up, { x: up.x, y: c1 + lane }, { x: gx, y: c1 + lane }, { x: gx, y: c2 }, { x: lo.x, y: c2 }, lo], 28);   // the lock, the queue, agent to agent
    }
  }
  if (flip) out.d = reversePath(out.d);
  return out;
}
// the same path drawn the other way (so arrowheads and pulses keep their direction)
function reversePath(d) {
  const segs = pathSegs(d);
  const out = [];
  let cur = segs[0].p[0];
  for (const s of segs.slice(1)) { out.push({ t: s.t, from: cur, ctrl: s.p.slice(0, -1), to: s.p[s.p.length - 1] }); cur = s.p[s.p.length - 1]; }
  let r = `M${cur.map(v => v.toFixed(1)).join(',')}`;
  for (const s of out.reverse()) r += ` ${s.t}${[...s.ctrl.slice().reverse(), s.from].map(p => p.map(v => v.toFixed(1)).join(',')).join(' ')}`;
  return r;
}
// where the "N finished · show" button is, in graph units (null while it is hidden)
function finAt() {
  const b = $('finBtn'); if (b.hidden || !S.vb) return null;
  const r = b.getBoundingClientRect();
  return svgPoint({ clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 });
}
// a node that appears grows out of the finished button (when it was folded there), else its parent, anchor or the lead
function enterFrom(n) {
  const at = id => { const d = S.disp.get(id); return d ? { x: d.x, y: d.y } : null; };
  if (S.prevCollapsed.has(n.id) && S.finFrom) return { x: S.finFrom.x, y: S.finFrom.y };
  return at(n.parent) || at(n.anchor) || at('lead');
}

function renderGraph(s) {
  const now = S.model.now;
  const nodes = buildNodes(s);
  const { pos, res } = layout(nodes, s);
  S.pos = pos;   // the layout's targets; what is on screen is S.disp
  const nHidden = (s.agents || []).filter(a => a.id in hidden).length;
  S.clearable = nodes.filter(n => !n.collapsed && canHide(n) && isDone(n)).map(n => n.id);   // what is drawn, not the folded ones
  S.finFrom = finAt();   // before it hides: unfolded agents grow out of it
  $('finBtn').hidden = !res.collapsed.length; setT($('finN'), res.collapsed.length);
  $('hiddenBtn').hidden = !nHidden; setT($('hiddenN'), nHidden);
  $('clearBtn').hidden = !S.clearable.length; setT($('clearN'), S.clearable.length);
  $('tidyBtn').disabled = !S.canTidy;
  const byId = new Map(nodes.map(n => [n.id, n]));
  if (!byId.has(S.sel) || byId.get(S.sel).collapsed) S.sel = 'lead';
  const alertsBy = new Map();
  for (const a of liveAlerts(S.model)) if (a.session === s.id && a.agent && a.sev !== 'info') alertsBy.set(a.agent, (alertsBy.get(a.agent) || 0) + 1);

  const boxes = [];   // obstacles for card placement and the fit box, all at the targets
  const seen = new Set();
  for (const n of nodes) {
    if (n.collapsed) continue;
    const p = pos.get(n.id); if (!p) continue;
    seen.add(n.id);
    let parts = S.nodes.get(n.id);
    if (!parts) { parts = makeNode(n.id); S.nodes.set(n.id, parts); }
    parts.outer.classList.remove('leaving'); parts.outer.removeAttribute('aria-hidden');
    const lb = updateNode(parts, n, p, now, alertsBy.get(n.id) || 0);
    p.top = p.y - lb[0].y; p.bottom = lb[1].y + lb[1].h - p.y;
    const d = target(n.id, p.x, p.y, 'node', () => enterFrom(n));
    if (d.r && Math.abs(d.r - p.r) > .5 && posAnim()) d.s *= d.r / p.r;   // a new radius: scale from the old size
    d.r = p.r; d.top = p.top; d.bottom = p.bottom; d.half = Math.max(p.r + 12, lb[1].w / 2);
    boxes.push(...lb);
  }
  // the channels between rows (from label bottoms to the hex tops of the next row): lines travel in them
  const ext = new Map();
  for (const n of nodes) {
    const p = pos.get(n.id), b = S.band.get(n.id); if (!p || b == null || n.collapsed) continue;
    const e = ext.get(b) || { lo: Infinity, hi: -Infinity };
    e.lo = Math.min(e.lo, p.y - p.top); e.hi = Math.max(e.hi, p.y + p.bottom); ext.set(b, e);
  }
  ext.set(BAND.shelf, { lo: res.y - 40, hi: res.y + 40 });
  const bands = [...ext.keys()].sort((x, y) => x - y);
  S.chan = new Map();
  bands.forEach((b, i) => { if (i + 1 < bands.length) S.chan.set(b, (ext.get(b).hi + ext.get(bands[i + 1]).lo) / 2); else S.chan.set(b, ext.get(b).hi + 40); });
  S.bands = bands;

  // resources: the HP queue and the window (the folded finished agents are a button in the stage bar)
  const resSeen = new Set();
  const w = s.wts && !s.wts.error ? s.wts : null;
  if (w) {
    const hp = (w.groups.HP || []).filter(r => ['queued', 'active', 'paused', 'parked', 'asks', 'other'].includes(r.kind));
    const next = (w.groups.HP || []).find(r => r.kind === 'queued' && !r.held), held = (w.groups.HP || []).filter(r => r.held).length;   // held: HP's max is 0
    const lim = w.limits?.HP, full = lim && lim.max > 0 && lim.running >= lim.max;
    // the queue: a card fixed in the graph's top-left corner, not on the shelf (the user, 2026-11-14: "maybe we can give it
    // a better place instead of in the bottom middle?", option A): it has no line, so it needs no place among the agents
    queueCard(s, w, hp, next, held, full);
    // the shelf: a card per window slot side by side at the bottom, always in the same place (their holders' lines end there)
    const slots = winSlots(w), k = slots.length, gap = k > 2 ? 300 : 330, at = i => LEAD_X + (i - (k - 1) / 2) * gap;
    const waiters = ((w.window || {}).waiters || []).map(id => byId.get(id)?.label).filter(Boolean);
    slots.forEach((x, i) => {
      const id = resId(i);
      resSeen.add(id);
      boxes.push(placeRes(id, { x: at(i), y: res.y }, ...slotLook(x, i),
        `${slotName(w, i)} · ${x.name}${x.reserved ? ' · reserved' : ''}`,
        x.held ? clip(`${shortWho(x.who)} · ${dur(now - (x.since || now))}`, 38) : x.reserved ? 'kept free for your shows' : 'free',
        waiters.length ? clip('waiting: ' + waiters.join(', '), 38) : ''));   // they wait for any slot: told on each
    });
  }
  if (!w) queueCard(s, null);          // no queue (or it could not be read): no card
  for (const [id, r] of S.res) if (!resSeen.has(id)) {
    const d = S.disp.get(id);
    if (!d) { r.g.remove(); S.res.delete(id); }
    else if (!d.leaving) leave(d, 150, () => { r.g.remove(); S.res.delete(id); S.disp.delete(id); });
  }

  // nodes on the way out: into the finished button, or faded where they stand (quickly when you hid them)
  const folded = new Set(res.collapsed.map(n => n.id)), finPt = finAt();
  for (const [id, parts] of S.nodes) if (!seen.has(id)) {
    const d = S.disp.get(id);
    const drop = () => { parts.outer.remove(); S.nodes.delete(id); S.disp.delete(id); };
    if (!d) { drop(); continue; }
    if (d.leaving) continue;
    S.prevState.delete(id);
    if (parts.g.contains(document.activeElement)) S.nodes.get('lead')?.g.focus({ preventScroll: true });
    if (S.tipAnchor && parts.outer.contains(S.tipAnchor)) hideTip();
    parts.outer.classList.add('leaving'); parts.outer.setAttribute('aria-hidden', 'true'); parts.g.setAttribute('tabindex', -1);
    const chip = folded.has(id) && finPt;
    if (chip) { d.tx = chip.x; d.ty = chip.y; d.ts = .3; } else if (id in hidden) d.ts = .85;
    if (chip) leave(d, 400, drop, 150);   // seen flying in: it fades only on the last part of the way
    else leave(d, id in hidden ? 180 : 250, drop);
  }

  // edges: their ends are looked up every frame, so they follow the nodes as they move
  const eSeen = new Set();
  const bornOf = new Map(nodes.map(n => [n.id, n.born || 0]));
  const dimAll = S.sel !== 'lead' && seen.has(S.sel);
  for (const e of s.edges || []) {
    if (!seen.has(e.from) || !seen.has(e.to)) continue;
    const v = edgeShow(e, S.model.now, bornOf, dimAll ? S.sel : null, settings.allEdges);   // the layout ignores the setting
    if (!v.show) continue;
    const held = [e.from, e.to].some(id => { const n = byId.get(id); return n && isHeld(n); });   // a held end: the line is still
    drawEdge(e.key, e.from, e.to, `edge ${v.kind}${e.hot && !held ? ' hot' : ''}${v.faint ? ' faint' : ''}${v.dim ? ' dim' : ''}`,
      e.kind === 'task' && byId.get(e.to)?.task ? `task ${byId.get(e.to).task}` : '', eSeen);
    S.edges.get(e.key).flow = held ? 0 : flowOf(e, v.kind, S.model.now);
  }
  flowKick();
  const dimRes = id => dimAll && S.sel !== id ? ' dim' : '';
  winSlots(w).forEach((x, i) => {   // a red line from each holder to the slot it holds
    if (x.held && seen.has(x.holder) && S.res.has(resId(i))) drawEdge(i ? 'lock' + (i + 1) : 'lock', x.holder, resId(i), `edge lock${lkClass(i)}` + dimRes(x.holder), '', eSeen);
  });
  // no line to the HP queue card (2026-11-13): it went to one worker, from when a project had one; with a fresh agent per
  // task and several at once it went to whichever came first, and said nothing (the lead starts each task)
  for (const [k, e] of S.edges) if (!eSeen.has(k) && !e.leaving) leave(e, 150, () => { e.g.remove(); S.edges.delete(k); });
  S.lanes = laneMap(eSeen);

  const cards = placeCards(nodes, pos, boxes, now);
  fit(boxes, cards);
  S.prevCollapsed = folded;
  drawFrame(performance.now());
  S.snapNext = false;
  if (moving()) kick();
}

function makeNode(id) {
  const outer = el('g', {}, $('gNodes'));   // moved and faded by the motion loop
  const g = el('g', { class: 'node', tabindex: 0, role: 'button' }, outer);
  const p = { g, outer };
  p.halo = el('circle', { class: 'halo' }, g);
  p.flash = el('polygon', { class: 'flash' }, g);
  p.arc = el('circle', { class: 'arc' }, g);
  p.phase = hash(id) % 1000 / 1000;   // busy arcs do not turn in step
  p.hex = el('polygon', { class: 'hex' }, g);
  p.word = el('text', { class: 'word' }, g);   // in the hex: who it is, "HP" over "197", "adv" over "184d", "Lead"
  p.num = el('text', { class: 'num' }, g);
  // the badges, each centred on a corner of its own (the user, 2026-11-26: "put their the same style as the "f" legend, at
  // the vertex"): the state's mark upper left, "!" at the top, the Fable "f" upper right, the window's lock lower right,
  // notes lower left; the bottom corner is the label's
  p.stb = el('g', { class: 'stb' }, g); el('circle', { r: 9 }, p.stb); p.stbI = el('use', { x: -5.5, y: -5.5, width: 11, height: 11 }, p.stb);
  p.lbl = el('text', { class: 'lbl' }, g);
  p.sub = el('text', { class: 'sub' }, g);
  p.stat = el('g', { class: 'stat' }, g); p.sico = el('use', { width: 12, height: 12 }, p.stat); p.stxt = el('text', {}, p.stat);
  p.barbg = el('rect', { class: 'barbg', height: 4, rx: 2 }, g); p.bar = el('rect', { class: 'bar', height: 4, rx: 2 }, g);
  p.meta = el('text', { class: 'meta' }, g);
  // the Fable mark, on the hex's right shoulder: an outlined disc like the others, "f" in mauve, for an
  // agent on a Fable model (the user, 2026-11-19: "juse use one character like "f"")
  p.fable = el('g', { class: 'fable' }, g); el('circle', { r: 9 }, p.fable); el('text', { y: 4 }, p.fable).textContent = 'f';
  p.badge = el('g', { class: 'badge' }, g); el('circle', { r: 9 }, p.badge); p.badgeT = el('text', { y: 4 }, p.badge);
  p.lockm = el('g', { class: 'lockm' }, g); el('circle', { r: 9 }, p.lockm); el('use', { href: '#i-lock', x: -5.5, y: -6, width: 11, height: 11 }, p.lockm);
  // the notes mark: a ring in the agent's colour; hover lights it, a click opens the task view at its notes
  p.notem = el('g', { class: 'notem' }, g);
  const nm = el('g', { class: 'nm' }, p.notem); el('circle', { r: 9 }, nm); el('use', { href: '#i-doc', x: -5.5, y: -5.5, width: 11, height: 11 }, nm);
  // a click selects (the panel follows); a double-click, or Enter on the selected agent, opens its task's view
  const notesOf = () => { const s = cur(); return s && nodeById(s, id)?.notes; };
  // its task's view, at the Overview (the user, 2026-12-04: "when double click a hex ... the default is Note, not
  // overview, make it to overview"); the notes mark opens the Notes tab. An agent with no task: nothing
  const openIts = () => { const s = cur(), n = s && nodeById(s, id), tn = n && id !== 'lead' ? n.task ?? n.helps ?? n.notes?.n : null;
    if (tn == null || !s.wts) return false; openReader(tn, 'ov'); return true; };   // no row here: an old closed task, /api/task has it
  g.addEventListener('click', ev => { ev.stopPropagation(); select(id); });
  g.addEventListener('dblclick', ev => { ev.stopPropagation(); openIts(); });
  p.notem.addEventListener('click', ev => { ev.stopPropagation(); const nt = notesOf(); if (!nt) return; if (S.sel !== id) select(id); openReader(nt.n); });
  p.notem.addEventListener('dblclick', ev => ev.stopPropagation());   // its click already opened them
  // a badge's tip says what that badge means, not the whole agent (the user, 2026-11-19: "just show the info regards the
  // lengend, not the task"); back on the hex, the agent's tip again
  const legend = (m, text) => {
    m.addEventListener('mouseenter', () => { const s = cur(), n = s && nodeById(s, id); if (n) showTip(m, text(s, n)); });
    m.addEventListener('mouseleave', ev => g.contains(ev.relatedTarget) ? showTip(g, nodeTip(id)) : hideTip());
  };
  legend(p.stb, markTip);
  legend(p.badge, alertTip);
  legend(p.lockm, lockTip);
  legend(p.fable, (s, n) => `f: runs on ${modelName(n.model)}`);
  legend(p.notem, (s, n) => n.notes ? `Task ${n.notes.n}'s notes · updated ${hhmm(n.notes.t)}\nclick to read` : '');
  g.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    if (!(ev.key === 'Enter' && S.sel === id && openIts())) select(id);
  });
  g.addEventListener('mouseenter', () => showTip(g, nodeTip(id)));
  g.addEventListener('mouseleave', hideTip);
  return p;
}

// what the hex says, as [small top line, big line]: the group over the task and its round ("HP"/"184e", "MP"/"111"), a
// helper's name split at its number ("adv"/"184d"), "Lead"; a name with no number on one line ("worker")
const RE_DESC_NAME = /^[a-z]+\d{1,4}(?:[a-z]|r\d{1,2})?\s*:\s*/i;
function hexWords(n) {
  if (n.role === 'lead') return ['', 'Lead'];
  const own = n.name || ((n.desc || '').match(RE_DESC_NAME) || [''])[0].replace(/\s*:\s*$/, '');
  const m = own.match(/^([a-z]+)[-_]?(\d.*)$/i);
  if (TASKROLES.includes(n.role)) {
    const own_n = m && /^(hp|mp|lp|ag|task)$/i.test(m[1]) && parseInt(m[2], 10) === n.task ? m[2] : null;   // its round: "184e"
    return [n.role === 'worker' ? 'HP' : n.role.toUpperCase(), own_n || String(n.task ?? '')];
  }
  if (m) return [m[1].toLowerCase(), m[2]];
  return ['', clip(own || n.label || '', 7)];
}
// a state's mark: one icon and one colour (the s-<mark> class, the --b-* tokens) for the corner badge, the status line
// and the WTS agent line, so they always agree. Each kind of waiting has its own: a message (✈), Blender (its logo),
// another job (⚙), polling (↻), paused by hand (⏸), the window (four squares), on hold (⧗); then stuck, dead,
// finished and (the lead) waiting for you. None while it works: the spinning arc says so.
const MARK = { msg: 'i-msg', blender: 'i-blender', job: 'i-gear', poll: 'i-poll', paused: 'i-park', window: 'i-window',
  review: 'i-eye', hold: 'i-wait', stuck: 'i-stall', dead: 'i-dead', done: 'i-done', ask: 'i-ask' };
function markOf(n, st = n.state || {}) {
  if (st.key === 'dead' || st.api_error) return 'dead';   // stopped on a failed request (the weekly limit): not done
  if (n.role === 'lead') return st.key === 'waiting_user' ? 'ask' : null;
  if (st.key === 'waiting_window') return 'window';
  // its task is done and waits for the lead's review: an eye in its own teal, not ✓ finished until then (a project's
  // lead, with the user, 2026-11-18: "a worker should not show ✓ finished until the lead has reviewed its task")
  if (st.key === 'review') return 'review';
  if (!n.finished && isParked(n)) return st.key === 'parked' ? (st.sub === 'hold' ? 'hold' : 'paused') : n.rowKind === 'paused' ? 'paused' : 'hold';
  if (st.key === 'stuck') return 'stuck';
  if (st.what === 'Blender' && (st.key === 'ended_bg' || st.key === 'polling')) return 'blender';
  if (st.key === 'polling') return 'poll';
  if (st.key === 'ended_bg') return 'job';
  if (n.finished || st.key === 'ended' && st.sub === 'done') return 'done';
  if (st.key === 'ended' || st.waits_for) return 'msg';   // a task's worker between turns, or waiting for its advisor
  return null;
}
// what each mark means, for its badge's tip: [name, meaning]
const MARKTIP = {
  msg: ['Waiting for a message', 'between turns: it goes on when a message comes (the lead\'s, or its advisor\'s answer).'],
  blender: ['Waiting on Blender', 'a Blender job it started is still running.'],
  job: ['On another job', 'a job it started in the background (a build, tests) is still running.'],
  poll: ['Polling', 'a loop that sleeps and looks again, until what it waits for is ready.'],
  paused: ['Paused by hand', 'its task is paused (by you or the lead): it starts nothing new until it is resumed.'],
  window: ['Waiting for the window', 'another agent holds the shared window (the app): it goes on when the lock is free.'],
  hold: ['On hold', 'its task is parked, waiting or on hold.'],
  review: ['Waiting for the lead\'s review', 'its task is done; it turns ✓ finished once the lead reviews, accepts or closes it.'],
  stuck: ['Maybe stuck', 'silent for 10 minutes with no tool or message to wait on, or a command past its timeout.'],
  dead: ['Dead', 'its process is gone, or it stopped on a failed request (such as a usage limit).'],
  done: ['Finished', 'its work is done.'],
  ask: ['Waiting for you', 'the lead asked you something and waits for your answer.'],
};
function markTip(s, n) {
  const st = n.state || {}, m = MARKTIP[markOf(n, st)];
  return m ? [`${m[0]}: ${m[1]}`, st.label ? 'now: ' + st.label : '', st.detail ? clip(st.detail, 120) : ''].filter(Boolean).join('\n') : '';
}
function alertTip(s, n) {
  const al = liveAlerts(S.model).filter(a => a.session === s.id && a.agent === n.id && a.sev !== 'info');
  return al.length ? [`${al.length} alert${al.length > 1 ? 's' : ''} on this agent (the Alerts tab lists them)`, ...al.map(a => '• ' + a.title)].join('\n') : '';
}
function lockTip(s, n) {
  if (!n.holds?.length) return '';
  const t = heldSince(s.wts, n.holds);
  return `${holdsText(s.wts, n.holds).replace(/^h/, 'H')}${isFinite(t) ? ' · ' + dur(S.model.now - t) : ''}\nThe shared window's lock: other agents wait until it lets go.`;
}
function updateNode(p, n, pos, now, nAlerts) {
  const { x, y, r } = pos;
  const st = n.state || { key: 'unknown', label: '?' };
  // the status line's icon and colour are the state's mark when it has one (as its badge); else its usual look, with
  // Blender's logo while it runs Blender
  const mark = markOf(n, st), look = stLook(st);
  const sIcon = mark ? MARK[mark] : st.what === 'Blender' ? 'i-blender' : look[0], sCol = look[1];
  const active = ['running', 'thinking', 'polling'].includes(st.key) || (n.role === 'lead' && !['waiting_user', 'idle', 'dead', 'shell'].includes(st.key));
  const col = n.role === 'lead' ? 'cyan' : ROLECOL[n.role] || 'violet';
  // blocked (paused, parked, waiting for or looping on the window): a dashed hex, at full strength
  const blocked = !n.finished && n.role !== 'lead' && (isParked(n) || st.key === 'polling');
  p.g.setAttribute('class', `node c-${col}${active ? ' active' : ''}${isParked(n) ? ' parked' : ''}${blocked ? ' blocked' : ''}${n.finished ? ' finished' : ''}${S.sel === n.id ? ' sel' : ''}`);
  setA(p.g, { tabindex: 0, 'aria-label': `${n.label}, ${st.label}${n.task ? ', task ' + n.task : ''}` });
  setA(p.halo, { r: r * 1.75 });
  setA(p.hex, { points: hexPts(r) });
  setA(p.flash, { points: hexPts(r + 3) });
  setA(p.arc, { r: r + 10, 'stroke-dasharray': `${(r * .9).toFixed(0)} ${(r * 7).toFixed(0)}` });
  p.arc.style.display = active ? '' : 'none';
  p.spin = active && settings.motion === 'full';
  // in the hex, who it is: a small line over a big one ("HP" over "184e"), both in the hex's colour; one line when the
  // hex is small or the name has no number. Each is shrunk to fit the hex's width.
  const [top, main] = hexWords(n), two = !!top && r >= 26, fit = (t, f) => Math.min(f, r * 1.3 / Math.max(1, t.length * .62));
  p.word.style.display = two ? '' : 'none';
  if (two) { setT(p.word, top); setA(p.word, { 'font-size': fit(top, r * .36).toFixed(1), y: (-r * .25).toFixed(1) }); }
  setT(p.num, main); setA(p.num, { 'font-size': fit(main, r * .42).toFixed(1), y: two ? (r * .2).toFixed(1) : 1 });
  // the badge, upper left: the state's mark, ring and icon in its colour (the logo a little larger)
  p.stb.style.display = mark ? '' : 'none';
  if (mark) {
    const w = mark === 'blender' ? 14 : 11;
    p.stb.setAttribute('class', `stb s-${mark}`);
    setA(p.stbI, { href: '#' + MARK[mark], x: -w / 2, y: -w / 2, width: w, height: w });
    setA(p.stb, { transform: hexCorner(r, 5) });
  }
  // context: the bar under the label only (no "almost full" pill or alert: the user's call)
  const pct = n.ctx_max ? n.ctx / n.ctx_max : 0;
  const lvl = pct >= .9 ? 'crit' : pct >= .8 ? 'warn' : '';
  // label stack
  let yy = r + 21;
  // under the hex: the task's title (the hex already says "HP 197"), a helper's job without its name, and for the lead
  // and a finished agent their name (a finished row is narrow)
  const under = n.role === 'lead' || n.finished ? n.label
    : n.role === 'helper' ? (n.desc || '').replace(RE_DESC_NAME, '').trim() || n.label : n.task_title || n.desc || n.label;
  // a title is smaller than a name, so more of it fits in the column (cut to the column's width, not a count)
  const titled = under !== n.label, lsz = titled ? 12.5 : 14.5;
  p.lbl.classList.toggle('t', titled);
  setA(p.lbl, { y: yy }); setT(p.lbl, fitW(clip(under, 40), lsz));
  const compact = settings.compact || n.finished;
  if (n.sub && !compact && n.role === 'lead') { yy += 15; setA(p.sub, { y: yy }); setT(p.sub, fitW(n.sub, 11)); p.sub.style.display = ''; } else p.sub.style.display = 'none';
  yy += 17;
  const label = fitW(clip(st.label, 34), 11.5, LABEL_W - 16);   // the icon takes 16
  const tw = textW(label, 11.5) + 16;
  p.stat.setAttribute('class', `stat k-${st.key} ${mark ? 'mk s-' + mark : 'c-' + sCol}`);
  setA(p.sico, { href: '#' + sIcon, x: -tw / 2, y: yy - 10 });
  setA(p.stxt, { x: -tw / 2 + 16, y: yy }); setT(p.stxt, label);
  yy += 9;
  setA(p.barbg, { x: -40, y: yy, width: 80 });
  setA(p.bar, { x: -40, y: yy, width: (80 * Math.min(pct, 1)).toFixed(1) });
  p.bar.setAttribute('class', `bar ${lvl}`);
  yy += 17;
  if (!compact) {
    const meta = `${n.ctx ? kfmt(n.ctx) + ' / ' + kfmt(n.ctx_max) : 'no context yet'} · ${ago(n.last_ts, now)}`;
    setA(p.meta, { y: yy }); setT(p.meta, fitW(meta, 10.5)); p.meta.style.display = '';
  } else { p.meta.style.display = 'none'; yy -= 12; }
  p.badge.style.display = nAlerts ? '' : 'none';
  setA(p.badge, { transform: hexCorner(r, 0) }); setT(p.badgeT, '!');
  const fable = isFable(n.model);
  p.fable.style.display = fable ? '' : 'none';
  // on the right shoulder (the user, 2026-11-19: "put it in the right shoulder"); "!" has the top corner, so it stays put
  if (fable) setA(p.fable, { transform: hexCorner(r, 1) });
  p.lockm.style.display = n.holds?.length ? '' : 'none';   // holds a window (its card is on the shelf, joined by a red line)
  setA(p.lockm, { class: 'lockm' + lkClass(n.holds?.[0] || 0) });   // in its window's colour
  p.notem.style.display = n.notes ? '' : 'none';    // its task has notes: a click on the mark reads them
  setA(p.notem, { transform: hexCorner(r, 4) });
  setA(p.lockm, { transform: hexCorner(r, 2) });
  // a one-shot ring when the state changes
  const prev = S.prevState.get(n.id);
  if (prev && prev !== st.key && settings.motion === 'full' && !document.hidden) {
    p.flash.classList.remove('go'); void p.flash.getBBox(); p.flash.classList.add('go');
  }
  S.prevState.set(n.id, st.key);
  const labelHalf = Math.max(textW(p.lbl.textContent, lsz), tw, n.sub && !compact ? textW(p.sub.textContent, 11) : 0, textW(p.meta.textContent || '', 10.5)) / 2 + 6;
  return [
    { x: x - r - 12, y: y - r - (pct >= .7 ? 38 : 14), w: 2 * r + 24, h: 2 * r + (pct >= .7 ? 38 : 14) + 6, node: n.id },
    { x: x - labelHalf, y: y + r + 6, w: 2 * labelHalf, h: yy - r, node: n.id },
  ];
}

function drawRes(id, col, ico, h, s1, s2) {
  let r = S.res.get(id);
  if (!r) {
    const g = el('g', { class: 'res' }, $('gNodes'));
    r = { g, box: el('rect', { class: 'box', rx: 8 }, g), ico: el('use', { class: 'ico', width: 14, height: 14 }, g),
      h: el('text', { class: 'h' }, g), s1: el('text', { class: 's' }, g), s2: el('text', { class: 's' }, g) };
    S.res.set(id, r);
  }
  const lines = [s1, s2].filter(Boolean);
  const wdt = Math.max(textW(h, 12.5) + 30, ...lines.map(l => textW(l, 11))) + 26, hgt = 30 + lines.length * 16;
  const x = -wdt / 2, y = -hgt / 2;   // around its centre; the motion loop places it
  r.g.setAttribute('class', `res c-${col}`);
  setA(r.box, { x, y, width: wdt, height: hgt });
  setA(r.ico, { href: '#' + ico, x: x + 12, y: y + 9 });
  setA(r.h, { x: x + 32, y: y + 21 }); setT(r.h, h);
  setA(r.s1, { x: x + 12, y: y + 39 }); setT(r.s1, s1 || '');
  setA(r.s2, { x: x + 12, y: y + 55 }); setT(r.s2, s2 || '');
  return { w: wdt, h: hgt };
}

// the HP queue's card, in the graph's top-left corner (fixed to the view, not the drawing): how much is left and what is
// next; a click opens the WTS tab at HP. Hidden for a project with no queue
function queueCard(s, w, hp, next, held, full) {
  const el = $('qcard');
  if (!w) { el.hidden = true; $('stage').classList.remove('hasq'); return; }
  const open = g => (w.groups[g] || []).filter(r => r.kind !== 'done').length;
  const ag = w.groups.AG ? open('AG') + unfiled(s, S.model.now).length : 0;      // the unfiled rows too (HP 3)
  const nx = next ? (full ? `next ${next.n} when one finishes` : `next ${next.n} · ${next.title}`) : held ? `${held} held: HP max is 0` : 'nothing queued';
  el.innerHTML = `<div class="q1">${icon('i-queue')}<b>HP ${hp.length} open</b><span class="qn">· ${esc(clip(nx, 40))}</span></div>`
    + `<div class="q2">MP ${open('MP')} · LP ${open('LP')}${ag ? ` · AG ${ag}` : ''} open</div>`;
  el.dataset.tip = `The HP queue: ${hp.length} open${next ? `\nnext: ${next.n} · ${next.title}` : ''}\nclick: the WTS tab`;
  el.hidden = false; $('stage').classList.add('hasq');
}
$('qcard').addEventListener('click', () => {
  S.tab = 'wts'; S.tabWas = null; renderPanel();
  foldTable(cur(), 'HP', false);
  belowBar($('g-HP'), 'auto');
});
// a resource card at a fixed place (the shelf): it never moves, so you always know where to look
const resId = i => i ? '_window' + (i + 1) : '_window';   // a window slot's card on the shelf
function placeRes(id, p, ...rest) {
  const { w, h } = drawRes(id, ...rest);
  const d = target(id, p.x, p.y, 'res');
  d.w = w; d.h = h; d.rr = Math.min(w, h) / 2 + 2;
  return { x: p.x - w / 2 - 8, y: p.y - h / 2 - 8, w: w + 16, h: h + 16 };
}

function edgePath(a, b, bend) {
  const rad = n => n.rect ? Math.min(n.rect.w, n.rect.h) / 2 : n.r;
  const below = (from, to) => to.y - from.y > (from.r || 0) + 40 && Math.abs(to.x - from.x) < (to.y - from.y) * 1.2;
  let p, q;
  const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1, ux = dx / L, uy = dy / L;
  p = below(a, b) && a.bottom ? { x: a.x, y: a.y + a.bottom + 4 } : { x: a.x + ux * (rad(a) + 10), y: a.y + uy * (rad(a) + 10) };
  q = below(b, a) && b.bottom ? { x: b.x, y: b.y + b.bottom + 4 } : (below(a, b) && b.top ? { x: b.x - ux * 4, y: b.y - b.top - 4 } : { x: b.x - ux * (rad(b) + 10), y: b.y - uy * (rad(b) + 10) });
  const L2 = Math.hypot(q.x - p.x, q.y - p.y) || 1;
  const c = { x: (p.x + q.x) / 2 - (q.y - p.y) / L2 * L2 * bend, y: (p.y + q.y) / 2 + (q.x - p.x) / L2 * L2 * bend };
  return { d: `M${p.x.toFixed(1)},${p.y.toFixed(1)} Q${c.x.toFixed(1)},${c.y.toFixed(1)} ${q.x.toFixed(1)},${q.y.toFixed(1)}`, mid: { x: (p.x + 2 * c.x + q.x) / 4, y: (p.y + 2 * c.y + q.y) / 4 } };
}
function drawEdge(key, a, b, cls, label, seen) {
  seen.add(key);
  let e = S.edges.get(key);
  if (!e) {
    const g = el('g', {}, $('gEdges'));
    e = { g, path: el('path', {}, g), lbl: el('text', { class: 'elbl' }, g), f1: 1 };
    S.edges.set(key, e);
    if (fadeAnim()) { e.f1 = 0; fadeTo(e, 1, 200); }
  }
  unleave(e);
  e.a = a; e.b = b;
  e.bend = key.startsWith('lock') ? 0 : ((hash(key) % 2) ? .07 : -.07);
  if (!e.path.classList.contains('flashy')) e.path.setAttribute('class', cls);
  setA(e.path, { 'marker-end': /\btask\b/.test(cls) ? 'url(#arrTask)' : 'none' });
  e.cls = cls;
  setT(e.lbl, label);
}
// ---- line flow: dashes travel along a line that is in use. The speed eases in and out (a message line slows to a stop
// over minutes, not at once), and the offset is kept here, so there is no loop seam and no restart. The busy arcs turn on
// the same clock. It steps FLOW_FPS times a second, not on every refresh: Firefox repaints the graph on the CPU at each
// step, and a 120-165 Hz screen made that more than a core's work ----
const FLOW_FPS = 30, SPIN_MS = 2600;   // 30 steps a second are smooth at these speeds; an arc turns once in 2.6 s
const FLOW = 23;          // px/s at full speed (the old CSS loop: 28 px per 1.2 s)
const FLOW_FULL = 60, FLOW_GONE = 300;   // a message line: full speed for a minute after a message, still by 5 minutes
function flowOf(e, kind, now) {
  if (settings.motion !== 'full') return 0;
  if (kind === 'task') return e.hot ? FLOW : 0;
  if (kind !== 'msg' || !e.last) return 0;
  const age = now - e.last;
  return age <= FLOW_FULL ? FLOW : age >= FLOW_GONE ? 0 : FLOW * (1 - (age - FLOW_FULL) / (FLOW_GONE - FLOW_FULL));
}
let flowRaf = 0, flowAt = 0;   // the pending step: a timer id, then a frame id (never cancelled, only tested)
function flowKick() { if (!flowRaf && !document.hidden) { flowAt = performance.now(); flowRaf = requestAnimationFrame(flowStep); } }
function flowStep(t) {
  const dt = Math.min(.1, (t - flowAt) / 1000), k = 1 - Math.exp(-dt / .7);   // ~2 s to reach a new speed
  flowAt = t;
  let live = false;
  for (const e of S.edges.values()) {
    const want = e.flow || 0;
    if (!want && !e.fv) continue;
    e.fv = Math.abs(want - e.fv) < .05 ? want : (e.fv || 0) + (want - (e.fv || 0)) * k;
    e.off = ((e.off || 0) - e.fv * dt) % 5040;   // a multiple of every dash period: the wrap is invisible
    e.path.setAttribute('stroke-dashoffset', e.off.toFixed(2));
    live = live || e.fv > 0 || want > 0;
  }
  for (const p of S.nodes.values()) {
    if (!p.spin) continue;
    p.arc.setAttribute('transform', `rotate(${((t / SPIN_MS + p.phase) % 1 * 360).toFixed(1)})`);
    live = true;
  }
  // the timer stands in for the refreshes between steps; the frame request keeps each step on a refresh
  flowRaf = live && !document.hidden ? setTimeout(() => { flowRaf = requestAnimationFrame(flowStep); }, 1000 / FLOW_FPS - 8) : 0;
}
document.addEventListener('visibilitychange', flowKick);
function hash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }

// ---- speech bubbles and tool cards, placed where they hit nothing (ui.md §3) ----
S.saidAt = new Map();   // agent id -> [its words, when they were first seen]
function placeCards(nodes, pos, boxes, now) {
  const shown = nodes.filter(n => !n.collapsed && pos.has(n.id)), ids = new Set(shown.map(n => n.id));
  const sel = shown.find(n => n.id === S.sel);
  // who has the three bubbles and the three tool cards changes only when something happens to them: a bubble goes to
  // the newest words (when each agent's text was first seen), a tool card stays with its agent while it runs tools.
  // Before, both went to the agents whose last entry was newest, which changed on nearly every tick with four or more
  // at work, and cards came and went every second or two (the user, 2026-11-15: "keep on shuffling around with
  // animation without stop"). The selected agent comes first.
  for (const n of shown) if (n.said && S.saidAt.get(n.id)?.[0] !== n.said) S.saidAt.set(n.id, [n.said, now]);
  for (const id of S.saidAt.keys()) if (!ids.has(id)) S.saidAt.delete(id);
  const up = key => { const c = S.cards.get(key); return c && !c.leaving ? c : null; };
  const rank = (kind, t) => (a, b) => (b === sel) - (a === sel) || t(b) - t(a) || !!up(b.id + kind) - !!up(a.id + kind) || (b.last_ts || 0) - (a.last_ts || 0);
  const talk = shown.filter(n => n.said && !n.finished && (n === sel || ((BUSY.includes(n.state?.key) || n.role === 'lead') && now - (n.last_ts || 0) < 600)))
    .sort(rank(':b', n => S.saidAt.get(n.id)[1])).slice(0, 3);
  const work = shown.filter(n => ['running', 'polling'].includes(n.state?.key) && n.state.detail).sort(rank(':t', () => 0)).slice(0, 3);
  // the cards already up are placed first, oldest first, so a new one never takes the spot one of them holds
  const want = [...talk.map(n => ({ key: n.id + ':b', node: n, kind: 'bubble', head: `${n.label} says`.toUpperCase(), lines: wrap(n.said, 40, 3) })),
    ...work.map(n => ({ key: n.id + ':t', node: n, kind: 'tool', head: null, lines: [clip(`${(n.state.label || '').split(' · ')[0]}: ${n.state.detail}`, 44)] }))]
    .sort((a, b) => (b.node === sel) - (a.node === sel) || (up(a.key)?.born ?? 1e15) - (up(b.key)?.born ?? 1e15));
  const placed = [];
  const seen = new Set();
  const view = S.fitVb && visible(S.fitVb), inView = r => !view || (r.x > view.x0 + 8 && r.x + r.w < view.x1 - 8 && r.y > view.y0 + 8 && r.y + r.h < view.y1 - 8);
  // the lines as they will run once everything has arrived: a card sits beside them, not on them
  const lines = [];
  for (const [key, e] of S.edges) {
    if (e.leaving) continue;
    const A = geom(e.a, true), B = geom(e.b, true);
    if (!A || !B) continue;
    const pts = pathPts(routeEdge(key, A, B, e.a, e.b, e.bend).d);
    lines.push({ pts, box: bounds(pts.map(q => ({ x: q.x, y: q.y, w: 0, h: 0 }))) });
  }
  const onLines = r => {   // points of line within 8 of the card (touching counts too)
    const x0 = r.x - 8, x1 = r.x + r.w + 8, y0 = r.y - 8, y1 = r.y + r.h + 8;
    let k = 0;
    for (const l of lines) if (l.box.x1 >= x0 && l.box.x0 <= x1 && l.box.y1 >= y0 && l.box.y0 <= y1) for (const q of l.pts) k += q.x > x0 && q.x < x1 && q.y > y0 && q.y < y1;
    return k;
  };
  for (const c of want) {
    const p = pos.get(c.node.id);
    const w = Math.max(...c.lines.map(l => textW(l, 11.5)), c.head ? textW(c.head, 9.5) : 0) + 22;
    const h = c.lines.length * 16 + (c.head ? 30 : 12);
    const r = p.r;
    const cands = [
      [p.x + r + 40, p.y - h / 2], [p.x + r + 22, p.y + r + 8], [p.x + r + 22, p.y - r - 60 - h],   // above: clear of the arrows into the row
      [p.x - r - 40 - w, p.y - h / 2], [p.x - r - 22 - w, p.y + r + 8], [p.x - r - 22 - w, p.y - r - 60 - h],
      [p.x + r + 40, p.y + r + 70], [p.x - r - 40 - w, p.y + r + 70],
      [p.x - w / 2, p.y + (S.disp.get(c.node.id)?.bottom || r + 80) + 14],   // under its own labels, where lines seldom run
    ].map(([x, y], i) => [x, y, i]);
    // a free spot on screen first, so a new card does not make the view move; else any free spot. Among the free
    // ones, the one that covers least line (in the order above when equal); the card's current spot wins a tie, and a
    // card whose words changed its size tries the same side of its node first (it went wherever was first free)
    const was = up(c.key);
    if (was) cands.unshift(Math.abs(was.w - w) < 1 && Math.abs(was.h - h) < 1 ? [p.x + was.tox, p.y + was.toy, was.cand] : cands[was.cand] || cands[0]);
    let spot = null;
    for (const pass of [inView, () => true]) {
      let best = null;
      for (const [x, y, i] of cands) {
        const rect = { x, y, w, h, i };
        if (!pass(rect) || boxes.some(b => hit(rect, b)) || placed.some(b => hit(rect, b))) continue;
        const cost = onLines(rect);
        if (!best || cost < best.cost) best = { rect, cost };
        if (!cost) break;
      }
      if (best) { spot = best.rect; break; }
    }
    if (!spot) continue;
    placed.push({ x: spot.x - 6, y: spot.y - 6, w: spot.w + 12, h: spot.h + 12 });
    seen.add(c.key);
    drawCard(c, spot, p);
  }
  for (const [k, c] of S.cards) if (!seen.has(k) && !c.leaving) {
    if (S.tipAnchor === c.g) hideTip();
    leave(c, 150, () => { c.g.remove(); c.t.remove(); S.cards.delete(k); });
  }
  return placed;   // the cards' boxes: kept out of the graph's own fit (see fit)
}
function wrap(text, n, max) {
  const words = String(text).split(/\s+/), lines = [];
  let cur = '';
  for (const w of words) { if ((cur + ' ' + w).trim().length > n) { if (cur) lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); }
  if (cur) lines.push(cur);
  if (lines.length > max) { lines.length = max; lines[max - 1] = clip(lines[max - 1] + ' …', n); }
  return lines.map(l => l.length > n ? clip(l, n) : l);
}
function drawCard(c, spot, p) {
  const col = c.node.role === 'lead' ? 'cyan' : ROLECOL[c.node.role] || 'violet';
  const ox = spot.x - p.x, oy = spot.y - p.y;   // where it sits relative to its node
  let k = S.cards.get(c.key);
  if (!k) {
    const g = el('g', {}, $('gCards'));
    k = { g, t: el('line', {}, $('gTethers')), sig: null, f1: 1, ox, oy, tox: ox, toy: oy, vox: 0, voy: 0, born: performance.now() };
    g.addEventListener('mouseenter', () => showTip(g, k.tip));
    g.addEventListener('mouseleave', hideTip);
    S.cards.set(c.key, k);
    const nd = S.disp.get(c.node.id);
    if (fadeAnim()) { k.f1 = 0; fadeTo(k, 1, 180, nd && performance.now() - nd.born < 50 ? 200 : 0); }   // after a new node arrives
  } else {
    unleave(k);
    if (Math.abs(k.tox - ox) > .5 || Math.abs(k.toy - oy) > .5) {
      // to the other side of its node, or far: fade out, jump, fade in (a slide would cross the node)
      const far = Math.hypot(ox - k.ox, oy - k.oy) > 120 || Math.sign(k.ox + k.w / 2) !== Math.sign(ox + spot.w / 2);
      k.tox = ox; k.toy = oy;
      if (far && posAnim()) { k.swapAt = performance.now() + 90; fadeTo(k, 0, 90); }
    }
    if (!posAnim()) { k.ox = k.tox; k.oy = k.toy; k.vox = k.voy = 0; k.swapAt = 0; }
  }
  k.node = c.node.id; k.w = spot.w; k.h = spot.h; k.cand = spot.i;   // which of placeCards' spots: its side of the node
  k.tip = c.kind === 'bubble' ? c.node.said : c.node.state.detail;
  const sig = `${c.kind}|${col}|${c.head || ''}|${c.lines.join('\n')}|${spot.w.toFixed(0)},${spot.h.toFixed(0)}`;
  if (k.sig === sig) return;   // only its text and size; a move never rebuilds it
  k.sig = sig;
  k.g.textContent = '';
  k.g.setAttribute('class', `card ${c.kind} c-${col}`);
  k.t.setAttribute('class', `tether c-${col}`);
  el('rect', { x: 0, y: 0, width: spot.w, height: spot.h, rx: 7 }, k.g);
  let y = 18;
  if (c.head) { const t = el('text', { x: 11, y, class: 'k' }, k.g); t.textContent = c.head; y += 16; }
  for (const line of c.lines) { const t = el('text', { x: 11, y }, k.g); t.textContent = line; y += 16; }
}

// ---- viewport: fit to content, wheel zoom, drag to pan ----
function bounds(boxes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of boxes) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
  return { x0, y0, x1, y1 };
}
// the view that centres these bounds; never zoomed in past 1:1 (a lone lead would fill the stage), so a small graph
// sits centred at its natural size
function fitFor(b) {
  const pad = 30, MAX_ZOOM = 1, svg = $('graph');
  const cw = b.x1 - b.x0 + 2 * pad, ch = b.y1 - b.y0 + 2 * pad + 40;
  const w = Math.max(600, cw, (svg.clientWidth || 0) / MAX_ZOOM), h = Math.max(400, ch, (svg.clientHeight || 0) / MAX_ZOOM);
  return { x: b.x0 - pad + cw / 2 - w / 2, y: b.y0 - pad - 40 + ch / 2 - h / 2, w, h };
}
// what the screen shows of a view box: the svg keeps its aspect, so one side shows more than the box
function visible(vb) {
  const svg = $('graph'), A = (svg.clientWidth || vb.w) / (svg.clientHeight || vb.h);
  const w = Math.max(vb.w, vb.h * A), h = Math.max(vb.h, vb.w / A), cx = vb.x + vb.w / 2, cy = vb.y + vb.h / 2;
  return { x0: cx - w / 2, x1: cx + w / 2, y0: cy - h / 2, y1: cy + h / 2, w, h };
}
// a view still serves when everything is on screen and the empty space is not piled up on one side
const LOPSIDED = .4;   // the margins on the two sides may differ by up to this share of the view
function serves(vb, b) {
  const v = visible(vb), m = 8;
  if (b.x0 < v.x0 + m || b.x1 > v.x1 - m || b.y0 < v.y0 + m || b.y1 > v.y1 - m) return false;
  return Math.abs((b.x0 - v.x0) - (v.x1 - b.x1)) <= LOPSIDED * v.w && Math.abs((b.y0 - v.y0) - (v.y1 - b.y1)) <= LOPSIDED * v.h;
}
// fit the graph (agents, chip, shelf) and keep its speech and tool cards on screen. The view moves only when it has
// to: a card that appears or goes, or a label that grows, moves nothing while the current view still serves (all on
// screen, not lopsided) at the right zoom. Otherwise it goes to the graph's own centred fit, or to the fit around the
// cards too when they would stick out of that one.
function fit(core, cards = []) {
  if (!core.length) return;
  const all = bounds(core.concat(cards)), own = fitFor(bounds(core));
  const ideal = serves(own, all) ? own : fitFor(all);
  const prev = S.fitVb;
  const keep = prev && Math.abs(prev.w - ideal.w) <= .06 * ideal.w && Math.abs(prev.h - ideal.h) <= .06 * ideal.h && serves(prev, all);
  const vb = keep ? prev : ideal;
  S.fitVb = vb;
  if (S.userPanned) { if (vb !== prev) $('fitBtn').disabled = false; return; }
  vbTarget(vb);
  $('fitBtn').disabled = true;
}
function vbTarget(vb) {
  const v = S.vbD;
  if (!v || !posAnim()) { S.vbD = { ...vb, vx: 0, vy: 0, vw: 0, vh: 0, tx: vb.x, ty: vb.y, tw: vb.w, th: vb.h }; S.vb = { ...vb }; applyVb(); return; }
  if (v.tx === vb.x && v.ty === vb.y && v.tw === vb.w && v.th === vb.h) return;   // same fit: nothing to move
  v.tx = vb.x; v.ty = vb.y; v.tw = vb.w; v.th = vb.h;
  kick();
}
function vbRest() {   // the user took the view: stop where it is
  const v = S.vb; if (!v) return;
  S.vbD = { ...v, vx: 0, vy: 0, vw: 0, vh: 0, tx: v.x, ty: v.y, tw: v.w, th: v.h };
}
function applyVb() { const v = S.vb; put($('graph'), 'viewBox', `${v.x.toFixed(1)} ${v.y.toFixed(1)} ${v.w.toFixed(1)} ${v.h.toFixed(1)}`); }
function svgPoint(ev) {
  const svg = $('graph'), pt = svg.createSVGPoint();
  pt.x = ev.clientX; pt.y = ev.clientY;
  return pt.matrixTransform(svg.getScreenCTM().inverse());
}
// zoom on ⌘/Ctrl + wheel only (a trackpad pinch comes as Ctrl + wheel too); a plain wheel scrolls the page (the user,
// 2026-11-15: "when i mouse scroll up down on the graph window, it will zoom in or zoom out, can we change it to some
// key + scroll")
$('graph').addEventListener('wheel', ev => {
  if (!S.vb || !S.fitVb || !(ev.ctrlKey || ev.metaKey)) return;
  ev.preventDefault();
  const p = svgPoint(ev), k = Math.exp(ev.deltaY * .0015);
  const w = Math.min(S.fitVb.w / .4, Math.max(S.fitVb.w / 3, S.vb.w * k)), f = w / S.vb.w;
  S.vb = { x: p.x - (p.x - S.vb.x) * f, y: p.y - (p.y - S.vb.y) * f, w: S.vb.w * f, h: S.vb.h * f };
  vbRest(); S.userPanned = true; applyVb(); $('fitBtn').disabled = false;
}, { passive: false });
let drag = null;
$('graph').addEventListener('pointerdown', ev => {
  if (ev.target.closest('.node, .card') || !S.vb) return;
  drag = { x: ev.clientX, y: ev.clientY, vb: { ...S.vb }, moved: false };
  $('graph').setPointerCapture(ev.pointerId);
});
$('graph').addEventListener('pointermove', ev => {
  if (!drag) return;
  const svg = $('graph'), s = drag.vb.w / svg.clientWidth;
  if (!drag.moved) {
    if (Math.abs(ev.clientX - drag.x) + Math.abs(ev.clientY - drag.y) <= 3) return;
    // a drag after all: stop any fit in flight and pan from the view as it is now
    drag.moved = true; svg.classList.add('panning');
    vbRest(); drag.x = ev.clientX; drag.y = ev.clientY; drag.vb = { ...S.vb };
  }
  const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
  S.vb = { ...drag.vb, x: drag.vb.x - dx * s, y: drag.vb.y - dy * s };
  vbRest(); S.userPanned = true; applyVb(); $('fitBtn').disabled = false;
});
$('graph').addEventListener('pointerup', ev => {
  $('graph').classList.remove('panning');
  if (drag && !drag.moved && !ev.target.closest('.node')) select('lead');
  drag = null;
});
$('graph').addEventListener('dblclick', ev => { if (!ev.target.closest('.node')) doFit(); });
$('fitBtn').addEventListener('click', doFit);
$('clearBtn').addEventListener('click', () => hideAgents(S.clearable || []));
$('tidyBtn').addEventListener('click', () => { S.tidyNow = true; hideTip(); render(); });
$('finBtn').addEventListener('click', () => { S.expandFinished = true; render(); });
$('hiddenBtn').addEventListener('click', () => { const s = cur(); if (s && unhideAgents((s.agents || []).map(a => a.id))) render(); });
function doFit() { S.userPanned = false; if (S.fitVb) vbTarget(S.fitVb); $('fitBtn').disabled = true; }

// ---- pulses: one shared rAF loop ----
function queuePulse(m) {
  const key = [m.from, m.to].sort().join('~');
  const e = S.edges.get(key);
  showTicker(m);
  if (!e || settings.motion === 'off') return;
  if (settings.motion === 'reduced') { e.path.classList.add('flashy'); setTimeout(() => { e.path.classList.remove('flashy'); e.path.setAttribute('class', e.cls); }, 400); return; }
  if (S.pulses.length >= 3) { S.pulses[S.pulses.length - 1].extra++; return; }
  const forward = m.from < m.to;   // the edge path runs from its first endpoint in the model; check by geometry below
  const halo = el('circle', { r: 0, class: 'pulse-halo' }, $('gPulse'));   // the glow: a radial gradient, no blur filter
  const up = cur() && msgUp(cur(), m) ? ' up' : '';   // a reply travels in violet, a message down in teal, as on the timeline
  halo.setAttribute('class', 'pulse-halo' + up);
  const dot = el('circle', { r: 0, class: 'pulse' + up }, $('gPulse'));
  const fromPos = S.disp.get(m.from);   // as drawn now
  const L = e.path.getTotalLength(), p0 = e.path.getPointAtLength(0);
  const rev = fromPos ? Math.hypot(p0.x - fromPos.x, p0.y - fromPos.y) > Math.hypot(e.path.getPointAtLength(L).x - fromPos.x, e.path.getPointAtLength(L).y - fromPos.y) : !forward;
  S.pulses.push({ e, dot, halo, t0: performance.now(), rev, extra: 0 });
  kick();
}
// a glowing spot: it swells in at the sender (8%), travels (to 82%), then flares and fades at the receiver
const PULSE_MS = 2400, PULSE_GO = .08, PULSE_AT = .82;
function stepPulses(now) {
  S.pulses = S.pulses.filter(p => {
    const k = Math.min((now - p.t0) / PULSE_MS, 1);
    if (!p.e.path.isConnected || k >= 1) { p.dot.remove(); p.halo.remove(); return false; }
    const j = Math.min(1, Math.max(0, (k - PULSE_GO) / (PULSE_AT - PULSE_GO))), ease = j < .5 ? 2 * j * j : 1 - Math.pow(-2 * j + 2, 2) / 2;
    const L = p.e.path.getTotalLength(), pt = p.e.path.getPointAtLength((p.rev ? 1 - ease : ease) * L);
    const grow = Math.min(1, k / PULSE_GO), end = Math.max(0, (k - PULSE_AT) / (1 - PULSE_AT));
    const breathe = 1 + .12 * Math.sin((now - p.t0) / 140);
    setA(p.dot, { cx: pt.x.toFixed(1), cy: pt.y.toFixed(1), r: (5.5 * grow * (1 - end)).toFixed(2) });
    setA(p.halo, { cx: pt.x.toFixed(1), cy: pt.y.toFixed(1), r: (20 * grow * breathe * (1 + end * .9)).toFixed(2), opacity: (1 - end).toFixed(3) });
    return true;
  });
}
let tickerTimer = 0;
function showTicker(m) {
  const s = cur(); if (!s) return;
  const name = id => id === 'lead' ? 'lead' : ((s.agents || []).find(a => a.id === id)?.label || id.slice(0, 7));
  const verb = m.kind === 'spawn' ? 'spawned' : m.kind === 'handback' ? 'handed back to' : '→';
  const t = $('ticker');
  t.innerHTML = `<span class="who">${esc(name(m.from))} ${verb} ${esc(name(m.to))}</span><span class="what">${esc(m.summary)}</span><span class="when">${hhmm(m.t, 1)}</span>`;
  t.hidden = false; t.classList.remove('fade');
  clearTimeout(tickerTimer); tickerTimer = setTimeout(() => t.classList.add('fade'), 10000);
}
document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('paused', document.hidden);
  if (!document.hidden) settleAll();
  if (!document.hidden && S.away) {
    const t = $('ticker');
    t.innerHTML = `<span class="who">+${S.away} event${S.away > 1 ? 's' : ''} while away</span><span class="what">see the timeline and the agents' messages</span>`;
    t.hidden = false; t.classList.remove('fade');
    clearTimeout(tickerTimer); tickerTimer = setTimeout(() => t.classList.add('fade'), 10000);
    S.away = 0;
  }
});

// ---- selection and the side panel ----
function select(id) { unhideAgents([id]); S.sel = id; if (!['agent', 'wts', 'tokens'].includes(S.tab)) S.tab = 'agent'; render(); }
function nodeById(s, id) { return id === 'lead' ? Object.assign({ id: 'lead', role: 'lead', label: s.project }, s.lead) : (s.agents || []).find(a => a.id === id); }
function nodeTip(id) {
  const s = cur(); if (!s) return '';
  const n = nodeById(s, id); if (!n) return '';
  const st = n.state || {}, tk = n.tokens, v = tk?.v;
  // its tokens so far, named as on the Tokens tab: in = fresh input (input + cache writes)
  const tok = tk && tk.n ? `tokens: ${tfmt(v[3])} out · ${tfmt(v[0] + v[1])} in · ${tfmt(v[2])} cache read\n  in = ${tfmt(v[0])} input + ${tfmt(v[1])} cache write · ${exact(tk.n)} replies` : '';
  const mdl = modelName(n.model);
  return [(n.label || s.project) + (mdl ? ` (${mdl})` : ''), st.label, n.task ? `task ${n.task}: ${n.task_title || ''}` : '', n.ctx ? `context ${kfmt(n.ctx)} / ${kfmt(n.ctx_max)}` : '',
    tok, st.detail ? 'now: ' + st.detail : '', 'last active ' + ago(n.last_ts, S.model.now), n.role !== 'lead' && (n.task ?? n.helps ?? n.notes?.n) != null ? `double-click: task ${n.task ?? n.helps ?? n.notes.n}'s view` : ''].filter(Boolean).join('\n');
}

document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) { S.tab = b.dataset.tab; S.tabWas = null; renderPanel(); } });
$('alertBtn').addEventListener('click', jumpWorstAlert);

// The reader's place in the side panel, per tab, session and (on the Agent tab) agent (the user, 2026-11-15: "sometime I
// found the wts table automatically scroll to the first row, we should not do that"). It was the pane's own scrollTop,
// carried from one rebuild to the next, so one short rebuild lost it for good: a tab stood in for a tick (a queue read
// that failed), a model still loading after a restart; and the page's reload when its code changes started at the
// top. Now the place is what the reader last scrolled to: a rebuild too short for it keeps it for when the content is
// back (for a minute: after that it really shrank), and a reload comes back to the same tab, agent and place
// (sessionStorage: this browser tab only).
const PS = { key: null, set: null, places: new Map() };
const placeKey = () => `${S.tab}|${S.sid}|${S.tab === 'agent' ? S.sel : ''}`;
function placeOf(k) {
  let m = PS.places.get(k);
  if (!m) { m = { want: 0, clampedAt: 0 }; PS.places.set(k, m); if (PS.places.size > 60) PS.places.delete(PS.places.keys().next().value); }
  return m;
}
function setPlace(pane, m, v) {
  pane.scrollTop = v; PS.set = pane.scrollTop;    // what the browser made of it: its own scroll event for it is not the reader's
  if (PS.set >= v - 1) m.clampedAt = 0;
  else if (!m.clampedAt) m.clampedAt = Date.now();
  else if (Date.now() - m.clampedAt > 60000) { m.want = PS.set; m.clampedAt = 0; }
}
$('panel').addEventListener('scroll', () => {
  const p = $('panel');
  if (PS.key == null || p.scrollTop === PS.set) return;
  const m = placeOf(PS.key); m.want = p.scrollTop; m.clampedAt = 0; PS.set = null;
}, { passive: true });
try {
  const p = JSON.parse(sessionStorage.getItem('ccprobe.place') || 'null');
  // this tab's own place (sessionStorage is per tab) wins over ccprobe.sid, which every tab shares: two tabs on two
  // sessions each reload where they were (2026-11-19, the code review)
  if (p && p.sid) {
    S.sid = p.sid; S.tab = p.tab || null; S.sel = p.sel || 'lead';
    for (const [k, v] of p.places || []) PS.places.set(k, { want: v, clampedAt: 0 });
  }
} catch (e) { /* no storage: start at the top */ }
addEventListener('pagehide', () => {
  try { sessionStorage.setItem('ccprobe.place', JSON.stringify({ sid: S.sid, tab: S.tab, sel: S.sel, places: [...PS.places].map(([k, m]) => [k, m.want]) })); } catch (e) { /* no storage */ }
});

// a WTS row's agent line goes beside the status's second line when the title is one line and the agent line fits there
// (the user, 2026-12-14: "it tooks 3 lines, we can compact into two"); else it runs under both. Measured, as only the
// layout knows where a title wraps: all the writes, one read, the writes back
function fitRows(pane) {
  const rows = [...pane.querySelectorAll('.wrow > .st2 + .obs')].map(o => o.parentElement);
  rows.forEach(r => r.classList.add('tight'));
  // its text's own lines (a grid cell stretches to the row; an icon's box sits apart): the text boxes' tops, 6 px apart or more
  const rg = document.createRange(), lines = el => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), tops = [];
    for (let x; (x = w.nextNode());) { rg.selectNodeContents(x); for (const q of rg.getClientRects()) if (q.width) tops.push(q.top); }
    return tops.sort((p, q) => p - q).filter((y, i) => !i || y - tops[i - 1] > 6).length;
  };
  const loose = rows.filter(r => lines(r.querySelector('.t')) > 1 || lines(r.querySelector('.st2 + .obs')) > 1);
  loose.forEach(r => r.classList.remove('tight'));
}
new ResizeObserver(() => S.tab === 'wts' && fitRows($('panel'))).observe($('panel'));   // a wider or narrower panel: again
function renderPanel() {
  if (Date.now() < foldHold && placeKey() === PS.key) return;   // a table is sliding (foldTable): drawn when it is done
  const want = S.panelFocus; S.panelFocus = null;   // focus an action asked for (Undo after Clear): this rebuild only
  if (S.alUndo && (S.tab !== 'alerts' || S.alUndo.sid !== S.sid)) S.alUndo = null;   // Undo lasts while you stay on the tab
  if (S.tab !== 'events') S.feedMark = null;   // what is new is worked out again when you come back
  tabsFor(cur());
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === S.tab));
  const s = cur();
  let h;
  if (!S.model) h = '<div class="empty-note">Waiting for the first data…</div>';
  else if (S.tab === 'alerts') h = alertsPanel();
  else if (!s) h = '<div class="empty-note">No session selected.</div>';
  else if (S.tab === 'wts') h = wtsPanel(s);
  else if (S.tab === 'tokens') h = tokensPanel(s);
  else if (S.tab === 'events') h = eventsPanel(s);
  else h = agentPanel(s, S.sel);
  const focusOn = k => k && ($('panel').querySelector(`[data-k="${k}"]`) || (want && $('panel').querySelector('.alhead button')))?.focus({ preventScroll: true });
  if (h === S.panelHtml) return void focusOn(want);
  // keep the reader's place (PS): the section header at the top of the view stays where it was, and focus stays put
  const pane = $('panel'), py = pane.getBoundingClientRect().top, fk = want || document.activeElement?.dataset?.k;
  // a focused WTS or History row keeps the focus (rows are no [data-k] anchors: those also hold the scroll place)
  const ft = !fk && document.activeElement?.matches?.('#panel [data-task][tabindex]') ? document.activeElement.dataset.task : null;
  const key = placeKey(), m = placeOf(key), same = key === PS.key && !m.clampedAt;
  // the same place, not cut short: where the pane is now is the reader's, even when its scroll event has not run yet
  // (a rebuild between the two snapped the WTS tab, which has no [data-k] anchors, back to the last event's place)
  if (same) m.want = pane.scrollTop;
  let anchor = null;
  if (same && pane.scrollTop > 0) for (const el of pane.querySelectorAll('[data-k]')) { const y = el.getBoundingClientRect().top - py; if (y <= 1) anchor = { k: el.dataset.k, y }; else break; }
  pane.innerHTML = h; S.panelHtml = h; PS.key = key;
  fitRows(pane);
  syncBreath(pane);
  pane.scrollTop = m.want;
  const a = anchor && pane.querySelector(`[data-k="${anchor.k}"]`);
  if (a) m.want = pane.scrollTop + a.getBoundingClientRect().top - py - anchor.y;   // what was above it grew or shrank
  setPlace(pane, m, m.want);
  focusOn(fk);
  if (ft) pane.querySelector(`[data-task="${ft}"][tabindex]`)?.focus({ preventScroll: true });
  fillBars(pane);
}
// a bar's fill, set once it is in the page (the page's CSP takes no inline style)
const fillBars = root => root.querySelectorAll('svg.pbar').forEach(svg => {
  const f = +svg.dataset.frac; const r = svg.querySelector('.fg');
  if (r) r.setAttribute('width', (Math.max(0, Math.min(1, f)) * 100).toFixed(1) + '%');
});
const pbar = (frac, lvl) => `<svg class="pbar" data-frac="${frac}"><rect class="bg" width="100%" height="6" rx="3"/><rect class="fg ${lvl}" width="0" height="6" rx="3"/></svg>`;

// ---- the agent panel's detail (brief, report, files, trouble, the command in flight): fetched from /api/agent for the
// one agent on screen, every couple of seconds while it is shown; the panel draws from the model until it arrives ----
let detBusy = false;
function wantDetail(s, id) {
  const key = s.id + '/' + id;
  if (detBusy || (S.det?.key === key && Date.now() - S.det.at < 2000)) return;
  detBusy = true;
  fetch(`/api/agent?s=${encodeURIComponent(s.id)}&a=${encodeURIComponent(id)}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null).catch(() => null)
    // re-render even when the reader moved on meanwhile: that render asks for the agent now on screen
    .then(d => { detBusy = false; S.det = { key, d, at: Date.now() }; if (S.tab === 'agent' && cur()) renderPanel(); });
}
setInterval(() => { if (S.tab === 'agent' && !document.hidden && cur()) renderPanel(); }, 2500);   // the detail moves on even when the model does not

// a fold remembers its state per agent; an agent you have not touched follows your last choice for that part
const isOpen = (id, part, def) => S.open[id + '.' + part] ?? S.foldPref[part] ?? def;
const foldBtn = (part, open, title, right = '') => `<button class="sec sech fold" data-fold="${part}" data-k="f-${part}" aria-expanded="${open}"><span>${icon('i-chev', 'chev')}${title}</span><span class="fm">${right}</span></button>`;
const secH = (k, title, right = '') => `<div class="sec sech" data-k="s-${k}"><span>${title}</span><span class="fm">${right}</span></div>`;
const kb = s => (new Blob([s]).size / 1024).toFixed(1) + ' KB';
const coarse = s => s < 60 ? '<1m' : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}m`;
// model text as plain text: escaped first, then headings, **bold** and `code` made quiet, blank runs folded
function prose(text, preview) {
  let t = esc(preview ? text.slice(0, 1200) : text);
  t = t.split('\n').map(l => l.replace(/^#{1,4}\s+(.*)$/, '<span class="h">$1</span>')).join('\n');
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '<code>$1</code>');
  return preview ? t.replace(/\n\s*\n+/g, '\n') : t.replace(/\n\s*\n\s*\n+/g, '\n\n');
}
const dimPaths = t => t.replace(/…\/scratchpad\//g, '<span class="pv">…/scratchpad/</span>').replace(/(^|[\s'"=])~\//g, '$1<span class="pv">~/</span>');
const midPath = (p, n = 48) => { if (p.length <= n) return p; const seg = p.split('/'); return '…/' + seg.slice(-2).join('/'); };
const pathHtml = p => { const m = midPath(p), i = m.lastIndexOf('/'); return i < 0 ? `<b>${esc(m)}</b>` : `<span class="d">${esc(m.slice(0, i + 1))}</span><b>${esc(m.slice(i + 1))}</b>`; };
const shortDesc = (desc, label) => String(desc || '').replace(/^(?:HP|MP|LP|Task|Advisor)\s*#?\d+[a-z]?\s*:\s*/i, '').replace(label + ': ', '');

function nowBlock(s, n, st, d, now, sc) {
  const p = d?.now;
  let head, body = '';
  if (st.key === 'waiting_window') {
    const slots = winSlots(s.wts), nm = id => id === 'lead' ? 'lead' : (s.agents || []).find(a => a.id === id)?.label;
    const by = x => (nm(x.holder) ? `held by <button class="linkbtn" data-select="${esc(x.holder)}">${esc(nm(x.holder))}</button>` : 'held elsewhere') + (x.since ? ' since ' + hhmm(x.since) : '');
    head = `<div class="nowh s-window">${icon('i-window')} Waiting for ${slots.length > 1 ? 'a' : 'the shared'} window</div>`;
    body = slots.length > 1 ? slots.map((x, i) => `<div class="nowsub">${slotName(s.wts, i)}: ${x.held ? by(x) : x.reserved ? 'kept for your shows' : 'free'}</div>`).join('')
      : `<div class="nowsub">${slots[0]?.held ? by(slots[0]) : slots[0]?.reserved ? 'kept for your shows' : 'held elsewhere'}</div>`;
  } else if (p) {
    const what = p.tool === 'Bash' ? (p.d ? p.desc : (p.cmd.split('\n')[0] || p.desc)) : `${p.tool}  ${p.file || p.desc}`;
    head = `<div class="nowh">${esc(what)}</div>`;
    if (p.tool === 'Bash' && p.cmd && (p.d || p.cmd.includes('\n') || p.cmd.length > 60)) {
      const open = isOpen(n.id, 'cmd', false), long = p.cmd.length > 150 || p.cmd.split('\n').length > 3;
      body = `<div class="cmd${open ? '' : ' clamp3'}">${dimPaths(esc(p.cmd))}</div>` + (long ? `<button class="linkbtn more" data-fold="cmd" data-k="m-cmd">${open ? 'less' : 'whole command'}</button>` : '');
    }
  } else {
    head = `<div class="nowh">${esc(st.label)}</div>`;
    if (st.detail) body = `<div class="nowsub">${esc(st.detail)}</div>`;
  }
  const jobs = (d?.bg || []).slice(0, 3).map(j => `<div class="job">${icon('i-wait')}<span>${esc(j.desc || 'background job')}</span><span class="fm">${coarse(now - j.t)}</span></div>`).join('')
    + ((d?.bg || []).length > 3 ? `<div class="job"><span></span><span>+${d.bg.length - 3} more</span><span></span></div>` : '');
  return secH('now', 'Now', p ? `<span data-tip="started ${hhmm(p.t, 1)}">${coarse(now - p.t)}</span>` : '')
    + `<div class="now c-${sc}">${head}${body}${jobs}</div>` + troubleHtml(d?.trouble);
}

function troubleHtml(tr) {
  if (!tr) return '';
  const chips = [];
  if (tr.errors) chips.push(`<span class="tchip"><b>${tr.errors}</b> failed</span>`);
  if (tr.denials) chips.push(`<span class="tchip warn"><b>${tr.denials}</b> denied</span>`);
  if (tr.repeat?.n >= 3) chips.push(`<span class="tchip${tr.repeat.n >= 5 ? ' warn' : ''}" data-tip="${esc(tr.repeat.what)}">same command <b>${tr.repeat.n}×</b></span>`);
  if (!chips.length) return '';
  const e = tr.last_error?.text ? `<div class="terr" data-tip="${esc(tr.last_error.text)}">${hhmm(tr.last_error.t)} · ${esc(tr.last_error.text)}</div>` : '';
  return `<div class="trouble">${chips.join('')}</div>${e}`;
}

function textFold(id, part, title, item, fin, boiler) {
  if (!item?.text) return '';
  const open = isOpen(id, part, false), text = item.text;
  let shown = text;
  if (!open && boiler) { const paras = text.split(/\n\s*\n/); if (paras.length > 1 && /^You are /.test(paras[0])) shown = paras.slice(1).join('\n\n'); }
  let body = prose(shown, !open);
  if (open && boiler) { const i = text.search(/\n\s*\n/); if (i > 0 && /^You are /.test(text)) body = `<span class="boiler">${prose(text.slice(0, i))}</span>` + prose(text.slice(i)); }
  return foldBtn(part, open, title, kb(text))
    + `<div class="prose${open ? '' : fin ? ' clamp8' : ' clamp3'}">${body}</div>`
    + (open || text.length > 240 || text.split('\n').length > (fin ? 8 : 3) ? `<button class="linkbtn more" data-fold="${part}" data-k="m-${part}">${open ? 'show less' : 'show all'}</button>` : '');
}

function filesHtml(id, d) {
  if (!d || (!d.files_n && !d.seen_n)) return '';
  let h = '';
  if (d.files_n) {
    const all = isOpen(id, 'files-all', false), rows = all ? d.files : d.files.slice(0, 8);
    const add = d.files.reduce((a, f) => a + f.add, 0), del = d.files.reduce((a, f) => a + f.del, 0);
    h += secH('files', `Files changed · ${d.files_n}`, `<span class="add">+${add}</span>  <span class="rm">−${del}</span>`) + '<div class="flist">';
    h += rows.map(f => `<div class="fl" data-tip="${esc(f.path)}\nedited ${f.n}× · last ${hhmm(f.t, 1)}"><span class="p">${pathHtml(f.path)}</span><span class="z">${f.n}×</span>`
      + `<span class="${f.add ? 'add' : 'z'}">${f.add ? '+' + f.add : '·'}</span><span class="${f.del ? 'rm' : 'z'}">${f.del ? '−' + f.del : '·'}</span><span class="z">${hhmm(f.t)}</span></div>`).join('');
    h += '</div>';
    const more = Math.min(d.files.length, 12) - rows.length;
    if (more > 0 || (all && d.files.length > 8)) h += `<button class="linkbtn more" data-fold="files-all" data-k="m-files">${all ? 'show less' : `+${more} more`}</button>`;
    if (d.files_n > d.files.length && all) h += `<div class="pmeta">${d.files_n - d.files.length} older not listed</div>`;
  }
  if (d.seen_n) {
    const open = isOpen(id, 'seen', false);
    h += foldBtn('seen', open, `${d.seen_n} seen in shared tree · not by this agent`);
    if (open) h += '<div class="flist">' + d.seen.map(f => `<div class="fl seen" data-tip="${esc(f.path)}"><span class="p">${pathHtml(f.path)}</span><span></span><span></span><span></span><span>${hhmm(f.t)}</span></div>`).join('') + '</div>';
  }
  return h;
}

// ---- what an agent did: the last few tools (the detail's), or every step it took ("all steps": /api/steps reads its
// transcript, then only what it gains; its tool calls and what it said), newest first ----
// both caches keep the latest used and drop the oldest past a few (a tab left open for days while you read many agents
// and messages: the code review, 2026-11-19)
function lruTouch(m, k, max) {   // k (if there) becomes the newest; the oldest go past max
  if (m.has(k)) { const v = m.get(k); m.delete(k); m.set(k, v); }
  for (const old of m.keys()) { if (m.size <= max) break; if (old !== k) m.delete(old); }
}
const STEPS_KEEP = 8, MSG_KEEP = 150, MSG_OPEN_KEEP = 100, MSG_RETRY_MS = 30000;
S.steps = new Map();   // sid/agent -> { d: {steps (oldest first), n, cut, from}, at, busy, last }; the latest used last
function wantSteps(s, id, last) {
  const k = s.id + '/' + id;
  lruTouch(S.steps, k, STEPS_KEEP);
  const e = S.steps.get(k), age = e ? Date.now() - e.at : Infinity;
  if (e && (e.busy || age < 4000 || (e.last >= last && age < 30000))) return e.d;
  // from 15 minutes before its newest step on: a call that fails long after it was made (parallel calls) is marked
  // on an older step, which comes again so (the code review, 2026-11-19)
  const have = e?.d?.steps || [], after = have.length && have[have.length - 1].t ? Math.floor(have[have.length - 1].t - 900) : null;
  S.steps.set(k, Object.assign({}, e, { busy: true }));
  lruTouch(S.steps, k, STEPS_KEEP);
  fetch(`/api/steps?s=${encodeURIComponent(s.id)}&a=${encodeURIComponent(id)}${after ? '&after=' + after : ''}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null).catch(() => null).then(d => {
      // from `after` on only: those steps replace the ones the page had from then
      const nd = d && after ? Object.assign({}, d, { steps: have.filter(x => (x.t || 0) < after).concat(d.steps).slice(-2000) }) : d;
      if (S.steps.has(k)) S.steps.set(k, { d: nd || e?.d || null, at: Date.now(), busy: false, last });   // not if dropped meanwhile
      if (S.tab === 'agent') renderPanel();
    });
  return e?.d;
}
function stepRow(e) {
  if (e.tool === 'said') return `<div class="ev said"><span class="tm">${hhmm(e.t, 1)}</span><span class="tl t-said">said</span><span class="a desc" data-tip="${esc(e.arg)}">${esc(e.arg)}</span></div>`;
  const tip = [e.d ? e.arg : '', e.cmd ? '$ ' + e.cmd : e.arg].filter(Boolean).join('\n') + (e.err ? '\nfailed' : '');
  // a file by its folder and name (the tip has the whole path)
  const arg = e.tool === 'SendMessage' && e.to ? `→ ${e.to}: ${e.arg}` : /^(?:Read|Edit|Write|MultiEdit|NotebookEdit)$/.test(e.tool) && /^[~/]/.test(e.arg) ? midPath(e.arg, 40) : e.arg;
  return `<div class="ev${e.err ? ' fail' : ''}"><span class="tm">${hhmm(e.t, 1)}</span><span class="tl t-${toolCls(e.tool)}">${esc(e.tool)}</span><span class="a${e.d ? ' desc' : ''}" data-tip="${esc(tip)}">${e.err ? icon('i-x') : ''}${esc(arg)}</span></div>`;
}
function stepsHtml(s, id, n, now) {
  const d = wantSteps(s, id, n.last_ts || 0);
  if (!d) return `<div class="empty-note">${d === undefined ? 'loading…' : 'could not be read'}</div>`;
  const list = d.steps.slice().reverse(), all = isOpen(id, 'steps-all', false), rows = all ? list : list.slice(0, 100);
  let h = '', day = sameDay(rows[0]?.t || now, now) ? new Date(now * 1000).toDateString() : '';
  for (const e of rows) {   // a line for each other day, so a time reads right
    const dd = new Date((e.t || now) * 1000).toDateString();
    if (dd !== day) { day = dd; h += `<div class="evday">${whenMD(e.t || now).split(' ')[0]}</div>`; }
    h += stepRow(e);
  }
  if (!rows.length) h += '<div class="empty-note">none yet</div>';
  if (list.length > 100) h += `<button class="linkbtn more" data-fold="steps-all" data-k="m-steps-all">${all ? 'the newest 100' : `+${list.length - 100} older`}</button>`;
  if (d.cut && (all || list.length <= 100)) h += `<div class="pmeta">read from ${whenHM(d.from, now)}: what came before is not read</div>`;
  return h;
}
function toolsHtml(s, n, d, fin) {
  const id = n.id && n.id !== 'lead' ? n.id : 'lead', now = S.model.now;
  const skip = ['SendMessage', 'SubagentHandback', 'Agent'];
  const rows = (d?.history || (n.recent || []).slice().reverse()).filter(e => !skip.includes(e.tool)).slice(0, 6);
  const all = isOpen(id, 'steps', false), sd = all ? S.steps.get(s.id + '/' + id)?.d : null;
  const body = () => all ? stepsHtml(s, id, n, now) : rows.map(stepRow).join('') || '<div class="empty-note">none in view</div>';
  const more = `<button class="linkbtn more" data-fold="steps" data-k="m-steps">${all ? 'just the last few' : 'all steps'}</button>`;
  const title = all ? `Steps${sd ? ' · ' + sd.n : ''}` : fin ? `Last tools · ${rows.length}` : 'Recent tools';
  if (fin) {
    const open = isOpen(id, 'tools', false);
    return foldBtn('tools', open, title, rows.length ? hhmm(rows[0].t) : '') + (open ? body() + more : '');
  }
  return secH('tools', title) + body() + more;
}

// ---- messages: one line each; a click opens its whole text (/api/message, asked for when opened) ----
S.msgOpen = new Set();   // sid|message id
S.msgText = new Map();   // sid|message id -> { text (undefined: on its way; null: not to be had), at }; the latest used last
function wantMsg(sid, mid) {
  const k = sid + '|' + mid, e = S.msgText.get(k);
  lruTouch(S.msgText, k, MSG_KEEP);
  // one not to be had (gone from view, the link down) is asked for again a little later: it may be back
  if (e && !(e.text === null && Date.now() - e.at > MSG_RETRY_MS)) return e.text;
  S.msgText.set(k, { text: undefined, at: Date.now() });
  lruTouch(S.msgText, k, MSG_KEEP);
  fetch(`/api/message?s=${encodeURIComponent(sid)}&m=${encodeURIComponent(mid)}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null).catch(() => null).then(d => {
      if (S.msgText.has(k)) S.msgText.set(k, { text: d ? d.text : null, at: Date.now() });   // not if dropped meanwhile
      if (S.tab === 'agent') renderPanel();
    });
  return undefined;
}
function msgsHtml(s, n, isLead) {
  const me = isLead ? 'lead' : n.id;
  const all = (s.messages || []).filter(m => m.from === me || m.to === me).slice(-30).reverse();
  const open = isOpen(n.id || 'lead', 'msgs-all', false), msgs = open ? all : all.slice(0, 5);
  const nameOf = x => x === 'lead' ? 'lead' : ((s.agents || []).find(a => a.id === x)?.label || x.slice(0, 7));
  let h = secH('msgs', 'Messages');
  h += msgs.map(m => { const out = m.from === me; const other = out ? m.to : m.from;
    const verb = m.kind === 'spawn' ? (out ? 'spawned' : 'spawned by') : m.kind === 'handback' ? (out ? 'handback →' : 'handback ←') : (out ? '→' : '←');
    const k = s.id + '|' + m.id, on = S.msgOpen.has(k), txt = on ? wantMsg(s.id, m.id) : null;
    return `<div class="ev msg${on ? ' open' : ''}"><span class="tm">${hhmm(m.t, 1)}</span><button class="tl t-SendMessage${msgUp(s, m) ? ' up' : ''} mtog" data-msg="${esc(m.id)}" aria-expanded="${on}" data-k="g-${esc(m.id)}" data-tip="${on ? 'close it' : 'its whole text'}">${icon('i-chev', 'chev')}${verb}</button>`
      + `<span class="a" data-msg="${esc(m.id)}" data-tip="${esc(m.summary)}"><button class="linkbtn" data-select="${esc(other)}">${esc(nameOf(other))}</button> · ${esc(m.summary)}</span></div>`
      + (on ? `<div class="msgtext prose">${txt === undefined ? 'loading…' : txt == null ? '<span class="pmeta">no longer in view</span>' : dimPaths(prose(txt))}</div>` : ''); }).join('') || '<div class="empty-note">none in view</div>';
  if (all.length > 5) h += `<button class="linkbtn more" data-fold="msgs-all" data-k="m-msgs">${open ? 'show less' : `+${all.length - 5} more`}</button>`;
  return h;
}

// ---- a task's notes (the worker's .autopilot/worker/<N>.md) and the lead's briefs: a digest in the Agent tab, the whole
// document in a reader over the graph. Fetched from /api/notes while shown, again when the notes file changes ----
S.notes = new Map();   // sid/n -> { t, d, busy, v } (v: which fetch d came from, so the reader knows it changed)
S.notesV = 0;
function wantNotes(sid, n, t) {
  const k = sid + '/' + n, e = S.notes.get(k);
  if (e && (e.busy || e.t >= t)) return e.d;   // only a newer file is fetched again (two sources of t may lag each other)
  S.notes.set(k, { t, d: e?.d, busy: true, v: e?.v });
  fetch(`/api/notes?s=${encodeURIComponent(sid)}&n=${n}`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null)
    .then(d => { S.notes.set(k, { t, d, busy: false, v: ++S.notesV }); renderPanel(); syncReader(); });
  return e?.d;
}
// the notes file's time as the model knows it (its WTS row, else an agent that worked on it)
function notesT(s, n) {
  for (const g of Object.values(s.wts?.groups || {})) for (const r of g) if (r.n === n && r.notes) return r.notes;
  return (s.agents || []).find(a => a.notes?.n === n)?.notes.t ?? 0;
}
const kbn = b => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : (b / 1048576).toFixed(1) + ' MB';
const RE_PICREF = /[\w./~-]*[\w-]\.(?:png|jpe?g|webp|gif)\b/gi;

// Markdown, the subset the notes use: headings, paragraphs, nested lists, tables, quotes, code; **bold**, *em*, `code`.
// Escaped first; a picture the notes name becomes a button that opens it.
function mdInline(s, refs) {
  const keep = [];
  const put = h => `\u0001${keep.push(h) - 1}\u0002`;
  const pic = (txt, ref) => { const i = refs?.get(ref); return i == null ? null : put(`<button class="piclink" data-pic="${i}">${icon('i-image')}${esc(txt)}</button>`); };
  let t = String(s).replace(/`([^`\n]+)`/g, (_, c) => { const r = c.match(RE_PICREF); return (r && pic(c, r[0])) || put(`<code>${esc(c)}</code>`); });
  if (refs?.size) t = t.replace(RE_PICREF, r => pic(r, r) || r);
  t = esc(t).replace(/\*\*([^\s*][\s\S]*?)\*\*/g, '<b>$1</b>')   // across a wrapped line too
    .replace(/(^|[\s(])\*(?!\s)([^*\n]+?)\*(?=$|[\s).,;:!?])/g, '$1<i>$2</i>')
    .replace(/\[([^\]\n]+)\]\(([^)\s\u0001\u0002]+)\)/g, '<span class="mdlink" data-tip="$2">$1</span>');   // a kept span never goes in the tip
  return t.replace(/\u0001(\d+)\u0002/g, (_, i) => keep[+i]);
}
const mdPlain = s => String(s).replace(/`([^`]*)`/g, '$1').replace(/\*\*|__/g, '').replace(/^\s*(?:[-*+]|\d+[.)]|>)\s+/, '').replace(/\s*\|\s*/g, ' · ').trim();
function mdList(items, inl) {
  const root = { kids: [] }, st = [{ ind: -1, node: root }];
  for (const it of items) {
    while (st.length > 1 && st[st.length - 1].ind >= it.ind) st.pop();
    const node = Object.assign({ kids: [] }, it);
    st[st.length - 1].node.kids.push(node); st.push({ ind: it.ind, node });
  }
  const out = kids => {
    let h = '', k = 0;
    while (k < kids.length) {
      const ord = kids[k].ord, start = kids[k].start; let g = '';
      while (k < kids.length && kids[k].ord === ord) { const x = kids[k++]; g += `<li>${inl(x.text)}${x.kids.length ? out(x.kids) : ''}</li>`; }
      h += ord ? `<ol${start > 1 ? ` start="${start}"` : ''}>${g}</ol>` : `<ul>${g}</ul>`;
    }
    return h;
  };
  return out(root.kids);
}
function mdBlocks(lines, refs, heads, pfx) {   // heads: collects the inner headings (for the reader's contents)
  const inl = s => mdInline(s, refs);
  const isList = l => /^\s*(?:[-*+]|\d{1,3}[.)])\s+\S/.test(l);
  const isTable = (a, b) => /^\s*\|/.test(a) && /^\s*\|?\s*:?-{2,}/.test(b || '');
  const isRule = l => /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(l);
  const starts = (l, nx) => /^\s*```/.test(l) || /^#{1,6}\s/.test(l) || isList(l) || /^\s*>/.test(l) || isTable(l, nx) || isRule(l);
  let h = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    let m;
    if (!l.trim()) { i++; continue; }
    if (/^\s*```/.test(l)) {
      const buf = []; i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      i++; h += `<pre class="mdpre">${esc(buf.join('\n'))}</pre>`; continue;
    }
    if ((m = l.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      const id = `${pfx}-${heads.length}`;
      heads.push({ id, text: mdPlain(m[2]) });
      h += `<div class="mdh" data-sec="${id}">${inl(m[2])}</div>`; i++; continue;
    }
    if (isRule(l)) { h += '<hr>'; i++; continue; }
    if (isTable(l, lines[i + 1])) {
      const cells = s => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const head = cells(l), body = []; i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i])) body.push(cells(lines[i++]));
      h += `<div class="mdtable"><table><thead><tr>${head.map(c => `<th>${inl(c)}</th>`).join('')}</tr></thead><tbody>`
        + body.map(r => `<tr>${r.map(c => `<td>${inl(c)}</td>`).join('')}</tr>`).join('') + '</tbody></table></div>';
      continue;
    }
    if (/^\s*>/.test(l)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
      h += `<blockquote>${mdBlocks(buf, refs, heads, pfx)}</blockquote>`; continue;
    }
    if (isList(l)) {
      const items = [];
      while (i < lines.length) {
        const x = lines[i];
        if (!x.trim()) {   // a blank line ends the list unless more of it follows
          let j = i + 1; while (j < lines.length && !lines[j].trim()) j++;
          if (j < lines.length && (isList(lines[j]) || /^\s{2,}\S/.test(lines[j]))) { i = j; continue; }
          break;
        }
        const mm = x.match(/^(\s*)([-*+]|\d{1,3}[.)])\s+([\s\S]*)$/);   // as isList (a U+2028 in the text too)
        if (mm) items.push({ ind: mm[1].length, ord: /\d/.test(mm[2]), start: parseInt(mm[2], 10) || 1, text: mm[3] });
        else if (/^\s/.test(x) || !starts(x, lines[i + 1])) items[items.length - 1].text += '\n' + x.trim();   // a wrapped line
        else break;
        i++;
      }
      h += mdList(items, inl); continue;
    }
    const buf = [l]; i++;
    while (i < lines.length && lines[i].trim() && !starts(lines[i], lines[i + 1])) buf.push(lines[i++]);
    h += `<p>${inl(buf.join('\n'))}</p>`;
  }
  return h;
}
// the document cut at its # / ## headings (the first # is its title); the sections a reader wants first open by default:
// the outcome (the fix, what changed, results, the final state, what is left open), the latest when there are rounds
const OUTCOME = /^(?:the\s+)?(?:fix(?:es)?|changes?|what (?:changed|was (?:built|done|changed))|results?|outcome|summary|final\b|state|verdict|open\b|done\b|conclusion)/i;
function mdDoc(d, doc) {
  if (doc._p) return doc._p;
  const refs = new Map();
  for (const p of d.pics || []) for (const r of p.refs) refs.set(r, p.i);
  const lines = doc.text.replace(/\r/g, '').split('\n');
  let title = '', fence = false, cur = { h: '', lines: [] };
  const secs = [cur];
  for (const l of lines) {
    if (/^\s*```/.test(l)) fence = !fence;
    const m = !fence && l.match(/^(#{1,2})\s+(.*?)\s*#*\s*$/);
    if (m && m[1] === '#' && !title && secs.length === 1 && !cur.lines.some(x => x.trim())) { title = m[2]; continue; }
    if (m) { cur = { h: m[2], lv: m[1].length, lines: [] }; secs.push(cur); continue; }
    cur.lines.push(l);
  }
  const pre = secs.shift(), used = new Set();
  const slug = h => { let s = mdPlain(h).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'sec', k = s, j = 2; while (used.has(k)) k = `${s}-${j++}`; used.add(k); return k; };
  const out = secs.map((x, i) => {
    const heads = [], k = slug(x.h), text = x.lines.join('\n');
    const first = x.lines.find(l => l.trim() && !/^\s*(?:#|```|\|?\s*:?-{2,})/.test(l)) || '';
    const npic = new Set([...text.matchAll(RE_PICREF)].map(r => refs.get(r[0])).filter(v => v != null)).size;
    const rows = x.lines.filter(l => /^\s*\|/.test(l)).length;
    return { h: x.h, lv: x.lv, slug: k, html: mdBlocks(x.lines, refs, heads, 's' + i), toc: heads, preview: mdPlain(first).slice(0, 160),
      meta: [rows > 2 ? `table · ${rows - 2} rows` : '', npic ? `${npic} picture${npic > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · '),
      outcome: OUTCOME.test(mdPlain(x.h)) };
  });
  // a document in parts (a later # heading: "# Redo 2 …"): only the last part counts for what opens first
  const from = out.map(x => x.lv === 1).lastIndexOf(true) + 1, last = out.slice(from);
  const fin = last.map(x => /^final\b/i.test(mdPlain(x.h))).lastIndexOf(true);
  last.forEach((x, i) => { x.def = x.outcome && i >= Math.max(0, fin); });
  if (!last.some(x => x.def) && last.length) (last.find(x => !/\bask\b|brief/i.test(x.h)) || last[0]).def = true;
  const preH = [];
  return (doc._p = { title, pre: mdBlocks(pre.lines, refs, preH, 'p'), secs: out });
}
// "Task 181 (HP): a menu that closes … Notes by hp181, 2026-10-25" → "a menu that closes …"
const notesTitle = t => { const x = String(t).replace(/^task\s*\d+\s*(?:\((?:HP|MP|LP)\))?\s*(?:notes)?\s*[:·—-]?\s*/i, '').replace(/\.?\s*notes by [^.]*$/i, '')
  .replace(/\s*\((?:by\s+)?(?:hp|mp|lp)\d+[a-z]?\b[^)]*\)\s*$/i, '').replace(/\s*\(\d{4}-\d\d-\d\d\)\s*$/, '').trim(); return x.startsWith('(') ? '' : x; };
const docLabel = x => {
  if (x.kind === 'notes') return 'Notes';
  if (x.kind === 'status' || x.kind === 'journal') return `${x.kind === 'status' ? 'Status' : 'Journal'}${docFolder(x.path) ? ' · ' + docFolder(x.path) : ''}`;
  const m = x.name.match(/^\d/) ? x.name.match(/^\d+-(.+)-brief\.md$/) : x.name.match(/^(.+)-brief\.md$/);   // "181-redo2-brief.md", "future-stages-brief.md"
  return 'Brief' + (m ? ' · ' + m[1] : '');
};

// the Agent tab: the notes folded to their sections, the outcome open; "Read" opens the whole of it over the graph
function notesHtml(s, n, fin) {
  const nt = n.notes;
  if (!nt) return '';
  const d = wantNotes(s.id, nt.n, nt.t), doc = d?.docs?.find(x => x.kind === 'notes');
  const open = isOpen(n.id, 'notes', fin);
  let h = foldBtn('notes', open, `Notes · task ${nt.n}`, `${doc ? kbn(doc.size) + ' · ' : ''}updated ${hhmm(nt.t)}`);
  if (!open) return h;
  if (!doc) return h + `<div class="empty-note">${d === undefined ? 'loading…' : 'could not be read'}</div>`;
  const p = mdDoc(d, doc), title = notesTitle(p.title) || rowIndex(s).get(nt.n)?.title || '';
  h += `<div class="notes" data-nn="${nt.n}">` + (title ? `<div class="ntitle">${mdInline(title, null)}</div>` : '');
  const sec = x => {
    const so = isOpen(n.id, 'n:' + x.slug, x.def);
    return `<button class="nsec" data-fold="n:${x.slug}" data-k="n-${x.slug}" aria-expanded="${so}">${icon('i-chev', 'chev')}<span class="nh">${esc(mdPlain(x.h))}</span>`
      + `<span class="fm">${esc(x.meta)}</span>${so || !x.preview ? '' : `<span class="np">${esc(x.preview)}</span>`}</button>` + (so ? `<div class="md">${x.html}</div>` : '');
  };
  // in parts ("# Redo 2 …"): the last part laid out, the earlier ones folded to a line each
  const parts = [{ head: null, secs: [] }];
  for (const x of p.secs) if (x.lv === 1) parts.push({ head: x, secs: [] }); else parts[parts.length - 1].secs.push(x);
  parts.forEach((pt, i) => {
    if (!pt.head) { h += pt.secs.map(sec).join(''); return; }
    const lastPart = i === parts.length - 1, po = lastPart || isOpen(n.id, 'np:' + pt.head.slug, false);
    h += lastPart ? `<div class="npart">${esc(mdPlain(pt.head.h))}</div>`
      : `<button class="nsec npart" data-fold="np:${pt.head.slug}" data-k="np-${pt.head.slug}" aria-expanded="${po}">${icon('i-chev', 'chev')}<span class="nh">${esc(mdPlain(pt.head.h))}</span><span class="fm">${pt.secs.length} sections</span></button>`;
    if (po) h += (pt.head.html ? `<div class="md">${pt.head.html}</div>` : '') + pt.secs.map(sec).join('');
  });
  const briefs = d.docs.filter(x => x.kind === 'brief').length;
  h += `</div><div class="nfoot"><button class="linkbtn" data-notes="${nt.n}" data-k="n-read">${icon('i-doc')}Read the notes${d.pics.length ? ` · ${d.pics.length} picture${d.pics.length > 1 ? 's' : ''}` : ''}</button>`
    + (briefs ? `<button class="linkbtn" data-notes="${nt.n}" data-doc="${d.docs.findIndex(x => x.kind === 'brief')}">the lead's brief${briefs > 1 ? 's · ' + briefs : ''}</button>` : '') + '</div>';
  return h;
}

// the reader: over the graph (the widest place), the panel stays beside it; Esc or × closes it. It is the task view: its
// first tab, Overview ('ov'), is the task itself (overviewHtml), then the task's documents (the notes, briefs, status)
S.reader = null;   // { sid, n, doc: 'ov' or a document's index, pic, find }
function openReader(n, doc = 0, pic = null, find = null) {
  const was = S.reader;
  S.reader = { sid: S.sid, n, doc, pic, find }; S.readerKey = null; hideTip(); syncReader();
  if (!was || was.n !== n) renderPanel();   // its row in the WTS tab is marked while it is open
  $('reader').querySelector('.rdx')?.focus({ preventScroll: true });
}
function closeReader() {
  const was = S.reader; S.reader = null; syncReader(); renderPanel();
  if (was) document.querySelector(`#panel [data-task="${was.n}"], #panel [data-notes="${was.n}"]`)?.focus({ preventScroll: true });
}
function syncReader() {
  const R = S.reader, el = $('reader');
  if (!R || !cur() || cur().id !== R.sid) {
    S.reader = null; S.readerKey = null;
    if (!el.hidden) { el.hidden = true; el.innerHTML = ''; $('stage').classList.remove('reading'); }
    document.body.classList.remove('tvwide');
    return;
  }
  // wide: over the sessions list and the graph, in the layout's grid
  const home = settings.readerWide ? document.querySelector('.layout') : $('stage');
  if (el.parentElement !== home) home.appendChild(el);
  el.classList.toggle('wide', !!settings.readerWide);
  document.body.classList.toggle('tvwide', !!settings.readerWide);   // and the timeline's room: it is put away while the view is open
  const s = cur(), t = notesT(s, R.n), d = wantNotes(s.id, R.n, t);
  if (R.doc !== 'ov' && d && !d.docs?.[R.doc]) R.doc = 'ov';   // a document that is gone (or a task with none): its Overview
  const ov = R.doc === 'ov', td = ov ? wantTask(s, R.n) : undefined;
  // the task's row arriving builds the whole view again (a closed row's title and table come with it); after that the
  // Overview's parts follow it one by one (syncOverview)
  const key = [R.sid, R.n, R.doc, t, S.notes.get(s.id + '/' + R.n)?.v ?? '', ov && td ? 'T' : '', R.pic].join('|');
  if (key === S.readerKey) {   // nothing to rebuild: only the header's status moves on (its time; done at last)
    const rds = el.querySelector('.rds'), now = readerStatus(s, R.n);
    if (rds && rds.outerHTML !== now) rds.outerHTML = now;
    syncNav(el, s, R);
    if (ov) syncOverview(el, s, R, d, td);   // the Overview follows the task live, part by part
    return;
  }
  if (S.readerKey && d && key.split('|').slice(0, -1).join('|') === S.readerKey.split('|').slice(0, -1).join('|')) {
    S.readerKey = key; el.querySelector('.lightbox')?.remove();   // only the picture changed: the rest stays (and its thumbnails)
    if (R.pic != null) el.insertAdjacentHTML('beforeend', lightboxHtml(s, R, d));
    return;
  }
  const body = el.querySelector('.rdbody'), keepAt = S.readerKey && S.readerKey.split('|').slice(0, 3).join('|') === key.split('|').slice(0, 3).join('|');
  const top = body ? body.scrollTop : 0;
  S.readerKey = key; el.hidden = false; $('stage').classList.add('reading');
  el.innerHTML = readerHtml(s, R, d, td);
  fillBars(el);
  if (keepAt) el.querySelector('.rdbody').scrollTop = top;
  if (R.find && d) { headTo(el, R.find); R.find = null; }   // opened at a part (Progress: where the task stands)
}
// the reader scrolled to the heading whose words are `text` (as mdPlain gives them: compared on letters and digits)
function headTo(el, text) {
  const norm = t => String(t).replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase(), want = norm(text), b = el.querySelector('.rdbody');
  const hit = [...el.querySelectorAll('.rdart h2, .rdart .mdh')].find(x => norm(x.textContent) === want);
  if (hit && b) b.scrollTop += hit.getBoundingClientRect().top - b.getBoundingClientRect().top - 8;
}
// the status in the reader's header: an open row's, as its WTS row shows it; a closed one's outcome (History)
function readerStatus(s, n) {
  const row = anyRow(s, n);
  if (row?.hist) {   // short: why it closed is the Overview's
    const h = row.hist, when = [h.date, h.time].filter(Boolean).join(' ');
    return `<span class="rds rst c-${h.ok ? 'green' : 'slate'}" data-tip="${esc(h.why || '')}">${icon(h.ok ? 'i-done' : 'i-x')}${h.ok ? 'accepted' : 'closed'}${when ? ' · ' + esc(when) : ''}</span>`;
  }
  const st = row && rowState(s, row, S.model.now);
  return st ? `<span class="rds rst c-${st.rc}">${icon(st.ri)}${st.html}</span>` : '';
}
function readerHtml(s, R, d, td) {
  const row = anyRow(s, R.n), ov = R.doc === 'ov';
  const doc = ov ? null : d?.docs?.[R.doc] || d?.docs?.[0], p = doc && mdDoc(d, doc);
  const nd = d?.docs?.find(x => x.kind === 'notes'), np = !ov ? null : nd && mdDoc(d, nd);
  const title = row?.title || td?.title || ((p || np) && notesTitle((p || np).title)) || p?.title || '';
  const g = row?.group || td?.pri;
  let h = `<div class="rdhead"><div class="rdt"><span class="rdn">Task ${R.n}</span>${g ? `<span class="rdg c-${GROUPCOL[g] || 'slate'}">${esc(g)}</span>` : ''}${readerStatus(s, R.n)}`
    + `<span class="rdbtns" data-nav="${(nv => nv.prev + '|' + nv.next)(navOf(s, R))}">${navBtns(s, R)}<button class="iconbtn rdwide" data-rdwide aria-pressed="${!!settings.readerWide}" aria-label="Wider: over the sessions too" data-tip="${settings.readerWide ? 'Back over the graph only' : 'Wider: over the sessions list and the timeline too'}">${icon('i-fit')}</button>`
    + `<button class="iconbtn rdx" data-rdclose aria-label="Close (Esc)" data-tip="Close (Esc)">${icon('i-x')}</button></span></div>`
    + `<div class="rdtitle" id="rdTitle">${mdInline(title, null)}</div>`;
  // the tabs: the task's Overview, then its documents
  const tabs = `<button role="tab" aria-selected="${ov}" data-rdov>Overview</button>` + (d?.docs || []).map((x, i) => `<button role="tab" aria-selected="${x === doc}" data-rddoc="${i}">${esc(docLabel(x))}</button>`).join('');
  if (ov) {
    const meta = td?.task ? `queue.md row · ${kbn(td.task.length + td.state.length)}` : '';
    return h + `<div class="rdtabs" role="tablist">${tabs}<span class="rdmeta">${meta}</span></div></div>`
      + `<div class="rdbody ov">${overviewHtml(s, R, d, td)}</div>` + (d ? lightboxHtml(s, R, d) : '');
  }
  if (!d) return h + `<div class="rdtabs" role="tablist">${tabs}</div></div><div class="rdbody"><div class="empty-note">${d === undefined ? 'Loading…' : 'The notes could not be read.'}</div></div>`;
  h += `<div class="rdtabs" role="tablist">${tabs}`
    + `<span class="rdmeta">${esc(doc.name)} · updated ${hhmm(doc.mtime)}${S.model.now - doc.mtime > 86400 ? ' ' + new Date(doc.mtime * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : ''} · ${kbn(doc.size)}${doc.cut ? ' · cut at 400 KB' : ''}</span></div></div>`;
  const pics = doc.kind === 'notes' ? d.pics : [];
  const toc = p.secs.map(x => `<button${x.lv === 1 ? ' class="part"' : ''} data-rdsec="${x.slug}">${esc(mdPlain(x.h))}</button>` + x.toc.map(t => `<button class="sub" data-rdsec="${t.id}">${esc(t.text)}</button>`).join('')).join('');
  h += `<div class="rdbody"><nav class="rdtoc" aria-label="Contents">${pics.length ? `<button data-rdsec="pics">Pictures · ${pics.length}</button>` : ''}${toc}</nav><article class="md rdart">`;
  const src = i => `/api/notes-pic?s=${encodeURIComponent(s.id)}&n=${R.n}&i=${i}`;
  if (pics.length) h += `<div class="rdpics" data-sec="pics">${pics.map(x => `<button class="thumb" data-pic="${x.i}" data-tip="${esc(x.refs[0])} · ${kbn(x.size)}"><img src="${src(x.i)}" alt="" loading="lazy"><span>${esc(x.name)}</span></button>`).join('')}</div>`;
  if (p.pre) h += p.pre;
  h += p.secs.map(x => `<section data-sec="${x.slug}"${x.lv === 1 ? ' class="part"' : ''}><h2>${mdInline(x.h, null)}</h2>${x.html}</section>`).join('') + '</article></div>';
  return h + lightboxHtml(s, R, d);
}
function lightboxHtml(s, R, d) {
  const lp = R.pic != null && d.pics.find(x => x.i === R.pic);
  if (!lp) return '';
  const src = `/api/notes-pic?s=${encodeURIComponent(s.id)}&n=${R.n}&i=${lp.i}`;
  return `<div class="lightbox" data-lbclose><img src="${src}" alt="${esc(lp.name)}"><div class="lbcap"><span>${esc(lp.refs[0])} · ${kbn(lp.size)}${d.pics.length > 1 ? ` · ${lp.i + 1} of ${d.pics.length} · ← →` : ''}</span>`
    + `<a href="${src}" target="_blank" rel="noopener">open full size</a><button class="linkbtn" data-lbclose>close</button></div></div>`;
}
$('reader').addEventListener('click', e => {
  const t = e.target.closest('[data-rdclose],[data-rddoc],[data-rdov],[data-rdnav],[data-rdwide],[data-ovsel],[data-ovopen],[data-rdsec],[data-pic],[data-lbclose]');
  if (!t || (t.hasAttribute('data-lbclose') && e.target.closest('img, a'))) return;
  const R = S.reader;
  if (!R) return;
  if (t.hasAttribute('data-rdclose')) return closeReader();
  if (t.hasAttribute('data-lbclose')) { R.pic = null; return syncReader(); }
  if (t.hasAttribute('data-rdnav')) return stepTask(+t.dataset.rdnav);
  if (t.hasAttribute('data-rdwide')) { settings.readerWide = !settings.readerWide; saveSettings(); S.readerKey = null; syncReader(); $('reader').querySelector('.rdwide')?.focus({ preventScroll: true }); return; }
  if (t.dataset.ovsel) { closeReader(); return showAgent(t.dataset.ovsel); }   // an agent of the task: on the graph
  if (t.dataset.ovopen) { const n = +t.dataset.ovopen; openReader(n, 'ov'); revealRow(n); return; }   // a task it names (an old closed one too: /api/task has every row)
  if (t.hasAttribute('data-rdov')) { R.doc = 'ov'; R.pic = null; S.readerKey = null; syncReader(); $('reader').querySelector('.rdbody').scrollTop = 0; return; }
  if (t.dataset.rddoc) { R.doc = +t.dataset.rddoc; R.pic = null; R.find = t.dataset.find || null; S.readerKey = null; syncReader(); if (!R.find) $('reader').querySelector('.rdbody').scrollTop = 0; return; }
  if (t.dataset.pic) { R.pic = +t.dataset.pic; return syncReader(); }
  const sec = $('reader').querySelector(`.rdart [data-sec="${t.dataset.rdsec}"]`);
  if (sec) { const b = $('reader').querySelector('.rdbody'); b.scrollTo({ top: b.scrollTop + sec.getBoundingClientRect().top - b.getBoundingClientRect().top - 8, behavior: settings.motion === 'full' ? 'smooth' : 'auto' }); }
});
function readerKey(e) {   // true when the reader took the key
  const R = S.reader;
  if (!R) return false;
  if (e.key === 'Escape') { if (R.pic != null) { R.pic = null; syncReader(); } else closeReader(); return true; }
  if (R.pic != null && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const pics = S.notes.get(R.sid + '/' + R.n)?.d?.pics || [];
    const k = pics.findIndex(x => x.i === R.pic);
    if (pics.length) { R.pic = pics[(k + (e.key === 'ArrowRight' ? 1 : -1) + pics.length) % pics.length].i; syncReader(); }
    return true;
  }
  // ← →: the task before or after it in the WTS tab (a key with a modifier, or one in a wide table, is the browser's)
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.defaultPrevented && !e.target.closest?.('.mdtable, .splitter')) {
    stepTask(e.key === 'ArrowRight' ? 1 : -1);
    return true;
  }
  return false;
}

// ---- the task view's Overview (the user, 2026-12-04: "when I click on an item in the WTS table, nothing happens. what
// if we do a pop up that fill quite some area of the screen, to describe the detail or put essential info regards the
// task there ... the purpose is for a better viewing of the detail of each task since the agent tab's display area is
// limited"). A click on a WTS or History row opens it in the reader, over the graph, so the table stays beside it to
// pick the next one (← → step through it; the wide button takes the sessions list and the timeline's room too). On the
// left the task in its own words: its whole Task cell with each addendum in a block of its own (the row's tip held only
// its first 600 characters), its whole State, where its status file says it stands, the outcome of its notes. On the
// right how it is going: its status and times, its agents at work now, every agent it had, what it spent. Each part is
// drawn again only when it changes, and never while you are selecting text in it ----
S.taskD = new Map();   // sid/n -> { d, at, sig, busy }: /api/task, the task's whole row and every agent it had
S.ovSecs = null;       // { key, parts: Map(part -> html) }: what the Overview shows now, part by part
function wantTask(s, n) {
  const k = s.id + '/' + n, e = S.taskD.get(k), row = rowIndex(s).get(n);
  // asked again when its row moves on (its State, status) or an agent of it comes or goes; else every 15 s
  const sig = (row ? [row.status, row.state, row.kind].join('|') : 'closed') + '|'
    + (s.agents || []).filter(a => (a.task ?? a.helps) === n).map(a => a.id + (a.finished ? '.' : '')).join(',');
  if (e && (e.busy || (e.sig === sig && Date.now() - e.at < 15000))) return e.d;
  if (S.taskD.size > 40) S.taskD.clear();
  S.taskD.set(k, { d: e?.d, at: Date.now(), sig, busy: true });
  fetch(`/api/task?s=${encodeURIComponent(s.id)}&n=${n}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : r.status === 404 ? null : undefined).catch(() => undefined)
    .then(d => { S.taskD.set(k, { d: d === undefined ? e?.d ?? null : d, at: Date.now(), sig, busy: false }); syncReader(); });
  return e?.d;
}
// a task's row wherever it is: its table's (open), else History's (closed: { hist })
function anyRow(s, n) {
  const r = rowIndex(s).get(n);
  if (r) return r;
  const h = ((S.hist?.sid === s.id && S.hist.rows) || s.wts?.history || []).find(x => x.n === n);
  return h ? { n, group: h.pri, title: h.title, kind: 'closed', hist: h } : null;
}
// a WTS or History row's click: its task view (a second click on the open one closes it). Its agent is selected too,
// so the graph and the Agent tab show it once the view is closed
function openTaskRow(n, agent) {
  const R = S.reader;
  if (R && R.sid === S.sid && R.n === n) return closeReader();
  if (agent && S.sel !== agent) { S.sel = agent; unhideAgents([agent]); render(); }
  openReader(n, 'ov');
}
// the tasks in the WTS tab's order: its tables, then History while it is open
function taskSeq(s) {
  const w = s.wts;
  if (!w || w.error) return [];
  const out = groupsOf(w).flatMap(g => (w.groups[g] || []).map(r => r.n));
  if (histOpen) out.push(...((S.hist?.sid === s.id && S.hist.rows) || w.history || []).map(r => r.n));
  return [...new Set(out)];
}
function navOf(s, R) {
  const seq = taskSeq(s), i = seq.indexOf(R.n);
  return { prev: i > 0 ? seq[i - 1] : null, next: i >= 0 && i < seq.length - 1 ? seq[i + 1] : null };
}
function navBtns(s, R) {
  const { prev, next } = navOf(s, R);
  const b = (d, n, cls, word, key) => `<button class="iconbtn rdnav ${cls}" data-rdnav="${d}"${n == null ? ' disabled' : ''} aria-label="${word} task${n == null ? '' : ' ' + n}" `
    + `data-tip="${n == null ? `No ${word.toLowerCase()} task in the WTS tab` : `${word} task: ${n} (${key})`}">${icon('i-chev')}</button>`;
  return b(-1, prev, 'prev', 'Previous', '←') + b(1, next, 'next', 'Next', '→');
}
function syncNav(el, s, R) {   // the table moves on (a row done, one added): the arrows follow it
  const { prev, next } = navOf(s, R), k = prev + '|' + next, box = el.querySelector('.rdbtns');
  if (!box || box.dataset.nav === k) return;
  const had = document.activeElement?.closest?.('.rdnav')?.classList.contains('prev') ? '.prev' : document.activeElement?.closest?.('.rdnav') ? '.next' : null;
  box.querySelectorAll('.rdnav').forEach(x => x.remove());
  box.insertAdjacentHTML('afterbegin', navBtns(s, R));
  box.dataset.nav = k;
  if (had) box.querySelector('.rdnav' + had)?.focus({ preventScroll: true });
}
function stepTask(d) {
  const R = S.reader, s = cur();
  if (!R || !s) return;
  const { prev, next } = navOf(s, R), n = d < 0 ? prev : next;
  if (n == null) return;
  const on = document.activeElement?.closest?.('.rdnav') ? (d < 0 ? '.prev' : '.next') : null;
  openReader(n, R.doc === 'ov' || !notesT(s, n) ? 'ov' : 0);   // its notes when you were reading notes and it has some
  revealRow(n);
  if (on) $('reader').querySelector('.rdnav' + on + ':not([disabled])')?.focus({ preventScroll: true });
}
// the open task's row in sight in the WTS tab (after ← →): a third of the way down when it was out of view
function revealRow(n) {
  if (S.tab === 'wts') unfoldRow(n);
  const el = S.tab === 'wts' && $('row-' + n), pane = $('panel');
  if (!el) return;
  const r = el.getBoundingClientRect(), bar = document.querySelector('.jump');
  if (r.top < (bar ? bar.getBoundingClientRect().bottom : pane.getBoundingClientRect().top) || r.bottom > pane.getBoundingClientRect().bottom) belowBar(el, 'auto', true);
}

// a Task cell as the task view shows it: who queued it and when, muted; the task in paragraphs at its own labels, each
// in bold (a sentence that starts with a few words and a colon: "Meaning:", "Checked by:", "Visual task:", "In plain
// terms (#1):", as the rows of three projects write them); then each labelled part (**Addendum (the user, 2026-11-21
// 10:15):**, a lead review) in a block of its own under its label. A document of the task it names opens in its tab
const RE_TLABEL = /\*\*([^*\n]{1,140}?)\*\*/g;
const TLAB = String.raw`[A-Z][A-Za-z]+(?: [a-z]+){0,3}(?: \([^()*]{1,30}\))?:(?=\s)`;
const RE_TPARA = new RegExp(String.raw`(?<=[.!?'"”)\]]\s+)(?=${TLAB})`), RE_TLEAD = new RegExp('^' + TLAB);
function taskTextHtml(text, docs) {
  text = String(text).replace(/<br\s*\/?>/gi, '\n');
  const blocks = [];
  let at = 0, label = null, m;
  RE_TLABEL.lastIndex = 0;
  while ((m = RE_TLABEL.exec(text))) {
    const after = text[RE_TLABEL.lastIndex] === ':';
    if (!/:\s*$/.test(m[1]) && !after) continue;   // a bold word in a sentence stays in it
    blocks.push({ label, text: text.slice(at, m.index) });
    label = m[1].replace(/:\s*$/, '').trim();
    at = RE_TLABEL.lastIndex + (after ? 1 : 0);
  }
  blocks.push({ label, text: text.slice(at) });
  let queued = '', adds = 0, html = '';
  const paras = t => t.split(/\n+/).flatMap(x => x.split(RE_TPARA)).map(x => x.trim()).filter(Boolean)
    .map(x => `<p>${mdInline(x.replace(RE_TLEAD, l => `**${l}**`), null)}</p>`).join('');
  for (const b of blocks) {
    const t = b.text.trim();
    if (!b.label) {
      if (!t) continue;
      const q = t.match(/^((?:Queued|PUSHED|PUSH OVERRIDE)[^(:]*(?:\(([^)]*)\))?:)\s*/i);
      const dm = q?.[2]?.match(/(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d:\d\d))?/);
      if (dm && !queued) queued = `${+dm[2]}/${+dm[3]}${dm[4] ? ' ' + dm[4] : ''}`;
      html += (q ? `<p class="ovq">${esc(q[1].replace(/:$/, ''))}</p>` : '') + paras(q ? t.slice(q[0].length) : t);
    } else {
      if (/^addend/i.test(b.label)) adds++;
      const lead = /^(?:lead|review)/i.test(b.label), lab = b.label.replace(/^(.*?)\s*\((.*)\)$/, '$1 · $2');
      html += `<div class="ovadd${lead ? ' lead' : ''}"><div class="ovah">${esc(lab)}</div>${paras(t)}</div>`;
    }
  }
  return { html: linkDocs(html, docs), adds, queued };
}
// the paths of a task's documents, where its words name them, open that document's tab
function linkDocs(html, docs) {
  const list = (docs || []).map((x, i) => [esc(x.path), i]).filter(([p]) => p.length > 5).sort((a, b) => b[0].length - a[0].length);
  if (!list.length) return html;
  return html.replace(/(^|>)([^<]+)/g, (m0, gt, t) => {
    for (const [p, i] of list) t = t.split(p).join(`\u0001${i}\u0002`);
    return gt + t.replace(/\u0001(\d+)\u0002/g, (_, i) => `<button class="doclink" data-rddoc="${i}" data-tip="${esc(docLabel(docs[+i]))}: open it here">${esc(docs[+i].path)}</button>`);
  });
}
const ovHead = (title, right = '') => `<div class="ovh"><span>${title}</span><span class="fm">${right}</span></div>`;
function ovTask(td, row, docs) {
  const text = td?.task ?? row?.task;   // the model's first 600 characters until the whole row comes
  if (text == null) return ovHead('Task') + `<div class="empty-note">${td === undefined ? 'loading…' : 'no longer in the queue'}</div>`;
  const { html, adds, queued } = taskTextHtml(text, docs), on = td?.runs_on || row?.runs_on;
  const right = [queued ? 'queued ' + queued : '', adds ? `${adds} addend${adds === 1 ? 'um' : 'a'}` : '', on ? 'runs on ' + modelTag(on, '') : ''].filter(Boolean).join(' · ');
  return ovHead('Task', esc(right)) + `<div class="md ovtask">${html}${td ? '' : '<p class="ovcut">the rest is on its way…</p>'}</div>`;
}
function ovState(s, td, row, docs, n, now) {
  const text = td?.state ?? row?.state;
  if (!text) return '';
  const w = s.tokens?.rows?.[n]?.last;   // its latest State write, from the transcripts
  const html = String(text).replace(/<br\s*\/?>/gi, '\n').split(/\n+/).map(x => x.trim()).filter(Boolean).map(x => `<p>${mdInline(x, null)}</p>`).join('');
  return ovHead('State', w ? 'written ' + whenHM(w[0], now) : '') + `<div class="md ovstate">${linkDocs(html, docs)}</div>`;
}
// where its status file says it stands (Progress, as the Agent tab picks it), whole: the view is for reading (the
// whole file is its own tab)
function ovProgress(R, d) {
  const i = (d?.docs || []).findIndex(x => x.kind === 'status');
  if (i < 0) return '';
  const doc = d.docs[i], c = curSection(doc), at = c.h ? ` data-find="${esc(mdPlain(c.h))}"` : '';
  return ovHead('Progress', `<button class="doclink" data-rddoc="${i}"${at} data-tip="${esc(doc.path)}: read it here">${esc(docShort(doc.path))}</button> · updated ${whenHM(doc.mtime, S.model.now)}`)
    + (c.h ? `<div class="ovsub">${mdInline(c.h, null)}</div>` : '') + `<div class="md ovdoc">${c.html}</div>`;
}
// the outcome of its notes (the parts the Agent tab opens first), whole, and their pictures; the whole notes are the
// Notes tab (the user, 2026-12-04: "'show all of the outcome', remove it, make the content default expanded. also,
// maybe remove the 'read the notes', since it is in the tab")
function ovNotes(R, d, s) {
  const i = (d?.docs || []).findIndex(x => x.kind === 'notes');
  if (i < 0) return '';
  const doc = d.docs[i], p = mdDoc(d, doc), pics = d.pics || [];
  const body = p.secs.filter(x => x.def).map(x => `<div class="ovsub">${mdInline(x.h, null)}</div>${x.html}`).join('');
  const src = x => `/api/notes-pic?s=${encodeURIComponent(s.id)}&n=${R.n}&i=${x.i}`;
  return ovHead('Notes', `<button class="doclink" data-rddoc="${i}" data-tip="Read all of ${esc(doc.name)}">${esc(doc.name)}</button> · updated ${whenHM(doc.mtime, S.model.now)}`)
    + (pics.length ? `<div class="rdpics ovpics">${pics.slice(0, 8).map(x => `<button class="thumb" data-pic="${x.i}" data-tip="${esc(x.refs[0])} · ${kbn(x.size)}"><img src="${src(x)}" alt="" loading="lazy"><span>${esc(x.name)}</span></button>`).join('')}${pics.length > 8 ? `<button class="linkbtn more" data-rddoc="${i}">+${pics.length - 8} more</button>` : ''}</div>` : '')
    + (body ? `<div class="md ovdoc">${body}</div>` : '');
}
function ovStatus(s, n, row, st, td, now) {
  const w = s.wts || {}, open = row && !row.hist ? row : null, g = row?.group || td?.pri, kv = [];
  let big = st ? `<span class="rst c-${st.rc}">${icon(st.ri)}${st.html}</span>` : readerStatus(s, n).replace('class="rds ', 'class="');
  if (row?.hist?.why) {   // why it closed: the user's words, or the reason, a task it went into a link to that task
    const to = !row.hist.ok && row.hist.why.match(/^(.*?)\b((?:folded into|superseded by|moved to)\s+#?(\d{1,4}))\b(.*)$/i);
    big += `<div class="ovwhy">${row.hist.ok ? `the user: “${esc(row.hist.why)}”` : to ? `${esc(to[1])}<button class="doclink" data-ovopen="${to[3]}" data-tip="Open task ${to[3]}">${esc(to[2])}</button>${esc(to[4])}` : esc(row.hist.why)}</div>`;
  }
  if (g) {
    const gh = open && w.groups?.[g] ? groupHead(w, g) : null, lt = open && w.groups?.[g] ? limitTag(w, g) : null;   // a closed task's table now says nothing of it
    kv.push(['Table', `<span class="c-${GROUPCOL[g] || 'slate'} ovg">${esc(g)}</span>${gh ? ' · ' + esc(gh.text) : ''}${lt ? ' · ' + esc(lt.text) : ''}`]);
  }
  const on = open?.runs_on || td?.runs_on;
  if (on) kv.push(['Runs on', esc(modelTag(on, ''))]);
  if (open?.held) kv.push(['Held', `${esc(g)} starts nothing new (its max is 0)`]);
  else if (open?.kind === 'queued') {
    const q = (w.groups[g] || []).filter(r => r.kind === 'queued' && !r.held), i = q.findIndex(r => r.n === n);
    if (i >= 0) kv.push(['In line', i === 0 ? `next in ${esc(g)}` : `${i} ahead of it in ${esc(g)}`]);
  }
  // what it waits for, spelled out (the user, 2026-12-06: "when the mouse hover on it, or click on to show the overview,
  // we didn't see this waiting message"): each task still in the tables, a link to it with its title and status, then
  // the State's reason ("builds on their override, …"); or the free slot its full table lacks
  const qw = open ? queueWait(w, open) : null;
  if (qw?.dep) {
    const all = Object.values(w.groups || {}).flat();
    const why = String(open.state || '').split(/:\s+/).slice(1).join(': ').trim();   // the State's words after its head
    kv.push(['Waits for', qw.dep.map(d => {
      const x = all.find(r => r.n === d), xs = x && rowState(s, x, now);
      return `<div class="ovdep"><button class="doclink" data-ovopen="${d}" data-tip="Open task ${d}">${d}</button>`
        + (x ? ` ${esc(x.title)} <span class="rst c-${xs.rc}">${icon(xs.ri)}${xs.html}</span>` : '') + '</div>';
    }).join('') + (why ? `<div class="ovdet">${esc(why)}</div>` : '')]);
  } else if (qw?.full) kv.push(['Waits for', `a free slot in ${esc(g)}: ${qw.full.running} of ${qw.full.max} running${qw.next ? ' · it is next' : ''}`]);
  const run = st?.run;
  if (run?.born && open && open.kind !== 'queued') {
    const end = open.kind === 'active' || !run.last_ts ? null : run.last_ts;
    kv.push(['Worked', `${whenHM(run.born, now)}–${end ? whenHM(end, now) : 'now'} · <b>${dur((end || now) - run.born)}</b>`]);
  }
  if (st?.a) {
    const mine = heldBy(w, st.a.id);
    if (mine.length) kv.push(['Window', `${icon('i-lock')} ${holdsText(w, mine)} · ${dur(now - heldSince(w, mine))}`]);
  }
  if (open && RE_TO_REVIEW_ROW.test(open.status)) kv.push(['Review', 'done: waits for the lead\'s review']);
  if (td?.acc && !row?.hist) kv.push([/^n\/a/i.test(td.acc) ? 'Closed' : 'Accepted', esc(td.acc)]);
  return ovHead('Status') + `<div class="ovbig">${big}</div>` + (kv.length ? `<div class="ovkv">${kv.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('')}</div>` : '');
}
// its agents at work now: its own, then the helpers working for it (as the WTS row lists them); a name shows it on the graph
function ovNow(s, n, row, a, now) {
  const crew = (crewOf(s).byTask.get(n) || []).map(c => c.a).filter(c => !c.finished && c.id !== a?.id);
  const live = [a && !a.finished ? a : null, ...crew].filter(Boolean);
  if (!live.length) return '';
  return ovHead('At work now', live.length > 1 ? `${live.length} agents` : '') + live.map(x => {
    const [ai, ac] = stLook(x.state), am = markOf(x), pct = x.ctx_max ? x.ctx / x.ctx_max : 0;
    const col = x === a ? GROUPCOL[row?.group] || 'slate' : roleCol(x.role);
    const fm = isFable(x.model) ? `<span class="fmark" data-tip="${esc(`f: runs on ${modelName(x.model)}`)}">f</span>` : '';
    const meta = [modelName(x.model), x.born ? 'started ' + whenHM(x.born, now) : '', 'active ' + ago(x.last_ts, now),
      pct ? `context ${Math.round(pct * 100)}%` : '', x.tokens?.v ? tfmt(x.tokens.v[3]) + ' out' : ''].filter(Boolean).join(' · ');
    return `<div class="ovag"><div class="ovagh"><button class="linkbtn nm c-${col}" data-ovsel="${esc(x.id)}" data-tip="Show ${esc(x.label)} on the graph">${esc(x.label)}</button>${fm}`
      + `<span class="${am ? 'mk s-' + am : 'c-' + ac} ovst">${icon(am ? MARK[am] : ai)}<span>${esc(x.state.label)}</span></span></div>`
      + (x.state.detail ? `<div class="ovdet">${esc(x.state.detail)}</div>` : '') + `<div class="ovmeta">${esc(meta)}</div>`
      + (x.said ? `<div class="ovsaid">${esc(x.said)}</div>` : '') + '</div>';
  }).join('');
}
// every agent it had, newest first: when each ran, how it ended, its last word to the lead
function ovTeam(td, row, a, now) {
  const team = td?.team;
  if (!team?.length) return '';
  const own = team.filter(x => x.own).length;
  return ovHead(`Agents · ${team.length}`, own && own < team.length ? `${own} its own · ${team.length - own} helping` : '')
    + '<div class="team ovteam">' + team.map(x => teamRow(x, a?.id, row?.group || td?.pri, now, 'data-ovsel')).join('') + '</div>';
}
function ovTokens(s, n) {
  const t = s.tokens?.tasks?.[n];
  if (!t?.v) return '';
  return ovHead('Tokens', `${t.agents} agent${t.agents === 1 ? '' : 's'}`) + `<div class="ovtok">`
    + TOKKINDS.map(([k, name]) => `<span data-tip="${esc(name + ': ' + exact(tokOf(t.v, k)))}"><small>${name}</small><b>${tfmt(tokOf(t.v, k))}</b></span>`).join('') + '</div>';
}
// the Overview's parts, each in its column: [{ k, col, html }]
function ovParts(s, R, d, td) {
  const now = S.model.now, n = R.n, row = anyRow(s, n), open = row && !row.hist ? row : null;
  const st = open ? rowState(s, open, now) : null, docs = d?.docs || [], parts = [];
  const put = (k, col, html) => { if (html) parts.push({ k, col, html }); };
  put('task', 'l', ovTask(td, open, docs));
  put('state', 'l', ovState(s, td, open, docs, n, now));
  put('prog', 'l', ovProgress(R, d));
  put('notes', 'l', ovNotes(R, d, s));
  put('status', 'r', ovStatus(s, n, row, st, td, now));
  put('now', 'r', ovNow(s, n, open, st?.a, now));
  put('team', 'r', ovTeam(td, row, st?.a, now));
  put('tokens', 'r', ovTokens(s, n));
  return parts;
}
function overviewHtml(s, R, d, td) {
  const parts = ovParts(s, R, d, td);
  S.ovSecs = { key: R.sid + '/' + R.n + ':' + parts.map(p => p.k).join(','), parts: new Map(parts.map(p => [p.k, p.html])) };
  const col = c => parts.filter(p => p.col === c).map(p => `<section class="ovs" data-ov="${p.k}">${p.html}</section>`).join('');
  return `<div class="ovcol ovl">${col('l')}</div><div class="ovcol ovr">${col('r')}</div>`;
}
// the Overview kept up with the task: only the parts that changed are drawn again, a part you are selecting text in later
function syncOverview(el, s, R, d, td) {
  const body = el.querySelector('.rdbody.ov');
  if (!body) return;
  const parts = ovParts(s, R, d, td), old = S.ovSecs;
  if (!old || old.key !== R.sid + '/' + R.n + ':' + parts.map(p => p.k).join(',')) {   // a part came or went: all of it again, at the same place
    const top = body.scrollTop;
    body.innerHTML = overviewHtml(s, R, d, td); fillBars(body); body.scrollTop = top;
    return;
  }
  const sel = getSelection();
  for (const p of parts) {
    if (old.parts.get(p.k) === p.html) continue;
    const sec = body.querySelector(`[data-ov="${p.k}"]`);
    if (!sec || (sel && !sel.isCollapsed && sec.contains(sel.anchorNode))) continue;
    sec.innerHTML = p.html; fillBars(sec); old.parts.set(p.k, p.html);
  }
}

// ---- the Task section's whole State (the row's first 300 characters ride in the model; the whole comes with the
// agent's detail) and every agent the task had: its own agents (a designer handing over to a fresh one at its context
// limit) and its helpers (a critic), newest first, each with when it ran and how it ended (the user, 2026-11-19) ----
function stateHtml(id, text) {
  if (!text) return '';
  const open = isOpen(id, 'tstate', false), long = text.length > 240 || text.split('\n').length > 3;
  return `<div class="tstate${open || !long ? '' : ' clamp3'}">${dimPaths(esc(text))}</div>`
    + (long ? `<button class="linkbtn more" data-fold="tstate" data-k="m-tstate">${open ? 'less' : 'the whole State'}</button>` : '');
}
// one agent a task had: when it ran, how long, how it ended (its last word to the lead under it). sel: the attribute
// its name's button carries (the Agent tab selects it; the task view closes and shows it on the graph)
function teamRow(x, id, group, now, sel = 'data-select') {
  const col = x.own ? GROUPCOL[group] || 'slate' : ROLECOL.helper;
  const t1 = x.live ? now : x.last || x.first, end = x.live ? x.state || 'at work' : x.stopped ? 'stopped by you'
    : x.end?.kind === 'handback' ? 'handed back' : x.done ? 'finished' : x.state || 'ended';
  const when = whenHM(x.first, now) + (x.live ? '' : '–' + (sameDay(x.first, t1) ? hhmm(t1) : whenHM(t1, now)));
  const tip = [x.desc, [modelName(x.model), x.replies ? x.replies + ' replies' : '', x.out ? tfmt(x.out) + ' out' : ''].filter(Boolean).join(' · '),
    x.ctx ? `its context at its last reply: ${kfmt(x.ctx)}` : '', x.end ? `${x.end.kind === 'handback' ? 'its hand-back' : 'its last word to the lead'}, ${whenHM(x.end.t, now)}: ${x.end.text}` : '',
    x.shown ? 'click: show it' : 'no longer in view'].filter(Boolean).join('\n');
  const nm = x.shown ? `<button class="linkbtn nm c-${col}" ${sel}="${esc(x.id)}">${esc(x.name)}</button>` : `<span class="nm c-${col}">${esc(x.name)}</span>`;
  return `<div class="tmrow${x.id === id ? ' me' : ''}${x.live ? ' live' : ''}" data-tip="${esc(tip)}">${nm}<span class="tw">${when}</span><span class="td">${dur(t1 - x.first)}</span>`
    + `<span class="te">${esc(end)}${x.ctx ? ' · ' + kfmt(x.ctx) : ''}</span>${x.end && !x.live ? `<span class="tn">${esc(x.end.text)}</span>` : ''}</div>`;
}
function teamHtml(id, team, row, now) {
  if (!team || team.length < 2) return '';          // itself alone: nothing to list
  const open = isOpen(id, 'team', true), all = isOpen(id, 'team-all', false), own = team.filter(x => x.own).length;
  let h = foldBtn('team', open, `Agents · ${team.length}`, own && own < team.length ? `${own} its own · ${team.length - own} helping` : '');
  if (!open) return h;
  h += '<div class="team">' + (all ? team : team.slice(0, 6)).map(x => teamRow(x, id, row.group, now)).join('') + '</div>';
  if (team.length > 6) h += `<button class="linkbtn more" data-fold="team-all" data-k="m-team">${all ? 'the newest 6' : `+${team.length - 6} more`}</button>`;
  return h;
}

// ---- Progress: the part of the task's own status file that says where it stands now (a long task keeps
// .autopilot/<folder>/status.md, named in its agents' briefs: model._docs_pass). Which part: the heading with the newest
// date ("Update 2026-11-19 21:00 (lp42b)", "State, 2026-10-30 20:21"); with none, the last "where it stands",
// "handover" or "status" heading; else the first section. "Read" opens the whole file in the reader at that part ----
const RE_HDATE = /(\d{4})-(\d\d)-(\d\d)(?:[ T,]+(?:at\s+)?(\d{1,2}):(\d\d))?/;
const RE_HNOW = /where (?:it|things|the work) stands?|standing|hand-?over|hand-?off|\bstate\b|\bstatus\b|\bupdate\b|progress/i;
function curSection(doc) {
  if (doc._cur) return doc._cur;
  const lines = doc.text.replace(/\r/g, '').split('\n'), heads = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*```/.test(l)) fence = !fence;
    const m = !fence && l.match(/^(#{1,4})\s+(.*?)\s*#*\s*$/);
    if (m) heads.push({ i, lv: m[1].length, h: m[2] });
  });
  const parts = heads.filter((x, k) => !(k === 0 && x.lv === 1 && !lines.slice(0, x.i).some(l => l.trim())));   // not the title
  let pick = null, best = '';
  for (const x of parts) {
    const m = x.h.match(RE_HDATE);
    const k = m && `${m[1]}${m[2]}${m[3]}${m[4] ? m[4].padStart(2, '0') + m[5] : '0000'}`;
    if (k && k >= best) { best = k; pick = x; }     // a tie goes to the later one (a part's own "where it stands")
  }
  pick = pick || parts.filter(x => RE_HNOW.test(x.h)).pop() || parts.find(x => x.lv <= 2) || null;
  const end = pick && heads.find(x => x.i > pick.i && x.lv <= pick.lv);
  const body = (pick ? lines.slice(pick.i + 1, end ? end.i : lines.length) : lines).slice(0, 400);
  return (doc._cur = { h: pick ? pick.h : '', html: mdBlocks(body, null, [], 'pg'), long: body.filter(l => l.trim()).length > 14 });
}
const docFolder = p => { const seg = String(p || '').split('/'); return seg.length > 1 ? seg[seg.length - 2] : ''; };
const docShort = p => String(p || '').split('/').slice(-2).join('/');
function progressHtml(s, n, id, now) {
  const pg = n.progress;
  if (!pg) return '';
  const d = wantNotes(s.id, pg.n, Math.max(notesT(s, pg.n) || 0, pg.t || 0));
  const i = d?.docs ? d.docs.findIndex(x => x.path === pg.path) : -1, doc = i >= 0 ? d.docs[i] : null;
  let h = secH('prog', 'Progress', doc ? `<span data-tip="${esc(pg.path)}">${esc(docShort(pg.path))}</span> · updated ${whenHM(doc.mtime, now)}` : esc(docShort(pg.path)));
  if (!doc) return h + `<div class="empty-note">${d === undefined ? 'loading…' : 'could not be read'}</div>`;
  const c = curSection(doc), open = isOpen(id, 'prog', false);
  h += `<div class="notes prog">${c.h ? `<div class="ntitle">${mdInline(c.h, null)}</div>` : ''}<div class="md${open || !c.long ? '' : ' pclamp'}">${c.html}</div></div>`;
  // in violet, apart from the panel's other "show all" links: the one visited most (the user, 2026-11-19)
  if (c.long) h += `<button class="linkbtn more progmore" data-fold="prog" data-k="m-prog">${open ? 'show less' : 'show all of this part'}</button>`;
  // the reader: this file at this part, then the task's other documents (a journal at its newest entry)
  const at = x => { const h0 = x === doc ? c.h : x.kind === 'journal' ? curSection(x).h : ''; return h0 ? ` data-find="${esc(mdPlain(h0))}"` : ''; };
  const others = d.docs.map((x, j) => [x, j]).filter(([x]) => x !== doc && x.kind !== 'notes');
  return h + `<div class="nfoot"><button class="linkbtn" data-notes="${pg.n}" data-doc="${i}"${at(doc)} data-k="n-prog">${icon('i-doc')}Read ${esc(doc.name)}</button>`
    + others.map(([x, j]) => `<button class="linkbtn" data-notes="${pg.n}" data-doc="${j}"${at(x)}>${esc(docLabel(x))}</button>`).join('') + '</div>';
}

function agentPanel(s, id) {
  const now = S.model.now;
  const n = nodeById(s, id) || nodeById(s, 'lead');
  const isLead = id === 'lead' || !n.id || n.id === 'lead';
  const aid = isLead ? 'lead' : n.id;
  wantDetail(s, aid);
  const d = S.det?.key === s.id + '/' + aid ? S.det.d : null;
  const st = n.state || { key: 'unknown', label: '?' };
  const [si, sc] = stLook(st);
  const col = isLead ? 'cyan' : ROLECOL[n.role] || 'violet';
  const fin = !isLead && (n.finished || st.key === 'dead');
  const pct = n.ctx_max ? n.ctx / n.ctx_max : 0, lvl = pct >= .9 ? 'crit' : pct >= .8 ? 'warn' : '';
  // its task: its own row's, or (a helper, a critic) the one it helps
  const tn = isLead ? null : n.task ?? n.helps, row = tn != null ? rowIndex(s).get(tn) : null;
  const label = isLead ? s.project : n.label;
  const nameOf = x => x === 'lead' ? 'lead' : ((s.agents || []).find(a => a.id === x)?.label || x.slice(0, 7));
  const tk = isLead ? s.lead?.tokens : n.tokens;
  const tipId = isLead ? `pid ${s.pid}` : `${n.role}${n.name ? ' · "' + n.name + '"' : ''} · ${n.id}`;
  let h = `<div class="ptitle c-${col}"><svg class="hx" viewBox="-10 -10 20 20"><polygon points="${hexPts(8.5)}"/></svg><span data-tip="${esc(tipId)}">${esc(label)}</span>
    <span class="s c-${sc}">${icon(si)}${esc(fin ? 'finished ' + hhmm(n.last_ts) : st.label)}</span></div>`;
  h += `<div class="pmeta tight">${isLead ? esc(s.title || '') + ' · ' : (shortDesc(n.desc, n.label) ? esc(shortDesc(n.desc, n.label)) + ' · ' : '')}${esc(modelName(n.model) || 'model ?')}</div>`;
  const out = tk && tk.n ? `<button class="linkbtn tkline" data-tktab="1" data-tip="${esc(tokTip(isLead ? 'lead' : n.label, tk) + '\nclick: the Tokens tab')}">${tfmt(tk.v[3])} out</button>` : '';
  if (!isLead) {
    const from = `from <button class="linkbtn" data-select="${esc(n.parent)}">${esc(nameOf(n.parent))}</button>${n.depth > 1 ? ` (depth ${n.depth})` : ''}`;
    const t0 = d?.brief?.t || n.born;
    h += fin ? `<div class="pmeta">${from} · ran ${hhmm(t0)}–${hhmm(n.last_ts)} · ${dur(n.last_ts - t0)}${out ? ' · ' + out : ''}</div>`
             : `<div class="pmeta">${from}${t0 ? ' · started ' + hhmm(t0) : ''} · active ${ago(n.last_ts, now)}</div>`;
  } else {
    h += `<div class="kv"><span>Session</span><span>${esc(s.status)} since ${hhmm(s.status_since)} · active ${ago(n.last_ts, now)}</span>`;
    h += `<span>Pane</span><span>${s.host ? esc(s.host) + ' · ' : ''}${s.tmux ? 'tmux ' + esc(s.tmux.session) + ':' + esc(s.tmux.pane) : 'not in tmux'}</span>`;
    h += `<span>Perms</span><span>${s.perm_mode ? esc(s.perm_mode) + ' · ' : ''}v${esc(s.version)} · pid ${s.pid}</span></div>`;
  }
  const context = () => secH('ctx', 'Context') + pbar(pct, lvl)
    + `<div class="ctxl"><span>${n.ctx ? kfmt(n.ctx) + ' / ' + kfmt(n.ctx_max) + ' · ' + Math.round(pct * 100) + '%' : 'not known yet'}${(n.compactions || []).length ? ' · compacted ' + n.compactions.length + '×' : ''}</span>${out}</div>`;
  const mine = d?.task_n === tn;   // the detail is of this task (it may lag a moment behind a new selection)
  const task = () => row ? secH('task', 'Task') + `<div class="taskcell${fin ? ' one' : ''}"><button class="linkbtn tnum" data-task="${row.n}" data-tip="Task ${row.n}: its whole text, its agents and documents, over the graph">${row.n}</button> <span class="pmeta">${esc(row.group)}</span> ${esc(row.title)}${fin ? '' : (x => `<div class="pmeta rst c-${x.rc}">${icon(x.ri)}${x.html}</div>`)(rowState(s, row, now))}`
    + stateHtml(aid, mine ? d.task_state : null) + '</div>' + teamHtml(aid, mine ? d.team : null, row, now) : '';
  const progress = () => progressHtml(s, n, aid, now);
  const brief = () => textFold(aid, 'brief', `Brief${d?.brief?.t ? ' · ' + hhmm(d.brief.t) : ''}`, d?.brief, false, true);
  const report = () => textFold(aid, 'rep', `Report${d?.rounds > 1 ? ' · round ' + d.rounds : ''} · ${hhmm(d?.report?.t)}${fin ? ' · final' : ''}`, d?.report, fin, false);
  const said = () => n.said ? secH('said', 'Last said') + `<div class="said">${esc(n.said)}</div>` : '';
  if (isLead) {
    h += nowBlock(s, n, st, d, now, sc);
    for (const x of (s.lead?.notices || [])) h += `<div class="alert amber"><div class="ad">${hhmm(x.t)} · ${esc(x.text)}</div></div>`;
    h += said() + context() + filesHtml(aid, d) + toolsHtml(s, n, d, false) + msgsHtml(s, n, true);
  } else if (fin) {
    h += report() + progress() + notesHtml(s, n, true) + filesHtml(aid, d) + troubleHtml(d?.trouble) + task() + brief() + toolsHtml(s, n, d, true) + msgsHtml(s, n, false);
  } else {
    h += nowBlock(s, n, st, d, now, sc) + (n.role === 'helper' ? said() : '') + task() + progress() + brief() + context() + report()
      + notesHtml(s, n, false) + filesHtml(aid, d) + toolsHtml(s, n, d, false) + msgsHtml(s, n, false);
  }
  return h;
}

function toName(s, to) {
  if (to === 'main' || to === 'lead') return 'lead';
  const a = (s.agents || []).find(x => x.id === to || x.name === to);
  return a ? a.label : to;
}

// ---- tokens: output is the headline (what the model wrote); fresh input and cache reads each on their own scale ----
const TOKKINDS = [['out', 'Output'], ['fresh', 'Fresh in'], ['read', 'Cache read']];
const tokOf = (v, k) => k === 'out' ? v[3] : k === 'fresh' ? v[0] + v[1] : v[2];
const ROLEORDER = ['lead', 'worker', 'mp', 'lp', 'ag', 'helper'];
const ROLENAME = { lead: 'lead', worker: 'HP', mp: 'MP', lp: 'LP', ag: 'AG', helper: 'helpers' };
const roleCol = r => r === 'lead' ? 'cyan' : ROLECOL[r] || 'violet';
const spanName = s => s < 3600 ? `${s / 60}m` : `${s / 3600}h`;
function tokTip(name, t) {
  const v = t.v;
  return `${name}${t.model ? ' · ' + modelName(t.model) : ''}\nOutput ${exact(v[3])} (thinking included)\nFresh in ${exact(v[0] + v[1])} (input ${exact(v[0])} + cache write ${exact(v[1])})\nCache read ${exact(v[2])}${t.n ? `\n${exact(t.n)} replies` : ''}${t.cx ? ' · ' + t.cx + ' compactions' : ''}`;
}
// a list sorted by size, except while the pointer is on it: then rows keep their places (new ones go last)
function holdOrder(key, items, id, val) {
  let out = items.slice().sort((a, b) => val(b) - val(a) || String(id(a)).localeCompare(String(id(b))));
  if (S.tokHold && S.tokOrder[key].length) {
    const prev = S.tokOrder[key], at = x => { const i = prev.indexOf(id(x)); return i < 0 ? 1e9 : i; };
    out = items.slice().sort((a, b) => at(a) - at(b));
  }
  S.tokOrder[key] = out.map(id);
  return out;
}
const tkBar = (frac, col) => `<svg class="tkbar"><rect class="bg" width="100%" height="6" rx="3"/><rect class="fg c-${col}" width="${(frac > 0 ? Math.max(1, frac * 100) : 0).toFixed(1)}%" height="6" rx="3"/></svg>`;
function tokensPanel(s) {
  const T = s.tokens, k = S.tokKind, kname = (TOKKINDS.find(x => x[0] === k) || TOKKINDS[0])[1];
  if (!T || !T.n) return '<div class="empty-note">No replies counted yet.</div>';
  const v = T.v;
  let h = '<div class="sec">Tokens · this session</div><div class="tktiles">';
  for (const [id, name] of TOKKINDS) {
    const tip = `${name}: ${exact(tokOf(v, id))}` + (id === 'fresh' ? `\ninput ${exact(v[0])} + cache write ${exact(v[1])}` : id === 'out' ? '\nthinking included' : '\nthe context, read again from the cache on every reply');
    h += `<button class="tktile${id === k ? ' on' : ''}" data-tk="${id}" aria-pressed="${id === k}" data-tip="${esc(tip)}"><span>${name}</span><b>${tfmt(tokOf(v, id))}</b></button>`;
  }
  const hit = v[2] / Math.max(1, v[0] + v[1] + v[2]);
  h += `</div><div class="pmeta">${exact(T.n)} replies · cache hit ${(hit * 100).toFixed(1)}%${T.cx ? ' · ' + T.cx + ' compactions' : ''}${T.ready ? '' : ' · counting…'}</div>`;

  // the split by role
  const byRole = {};
  for (const a of T.agents) byRole[a.role] = (byRole[a.role] || 0) + tokOf(a.v, k);
  const sum = Object.values(byRole).reduce((x, y) => x + y, 0) || 1;
  h += '<svg class="tkroles" viewBox="0 0 1000 8" preserveAspectRatio="none">';
  let x = 0;
  for (const r of ROLEORDER) if (byRole[r]) { const w = byRole[r] / sum * 1000; h += `<rect class="c-${roleCol(r)}" x="${x.toFixed(1)}" width="${Math.max(1, w - 3).toFixed(1)}" height="8"/>`; x += w; }
  h += '</svg><div class="tklegend">';
  for (const r of ROLEORDER) if (byRole[r]) h += `<span class="c-${roleCol(r)}" data-tip="${esc(ROLENAME[r] + ': ' + exact(byRole[r]) + ' · ' + (byRole[r] / sum * 100).toFixed(1) + '%')}"><i></i>${ROLENAME[r]} ${tfmt(byRole[r])}</span>`;
  h += '</div>';

  // per minute, stacked by role, over the timeline's span
  const span = settings.span, binS = span <= 7200 ? 60 : 180, bins = Math.round(span / binS), now = S.model.now;
  const end = Math.floor(now / 60) * 60 + 60, start = end - bins * binS;
  const cells = Array.from({ length: bins }, () => ROLEORDER.map(() => 0));
  const ki = k === 'out' ? 4 : k === 'fresh' ? 2 : 3;
  for (const row of T.series.rows) {
    const b = Math.floor((T.series.t0 + row[0] * 60 - start) / binS), ri = ROLEORDER.indexOf(T.series.roles[row[1]]);
    if (b >= 0 && b < bins && ri >= 0) cells[b][ri] += row[ki];
  }
  const per = binS / 60, tot = cells.map(c => c.reduce((p, q) => p + q, 0) / per), peak = Math.max(...tot);
  h += `<div class="sec tkhead"><span>${kname} per minute · last ${spanName(span)}</span><span>${peak ? 'peak ' + tfmt(peak) + '/min' : 'none yet'}</span></div>`;
  h += `<svg class="tkchart" viewBox="0 0 ${bins * 10} 72" preserveAspectRatio="none"><line class="peak" x1="0" x2="${bins * 10}" y1="1.5" y2="1.5"/>`;
  cells.forEach((c, b) => {
    const last = b === bins - 1;
    let y = 72;
    if (peak) for (let ri = 0; ri < ROLEORDER.length; ri++) {
      const hh = c[ri] / per / peak * 70;
      if (hh <= 0) continue;
      y -= hh;
      h += `<rect class="c-${roleCol(ROLEORDER[ri])}${last ? ' now' : ''}" x="${b * 10 + 1}" y="${y.toFixed(2)}" width="8" height="${hh.toFixed(2)}"/>`;
    }
    const parts = ROLEORDER.map((r, ri) => c[ri] ? `${ROLENAME[r]} ${tfmt(c[ri] / per)}` : '').filter(Boolean).join(' · ');
    h += `<rect class="hit" x="${b * 10}" y="0" width="10" height="72" data-tip="${esc(`${hhmm(start + b * binS)} · ${tfmt(tot[b])} ${kname.toLowerCase()}/min${last ? ' (this minute so far)' : ''}${parts ? '\n' + parts : ''}`)}"/>`;
  });
  h += `</svg><div class="tkaxis"><span>${hhmm(start)}</span><span>now</span></div>`;

  // by agent: the lead and every agent the session had, finished ones too (they really spent it)
  const agents = holdOrder('agents', T.agents, a => a.id, a => tokOf(a.v, k));
  const top = Math.max(1, ...agents.map(a => tokOf(a.v, k)));
  h += `<div class="sec">By agent · ${kname}</div><div class="tklist">`;
  for (const a of agents.slice(0, S.tokAll ? agents.length : 12)) {
    const col = roleCol(a.role), name = `${a.finished ? icon('i-done') : ''}<span>${esc(a.label)}</span>`;
    h += `<div class="tkrow${a.id === S.sel ? ' sel' : ''}${a.finished ? ' fin' : ''}" data-tip="${esc(tokTip(a.label, a) + (a.finished ? '\nfinished' : ''))}">`
      + (a.shown ? `<button class="nm c-${col}" data-select="${esc(a.id)}">${name}</button>` : `<span class="nm c-${col}">${name}</span>`)
      + `${tkBar(tokOf(a.v, k) / top, col)}<span class="val">${tfmt(tokOf(a.v, k))}</span></div>`;
  }
  h += '</div>';
  if (agents.length > 12) h += `<button class="linkbtn more" data-tkall="1">${S.tokAll ? 'show the top 12' : `+ ${agents.length - 12} more · show all`}</button>`;

  // by WTS task: its own agents and the helpers they spawned
  const rows = rowIndex(s), tasks = Object.entries(T.tasks || {}).map(([n, t]) => ({ n: +n, ...t, row: rows.get(+n) }));
  if (tasks.length) {
    const tl = holdOrder('tasks', tasks, t => t.n, t => tokOf(t.v, k)), ttop = Math.max(1, ...tl.map(t => tokOf(t.v, k)));
    h += `<div class="sec">By task · ${kname}</div><div class="tklist">`;
    for (const t of tl.slice(0, S.tokAll ? tl.length : 8)) {
      const col = GROUPCOL[t.row?.group] || 'slate', ag = t.row?.agent;
      const tip = `${t.n} · ${t.row?.title || ''}\n${t.agents} agent${t.agents === 1 ? '' : 's'}${tokTip('', { v: t.v })}`;
      const inner = `<b class="c-${col}">${t.n}</b><span>${esc(t.row?.title || '')}</span>`;
      h += `<div class="tkrow task" data-tip="${esc(tip)}">`
        + (ag ? `<button class="nm" data-select="${esc(ag)}">${inner}</button>` : `<span class="nm">${inner}</span>`)
        + `${tkBar(tokOf(t.v, k) / ttop, col)}<span class="val">${tfmt(tokOf(t.v, k))}</span></div>`;
    }
    h += '</div>';
    if (tasks.length > 8 && !S.tokAll) h += `<button class="linkbtn more" data-tkall="1">+ ${tasks.length - 8} more · show all</button>`;
  }
  return h;
}
document.addEventListener('mouseover', e => { S.tokHold = !!e.target.closest('.tklist'); });   // rows hold still under the pointer

const LIVEKIND = ['active', 'paused', 'parked', 'asks'];
// a WTS row's status with its time made useful. In progress reads as its icon, the start and how long so far
// ("▶ 17:24 · 3h 41m": the icon and the green pill already say "in progress", the tooltip has the State's words);
// paused and asking read as their icon too, parked keeps its word (its icon is queued's), all say for how long
// ("⏸ 23:12 · 22h 5m"); done reads as its ✓, when it was marked done and how long the work took ("✓ 21:40 · 1h 59m").
// The State has HH:MM only: its day is the day of the row's latest State write (read from the transcripts), else, for
// a done row, of its run's last step, else today (yesterday when later than now); a day that is not today is shown
// ("24 Oct 15:06"). The start and the length come from the task's latest run (taskRun).
function atHM(hm, near, now) {   // the time HH:MM nearest `near` (default now) that is not in the future
  const [h, m] = hm.split(':').map(Number), ref = near ?? now;
  const c = [-1, 0, 1].map(k => { const d = new Date(ref * 1000); d.setDate(d.getDate() + k); d.setHours(h, m, 0, 0); return d / 1000; });   // calendar days: DST-safe
  const past = c.filter(t => t <= now + 60);
  return (past.length ? past : c).reduce((a, t) => Math.abs(t - ref) < Math.abs(a - ref) ? t : a);
}
const sameDay = (a, b) => new Date(a * 1000).toDateString() === new Date(b * 1000).toDateString();
// another day's time with its month/day in front, "11/14 20:51" (the user, 2026-11-15: "do not use the "14 Nov 20: 51"
// FORMAT, use a shorter format like 11/10 20:51 to save space"); today's is HH:MM alone
// the two-pill first line always has the day, today's too, so every first pill reads alike (the user, 2026-11-15: "add
// today's date their, so all the first pill looks like the same width")
const whenMD = t => { const d = new Date(t * 1000); return `${d.getMonth() + 1}/${d.getDate()} ${hhmm(t)}`; };
const whenHM = (t, now) => { const d = new Date(t * 1000); return (sameDay(t, now) ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + hhmm(t); };
// a task's latest run ({born, last_ts}), the newest of: its agent in view; its own agent in the session's history; the
// row's own State writes, from its first "in progress" to the "done" after it (a row done inside another task, 119 in
// 141; with no "in progress" write only the day is known)
function taskRun(s, n, a, kind) {
  const t = s.tokens?.tasks?.[n]?.run, w = s.tokens?.rows?.[n];
  const own = t ? { born: t[0], last_ts: t[1] } : null;
  const wr = kind === 'done' ? (w?.done ? { born: w.start, last_ts: w.done } : null) : (w?.open ? { born: w.open, last_ts: null } : null);
  // its agent in view; a task handed to a fresh agent (lp377 to lp377b) runs from the first "in progress" of that
  // stretch, not from the newest agent's start (the user, 2026-11-15: "task 377 it started for a very long time, when
  // we saw it is only took 9m"). agent: when the row's own agent started, for the tip
  if (a?.born) return wr?.born && wr.born < a.born - 300 && (wr.last_ts == null || wr.last_ts >= a.born - 60) ? { ...a, born: wr.born, agent: a.born } : a;
  if (!own || !wr) return own || wr;
  return (wr.last_ts ?? wr.born) > own.last_ts ? wr : own;   // writes after the agent's last step: a later stretch
}
// a done row the lead has not reviewed yet ("🔍 to review 00:20"): its edge bar breathes slowly until it is reviewed (the
// user, 2026-11-21: "make it flash slowly to indicate it self is done, but waiting for the lead review")
const RE_TO_REVIEW_ROW = /^[🔍\s]*to review\b/iu;
// the panel is drawn again when anything in it changes, which would start the breath over: each new row starts where
// one clock says the breath is, so it goes on smoothly (BREATH_S is the CSS animation's length). Set from here, after
// the drawing: the page's CSP drops an inline style attribute
const BREATH_S = 5;
const syncBreath = root => { const at = `-${(Date.now() / 1000 % BREATH_S).toFixed(2)}s`; for (const e of root.querySelectorAll('.wrow.review')) e.style.animationDelay = at; };
// the task a queued row's State says it waits for: "starts after 201 is installed", "after task 200", "waits for 418",
// "until HP 7 is done"; not a date ("after 2026-12-04") nor a time ("after 21:40")
// nor a version or a quantity ("until 3pm", "waiting for 10 min", "for 2 builds"): queue.py's RE_DEP
const DEP_N = String.raw`\d{1,4}(?![\d/-]|:\d|\.\d|\s*(?:%|[ap]\.?m\b|(?:min(?:ute)?|sec(?:ond)?|hour|hr|day|week|build|more|other)s?\b|[hms]\b))`;
const DEP_NS = String.raw`(?:(?:tasks?|rows?|[HML]P|#)\s*)?${DEP_N}(?:\s*(?:,|and|&|\+|or)\s*(?:(?:tasks?|rows?|[HML]P|#)\s*)?${DEP_N})*`;
// "when" and "once" also start a count ("when 2 slots are free"): after them the numbers are tasks only when the clause
// ends there or goes on with what a task does ("when 601 is done"): queue.py's _DOES
const DEP_DOES = String.raw`(?:is|are|was|were|has|have|both|all|done|accepted|reviewed|ready|gets?|goes|comes|hands|frees|starts?|reports?`
  + String.raw`|(?:land|end|return|deliver|clear)(?:s|ed)?|(?:finish|pass)(?:es|ed)?|(?:close|complete|merge|release)[sd]?|ship(?:s|ped)?)`
  + String.raw`\b(?!\s+(?:are|were|have)\b)`;
const RE_DEP = new RegExp(String.raw`\b(?:(?:after|waits? for|waiting for|waiting on|until|blocked by|behind)\s+(?<ns>${DEP_NS})`
  + String.raw`|(?:when|once)\s+(?<when>${DEP_NS})(?=\s*(?:$|[,:)])|\s+${DEP_DOES}))`, 'i');
// an open row's State that says more than its status (queue.py keeps the State's head, before the first ": "): the tip
// shows it all ("queued: group 3, starts after 201 is installed"; the user, 2026-12-04: "can we know what they are
// waiting for")
const moreState = r => String(r.state || '').trim().length > String(r.status || '').replace(/^[⏩⏳✋✅⛔❓💤■🔍\s]+/u, '').split(' · ')[0].trim().length + 2;
// every task the list names ("waiting for 227, 228 and 231"): [227, 228, 231]
const queuedOn = st => { const m = String(st || '').match(RE_DEP); return m ? [...new Set((m.groups.ns || m.groups.when).match(/\d{1,4}/g).map(Number))] : []; };
// the tasks a State waits for, read as queue.py's waits_on does: its head (before the first ": ", so a time's colon is not
// its end: "waiting for 227: …", "waiting for 232 22:25"), else the first clause after it ("hold: waits for 507"), each
// up to . ; or "(": a task named later in a reason does not count, here as in the queue's run order
// a task named with its number in brackets: "when L (601) is done" reads as the number alone (queue.py's RE_NAMED)
const RE_NAMED = /(?:(?!(?:after|when|once|for|on|until|by|behind|and|or)\b)\b[A-Za-z][\w'-]*\s+){1,3}\((?:(?:task|row)\s+|#)?(\d{1,4})\)/gi;
// not a window or a build with its holder's number ("waiting for the window (604)"): that row waits for no task
const RE_HOLDER = /(?:\bwindow|^(?:(?:the|an?|its|shared|app|game)\s+)*(?:slot|build|capture|job|message|lead|user|advisor|reset|usage|limit))(?:\s+(?:lock|slot))?\s*\(/i;
const depsOf = st => { const s = String(st || '').replace(/\*\*|`/g, ''), i = s.search(/:\s/);
  for (const part of i < 0 ? [s] : [s.slice(0, i), s.slice(i).replace(/^:\s+/, '')]) { const d = queuedOn(part.replace(RE_NAMED, (m, n) => RE_HOLDER.test(m) ? m : n).split(/[.;(]/)[0]); if (d.length) return d; }
  return []; };
function rowStatus(r, now, run, wrote, q) {   // wrote: when the row's State was last written, if known
  // a queued row in a table whose max is 0 (this session's limit): held like a paused one, not next in line
  if (r.held) return { ri: ROWKIND.paused[0], rc: ROWKIND.paused[1], html: '<span class="sr">queued, </span>held · max 0' };
  // a queued row: "queued 12/4 21:40", when it last joined the line (the user, 2026-12-04: "462 should shown "queued
  // date/time""): the date and time its State gives ("queued (the restart hold is over, 2026-12-04 21:40; …)"), else
  // when the user queued it (its Task cell's "Queued by the user (2026-12-04 10:28):"); the State's words in the tip
  if (r.kind === 'queued') {
    // the task it waits for, from its State ("queued: group 3, starts after 201 is installed", "waits for task 418"),
    // as "→ 201" after the time (the user, 2026-12-04: "maybe do this "-> 201""); the whole State is in the tip
    // A row that waits on no open task, in a table at its max, waits for a free slot: "→ 5/5", and the first such row
    // (the one a free slot goes to) "next → 5/5" (the user, 2026-12-04: "if a queued reqeust is waiting for the max
    // parallel worker's quota, what will it display"). q: queueWait's {dep, full, next}
    const arrow = '<span aria-hidden="true">→</span>', dep = q?.dep?.join(', ');
    const on = dep ? ` <span class="sr">waits for task </span>${arrow} ${dep}`
      : q?.full ? ` <span class="sr">waits for a free slot${q.next ? ', next in line' : ''}: </span>${q.next ? '<span aria-hidden="true">next </span>' : ''}${arrow} ${q.full.running}/${q.full.max}` : '';
    const at = String(r.state || '').match(/(\d{4})-(\d\d)-(\d\d)(?:[ T,]+(\d{1,2}:\d\d))?/)
      || String(r.task || '').match(/^\s*(?:Queued|PUSHED|PUSH OVERRIDE)[^(:]*\((\d{4})-(\d\d)-(\d\d)(?: (\d{1,2}:\d\d))?\)/i);
    if (at) {
      const [ri, rc] = ROWKIND.queued || ROWKIND.other;
      // the word goes: the ≡ icon and the near-white say queued (the user, 2026-12-04: "remove the text")
      return { ri, rc, html: `<span class="sr">queued, </span>${+at[2]}/${+at[3]}${at[4] ? ' ' + at[4] : ''}${on}` };
    }
    if (on) { const [ri, rc] = ROWKIND.queued; return { ri, rc, html: `<span class="sr">queued,</span>${on}` }; }
  }
  const [ri, rc] = r.kind === 'parked' && /waiting for the window/i.test(r.status) ? STATUS.waiting_window : ROWKIND[r.kind] || ROWKIND.other;
  const [head0, ...extra] = String(r.status).replace(/^[⏩⏳✋✅⛔❓💤■🔍\s]+/u, '').split(' · ');
  // a row waiting on other tasks ("waiting for 227, 228 and 231"): its ⧗ icon, then "→ 227, 228, 231", the ones still in
  // the tables (the user, 2026-12-06: "I think it should be "wait-icon -> 227, 228""); the State's reason is in the tip
  // With a time too ("waiting for 232 22:25", the user, 2026-12-06: "should be "-> 232""): the time stays in the tip (an
  // agent's time can be ahead of the clock, and would read as yesterday's)
  // A bare "hold" (or "on hold", "parked", "waiting") whose first clause names the tasks ("hold: waits for 507 to be
  // accepted") reads the same, ✋ → 507 (the user, 2026-12-14: "the 521 is waiting for something, but the WTS table's pill
  // just show hold"); tasks named later in the State (a reason, a history) do not count
  const bare = /^(?:(?:on )?hold|parked|waiting)$/i.test(head0);
  const first = bare ? depsOf(r.state) : [];
  const deps = !q?.dep ? [] : bare ? q.dep.filter(n => first.includes(n)) : /^waiting (?:for|on)\s+(?:tasks?\s+|[HML]P\s*|#)?\d/i.test(head0) ? q.dep : [];
  if (r.kind === 'parked' && deps.length) {
    const tail = extra.length ? ' · ' + esc(extra.join(' · ')) : '';
    const sr = bare && /hold/i.test(head0) ? 'on hold, waits for' : 'waiting for';
    return { ri, rc, html: `<span class="sr">${sr} ${deps.length > 1 ? 'tasks' : 'task'} </span><span aria-hidden="true">→</span> ${deps.join(', ')}${tail}` };
  }
  // a done row the lead has not reviewed reads "🔍 to review 21:44" (queue.py, 2026-11-18): a done row, its eye mark kept
  const toReview = r.kind === 'done' && /^to review\b/i.test(head0), head = toReview ? head0.replace(/^to review/i, 'done') : head0;
  if (toReview && !extra.includes('to review')) extra.push('to review');
  const RE_HM = /\b([01]?\d|2[0-3]):[0-5]\d\b/, tail = extra.length ? ' · ' + extra.join(' · ') : '';
  let tm = head.match(RE_HM);
  let lead = tm ? head.slice(0, tm.index).trim() : '', day = null;
  const rest = tm ? head.slice(tm.index + tm[0].length) : '';
  // a State that gives its date before the time ("done 2026-12-04 19:25: …", as some agents write it): that exact day,
  // and the word before it read as usual (until 2026-12-04 such a row showed its words as written, not as pills)
  const dm = lead.match(/(?:^|\s)(\d{4})-(\d\d)-(\d\d)$/);
  if (dm) {
    const [hh, mm] = tm[0].split(':').map(Number);
    lead = lead.slice(0, dm.index).trim(); day = new Date(+dm[1], dm[2] - 1, +dm[3], hh, mm) / 1000;
  }
  // queue.py cuts a long head ("in progress (hp183 with adv183, started 2..."): its time is then in the full State's head
  if (!tm && r.kind === 'active') tm = String(r.state || '').split(/:\s/)[0].match(RE_HM);
  let html = esc(head + tail), sr = '', two = null;
  // two: the same status as two lines, for the WTS tab's two pills (⚙ Two-line WTS rows): l1 when it started (or was
  // done), l2 how long it took or has run, extra the words after them ("to review"); null for a status with no time
  if (r.kind === 'active' && run?.born) {
    sr = '<span class="sr">in progress, started </span>';
    html = `${whenHM(run.born, now)} · <b>${dur(now - run.born)}</b>` + esc(tail);
    two = { l1: whenMD(run.born), l2: `<b>${dur(now - run.born)}</b>`, extra };
  } else if (tm && LIVEKIND.includes(r.kind)) {
    const at = day ?? atHM(tm[0], wrote, now), took = `${whenHM(at, now)} · <b>${dur(now - at)}</b>`, l2 = `<b>${dur(now - at)}</b>`;
    // a word its own icon already says goes (in progress ▶, paused ⏸, needs the user ?); one an icon shares stays (parked)
    const said = r.kind === 'active' || (r.kind === 'paused' && /^paused$/i.test(lead)) || (r.kind === 'asks' && /^needs the user$/i.test(lead));
    if (r.kind === 'active') { sr = '<span class="sr">in progress, started </span>'; html = took + esc(tail); two = { l1: whenMD(at), l2, extra }; }
    else if (said && !rest.trim()) { sr = `<span class="sr">${esc(lead)} since </span>`; html = took + esc(tail); two = { l1: whenMD(at), l2, extra }; }
    else if (/^[a-z ]*$/i.test(lead) && !rest.trim()) {
      html = esc(lead ? lead + ' ' : '') + took + esc(tail);
      // its word goes from the first pill (its colour and icon say it; the tip keeps it), so the first pills keep one width
      two = { l1: whenMD(at), l2, extra, sr: lead ? `<span class="sr">${esc(lead)} since </span>` : '' };
    } else if (/^[a-z ]*$/i.test(lead) && /^\s*[(:;,]/.test(rest)) {
      // a note after the time ("paused 22:03 (owner, 2026-11-17: tokens low", "waiting 21:25: for task 418"): the two
      // pills as usual, the note in the tip (the whole status), so one row's note widens no chip (the user, 2026-11-17;
      // the colon form showed its words as written until 2026-12-04)
      html = esc(lead ? lead + ' ' : '') + took + esc(tail);
      two = { l1: whenMD(at), l2, extra, sr: `<span class="sr">${esc(lead + ' ' + rest.replace(/^\s*:\s*/, ': ').trim())}, since </span>` };
    }
  } else if (tm && r.kind === 'done' && /^done$/i.test(lead)) {
    sr = '<span class="sr">done at </span>';
    const near = wrote ?? run?.last_ts;
    if (near == null && day == null) { html = esc(tm[0] + rest + tail); two = { l1: esc(tm[0] + rest), l2: '', extra }; }   // nothing tells its day: the time stays as written
    else {
      // from the run's start to its last step, or to the row's "done" if that came first (a lead may mark it later)
      const at = day ?? atHM(tm[0], near, now), end = Math.min(at, run?.last_ts || Infinity), spent = run?.born && end > run.born ? end - run.born : 0;
      html = whenHM(at, now) + (spent ? ` · <b>${dur(spent)}</b>` : '') + esc(rest + tail);
      two = { l1: whenMD(at) + esc(rest), l2: spent ? `<b>${dur(spent)}</b>` : '', extra };
    }
  }
  // a date and no time ("on hold 2026-12-04: …"): the date as the times are shown, month/day with no year (the user,
  // 2026-12-04: "the date no need to show the year"), its words kept in the pill ("on hold 12/4": "don't remove the on
  // hold text, else it has a huge empty space"); a row whose run is known has its start and its time already
  const dd = !tm && !two && head.match(/^(.*?)\s*\b(\d{4})-(\d\d)-(\d\d)\b(.*)$/);
  if (dd) {
    const text = `${dd[1].trim() ? dd[1].trim() + ' ' : ''}${+dd[3]}/${+dd[4]}${dd[5]}`;
    html = esc(text) + esc(tail);
    if (LIVEKIND.includes(r.kind) || r.kind === 'done') two = { l1: esc(text), l2: '', extra, sr: '' };
  }
  // a paused row's word goes from its pill in every form ("paused 2026-12-04", "paused for 452 21:10", "paused (owner:
  // …)"): the ⏸ icon and the slate say it (the user, 2026-12-04: "for paused, in the capsule, maybe no need to show the
  // text paused since we have the icon"); a screen reader still hears it, the tip keeps the State's words
  if (r.kind === 'paused') {
    const RE_P = /^paused\b[\s:,]*/i, said = '<span class="sr">paused, </span>';
    if (RE_P.test(html)) { html = html.replace(RE_P, ''); if (!sr) sr = said; }
    if (two && RE_P.test(two.l1)) { two.l1 = two.l1.replace(RE_P, ''); if (!two.sr) two.sr = said; }
  }
  return { ri, rc, html: sr + html, two: two && Object.assign({ sr }, two) };
}
// a row's status everywhere it is shown (WTS, the Agent tab's Task section, the notes reader): its own agent, not the
// one selected (a helper's task started before the helper did)
function rowState(s, r, now) {
  const a = r.agent ? (s.agents || []).find(x => x.id === r.agent) : null, run = taskRun(s, r.n, a, r.kind), q = queueWait(s.wts, r);
  const note = q?.dep ? `waits for ${q.dep.length > 1 ? 'tasks' : 'task'} ${q.dep.join(', ')} (still in the tables)` : q?.full ? `waits for a free slot: ${q.full.running} of ${q.full.max} running${q.next ? ' · next in line' : ''}` : '';
  return Object.assign(rowStatus(r, now, run, s.tokens?.rows?.[r.n]?.last?.[0], q), { a, run, note });
}
// what a queued row waits for: dep, the task its State names, while that task is still in the tables (open, or done
// and not yet accepted: "starts after 201 is done, reviewed and installed"); else full, its table's {running, max}
// when the table is at its max; next, the first such row in its table, the one a free slot goes to
function queueWait(w, r) {
  if (!w?.groups || !['queued', 'parked'].includes(r.kind) || r.held) return null;
  const all = Object.values(w.groups).flat(), open = n => all.some(x => x.n === n && x !== r), live = st => depsOf(st).filter(open);
  const dep = live(r.state);
  if (dep.length) return { dep };
  if (r.kind !== 'queued') return null;
  const g = Object.keys(w.groups).find(k => w.groups[k].includes(r)), l = g && w.limits?.[g];
  if (!l || !(l.max > 0) || l.running < l.max) return null;
  const first = w.groups[g].find(x => x.kind === 'queued' && !x.held && !live(x.state).length);
  return { full: { running: l.running, max: l.max }, next: first === r };
}
const GROUPCOL = { HP: ROLECOL.worker, MP: ROLECOL.mp, LP: ROLECOL.lp, AG: ROLECOL.ag };
// the tables a queue has: AG only with a worker skill that knows it (2026-11-14)
// what each table's two letters mean, in the tip of its jump link and its heading (the user, 2026-12-04: "when mouse
// over, maybe show some hint so user knows what they are")
const GROUPTIP = {
  HP: 'HP: high priority. Short tasks the one background worker does in order, one at a time',
  MP: 'MP: medium priority. Mid-sized tasks, each on its own agent; they go before LP',
  LP: 'LP: low priority. Long tasks (a rebuild, a big refactor), each on its own agent',
  AG: "AG: the lead's own agents, started outside the queue, one row each",
  HX: 'HX: history. The closed tasks, accepted or n/a',
};
const groupsOf = w => ['HP', 'MP', 'LP', 'AG'].filter(g => g !== 'AG' || (w.groups || {}).AG);   // the same colours as the agents on the graph
// a group's mode (HP: the worker's state line; MP/LP: running, desk-only or paused) as an icon and a colour
const modeLook = t => /idle/i.test(t) ? ['i-idle', 'slate'] : /running/i.test(t) ? ['i-run', 'green'] : /paus/i.test(t) ? ['i-park', 'slate']
  : /desk/i.test(t) ? ['i-park', 'cyan'] : /stop/i.test(t) ? ['i-dead', 'red'] : ['i-wait', 'slate'];
// what a group's heading says: its mode, or idle when none of its rows can run (in hand, queued, waiting or asking;
// done rows wait only for the user, paused ones for a resume). A paused HP worker or MP/LP group with paused rows
// stays paused: that is the user's own stop. The tip keeps the mode the file says.
const CANRUN = ['active', 'queued', 'other', 'parked', 'asks'];
// a table's most tasks at once, beside how many are in hand: "3/5"; "max 0" when it starts nothing new; null with no
// limit. The limit is this lead session's own (`queue.py limit hp 2`), else config.json's hp_/mp_/lp_parallel default
function limitTag(w, g) {
  const l = g === 'AG' ? null : w.limits?.[g];   // AG has no limit, so no badge (the user, 2026-11-14)
  if (!l || l.max == null) return null;
  const from = l.src === 'session' ? 'set for this session' : `the default: ${g.toLowerCase()}_parallel in config.json`;
  if (l.max === 0) return { text: 'max 0', col: 'amber', tip: `${g} starts nothing new: its max is 0 (${from})${l.running ? ` · the ${l.running} in hand finish` : ''}` };
  return { text: `${l.running}/${l.max}`, col: 'green', tip: `${l.running} in hand, at most ${l.max} at once (${from})${l.running >= l.max ? ': full, the next waits for one to finish' : ''}` };
}
// what a table's word means (the user, 2026-12-23: "stopped", "and when mouse hover, there's no hint")
function modeTip(g, label) {
  if (/^stopped/i.test(label)) return `no ${g} task is in progress, but some are still open: waiting, queued, paused or asking you`;
  if (/paus/i.test(label)) return `${g} is paused: it starts nothing new until it is resumed`;
  if (/^desk/i.test(label)) return `${g} works at the desk only: no builds, captures or app runs`;
  if (/^running/i.test(label)) return `${g} is on: its tasks run as slots and waits allow`;
  return /idle/i.test(label) ? 'nothing to run' : '';
}
function groupHead(w, g, more = 0) {   // more: AG's rows for the lead's unfiled agents, each one at work
  // HP's "running 356 357 …" is just "running": the table shows which (the user, 2026-11-14)
  const rows = (w.groups || {})[g] || [], mode = g === 'HP' ? (w.hp_line || '').replace(/^[^\w]+/, '').replace(/^running\b.*/, 'running') : (w.modes || {})[g] || 'running';
  const label = mode === 'desk' ? 'desk-only' : mode, paused = /paus/i.test(mode);
  const idle = !more && (paused ? !rows.some(r => r.kind === 'paused' || CANRUN.includes(r.kind)) : !rows.some(r => CANRUN.includes(r.kind)));
  if (!idle || /idle/i.test(label)) return { text: label, tip: modeTip(g, label) };
  const left = rows.filter(r => r.kind === 'paused').map(r => r.n);
  return { text: 'idle', tip: `nothing to run${left.length ? ` (${left.join(', ')} paused)` : ''}` + (g === 'AG' ? '' : ` · ${g === 'HP' ? 'the worker' : g} says ${label}`) };
}
// a row's model tag, short: "Sonnet" beside a table on Opus 5.5 (the same version goes), "Sonnet 4.5" when it differs
function modelTag(m, main) {
  const bare = x => String(x || '').replace(/^Worker \((.*)\)$/, '$1'), v = x => (bare(x).match(/\s(\d[\d.]*)$/) || [])[1];
  return v(m) && v(m) === v(main) ? bare(m).replace(/\s\d[\d.]*$/, '') : bare(m);
}
// ⚙ Two-line WTS rows: a row's status as two pills on its two lines, right aligned, each only as wide as it needs (the
// user, 2026-11-15: "suggest to do two pills, one first line, one second line, both right aligned, the first pill show
// the start date, and the second pill shows the time it taken"): line 1 the icon and when it started or was done
// ("18:54", "11/14 23:42"), line 2 how long ("1h 46m"). The words after them would widen the column, so the known
// ones are an icon on line 2 before the time (to review: an eye; waits for the window: a window) with the words for
// screen readers and in the tip (the whole status); any other words stay on line 2 after the time
// Every first pill in the tab has one width, and the second starts with a stopwatch (the user, 2026-11-15: "try to make
// all the first pill a same size ... think to add an icon ahead of the text of the second pill"; then "for the second
// pill, do't make them fix size": each is as wide as its length). The font is monospace, so the widest stamp ("11/17 22:10")
// sets the first pills' width in ch (wtsPanel sets --pw1 on the panel once every row is drawn: the page's CSP takes no
// inline style), and the time sits right in it: the times line up. The extra words go before the second pill, outside it, so they widen no pill: an eye for "to
// review", the window for "waits for the window", the hammer for "small fix owed", any other word as muted text (each
// in the tip and in screen-reader text).
const TAILMARK = { 'to review': 'i-eye', 'waits for the window': 'i-window', 'small fix owed': 'i-build' };
const visLen = x => String(x).replace(/<[^>]*>/g, '').replace(/&(?:#\d+|\w+);/g, '_').length;
function twoPills(two, ri, rc, pk, tip, W) {
  const words = two.extra.flatMap(x => x.split(', ')).filter(Boolean);
  const marks = words.map(x => TAILMARK[x] ? `<span class="mk2">${icon(TAILMARK[x])}<span class="sr">${esc(x)}, </span></span>` : `<span class="xw">${esc(x)}</span>`).join('');
  // only the stamp sets the tab's width: a pill with words after it ("11/17 22:10 (checkpoint)") grows alone (the user,
  // 2026-11-17: "other chips keeps their original defined length, just let the outliner to be long")
  const stamp = String(two.l1).replace(/<[^>]*>/g, '').match(/^\s*(?:\d{1,2}\/\d{1,2} )?\d{1,2}:\d{2}/);
  if (stamp) W.l1 = Math.max(W.l1, stamp[0].trim().length);
  const p1 = `<span class="sp${pk}">${icon(ri)}<span class="tx w1">${two.sr}${two.l1}</span></span>`;
  const p2 = two.l2 ? `<span class="sp${pk}">${icon('i-timer')}<span class="tx"><span class="sr">, for </span>${two.l2}</span></span>` : '';
  return `<span class="st2 two c-${rc}" data-tip="${tip}">${p1}${p2 || marks ? `<span class="l2">${marks}${p2}</span>` : ''}</span>`;
}
// Each table folds with the arrow at the right end of its heading (the user, 2026-12-23: "add a collapse/expand icon right
// aligned ... animated, and ... survive a refresh or page reload"). Kept per project, not per session: a new session on
// the project finds its tables as they were. The rows of a folded table stay in the page (hidden), so it can slide
const FOLD_MS = 220;
let tableFolds = store.get('ccprobe.tableFolds', {}), foldHold = 0;
const foldKey = s => (s.host ? s.host + ':' : '') + (s.wts?.root || s.cwd || s.id);
const tableShut = (s, g) => !!tableFolds[foldKey(s)]?.[g];
const foldTip = (g, shut) => `${shut ? 'Expand' : 'Collapse'} the ${g} table`;
function foldTable(s, g, shut, slide) {
  if (!s || tableShut(s, g) === shut) return;
  const k = foldKey(s), f = Object.assign({}, tableFolds[k]);
  if (shut) f[g] = 1; else delete f[g];
  if (Object.keys(f).length) tableFolds[k] = f; else delete tableFolds[k];
  store.set('ccprobe.tableFolds', tableFolds);
  const b = slide && settings.motion === 'full' && $('panel').querySelector(`[data-tfold="${g}"]`), body = b && $('gb-' + g);
  if (!body) { foldHold = 0; return renderPanel(); }
  b.setAttribute('aria-expanded', !shut); b.dataset.tip = foldTip(g, shut);
  body.classList.toggle('shut', shut);
  foldHold = Date.now() + FOLD_MS + 20;      // an update would redraw the panel and cut the slide short: it waits
  setTimeout(renderPanel, FOLD_MS + 40);
}
// a row asked for (a jump, the arrows of the task view) in a folded table: the table opens
function unfoldRow(n) {
  const g = $('row-' + n)?.closest('.gbody.shut')?.id.slice(3);
  if (g) foldTable(cur(), g, false);
}
function wtsPanel(s) {
  const w = s.wts;
  if (!w) return `<div class="empty-note">${esc(s.project)} has no worker queue (.autopilot/worker/queue.md).</div>`;
  if (w.error) return `<div class="alert amber"><div class="at">WTS could not be read</div><div class="ad">${esc(w.error)}</div></div><pre class="said">${esc(w.raw || '')}</pre>`;
  const now = S.model.now, win = w.window || {};
  const agents = new Map((s.agents || []).map(a => [a.id, a]));
  const nm = id => id === 'lead' ? 'lead' : (agents.get(id)?.label || '?');
  const loose = (w.groups || {}).AG ? unfiled(s, now) : [];   // AG's rows with no number: the lead's agents not filed
  const rowsOf = g => (w.groups[g] || []).concat(g === 'AG' ? loose : []);
  // one bar: the jumps to each table, then the window slots and the build lock (the user, 2026-11-08: "win0 free, win1
  // free and build free took 3 lines ... compact it into one line"). Each is only its name, held or free, in an
  // outlined pill: who holds it and since when are in the tip (the user, 2026-11-14: "just show win1, win0, no need to
  // add detail ... always use a legend for win0, win1, and build"). Free: outlined in green (slate: kept for your
  // shows); held: filled in its colour. The jumps on the left, the locks on the right (the user, 2026-11-08). It stays
  // at the top while the tables scroll
  const slots = winSlots(w);
  const since = (t, who, x) => `held by ${shortWho(who)} since ${hhmm(t, 1)} (${dur(now - (t || now))})${x ? ' · its agent ' + x : ''}`;
  const pill = (col, ic, text, tip, held) => `<span class="wpill c-${col}${held ? ' held' : ''}" data-tip="${esc(tip)}">${icon(ic)}<span>${text}</span></span>`;
  // HP, MP and LP: in hand of all its rows (the user, 2026-12-23: "LP 63, I want to show LP 17/63"); just 0 when empty
  const jumpN = g => {
    const n = rowsOf(g).length, on = rowsOf(g).filter(r => r.kind === 'active').length;
    return g === 'AG' || !n ? { text: n, tip: '' } : { text: `${on}/${n}`, tip: `\n${on} in hand, ${n} in the table` };
  };
  let h = '<div class="jump">' + groupsOf(w).map(g => `<a data-jump="${g}" class="c-${GROUPCOL[g]}" data-tip="${esc(GROUPTIP[g] + jumpN(g).tip)}">${g} ${jumpN(g).text}</a>`).join('')
    + (w.history ? `<a data-jump="HX" class="c-mauve" data-tip="${esc(GROUPTIP.HX)}">HX ${w.history_n || 0}</a>` : '')
    + '<span class="wpills">' + slots.map((x, i) => {
      const [col, ic] = slotLook(x, i), name = slotName(w, i);
      if (!x.held) return pill(col, ic, name, `${name}${x.name ? ' (' + x.name + ')' : ''}: free${x.reserved ? ', kept for your shows: no worker takes it' : ''}`);
      return pill(col, ic, name,
        `${name}${x.name ? ' (' + x.name + ')' : ''}: ${since(x.since, x.who, x.holder ? nm(x.holder) : '')}${x.reserved ? '\nreserved for your shows' : ''}`, 1);
    }).join('')
    // no "waiting: HP 356, …" pill (the user, 2026-11-14): each waiting row says so under itself
    + (w.build ? (w.build.held
      ? pill('amber', 'i-build', 'build', 'The build lock: ' + since(w.build.since, w.build.who), 1)
      : pill('green', 'i-build', 'build', 'No build is running (the build lock is free)')) : '')
    + '</span></div>';
  const running = new Set(((w.state_file || '').match(/^running((?:\s+\d+)+)/) || ['', ''])[1].split(/\s+/).filter(Boolean).map(Number));
  const crew = crewOf(s), W = { l1: 0 };   // W: the widest first pill text (twoPills)
  for (const g of groupsOf(w)) {
    const rows = rowsOf(g);
    // the model the table's rows run on: the most common one in its heading (a tip with the count of each when they
    // differ); a row on another model has a small tag before its title, and every row's tip says its model (the
    // user, 2026-11-08: a line under every row once one row ran on another model "took a lot of the space")
    const tally = new Map(); rows.forEach(r => tally.set(r.runs_on, (tally.get(r.runs_on) || 0) + 1));
    const runs = [...tally].sort((a, b) => b[1] - a[1]), main = runs[0]?.[0];
    const mixTip = runs.length > 1 ? ` data-tip="${esc(runs.map(([k, n]) => `${n} on ${k}`).join('\n'))}"` : '';
    const { text: head, tip } = groupHead(w, g, g === 'AG' ? loose.length : 0), [mi, mc] = modeLook(head);   // AG's too: running or idle (the user, 2026-11-14)
    const lt = limitTag(w, g), shut = tableShut(s, g);
    h += `<div class="gh c-${GROUPCOL[g]}" id="g-${g}"><span class="gname" data-tip="${esc(GROUPTIP[g])}">${g}</span><span class="mode c-${mc}"${tip ? ` data-tip="${esc(tip)}"` : ''}>${icon(mi)}${esc(head || '—')}</span>${lt ? `<span class="lim c-${lt.col}" data-tip="${esc(lt.tip + `\n${rows.length} in the table`)}">${esc(lt.text)}${rows.length ? `<span class="tot">/${rows.length}</span>` : ''}</span>` : ''}${main ? `<span class="gm"${mixTip}>${esc(main)}${runs.length > 1 ? ` <span class="gmx">+${runs.length - 1}</span>` : ''}</span>` : ''}`
      + `<button class="tfold" data-tfold="${g}" data-k="tf-${g}" aria-expanded="${!shut}" aria-controls="gb-${g}" aria-label="${g} table" data-tip="${esc(foldTip(g, shut))}">${icon('i-chev')}</button></div>`
      + `<div class="gbody${shut ? ' shut' : ''}" id="gb-${g}"><div>`;
    if (!rows.length) h += '<div class="empty-note">empty</div>';
    for (const r of rows) {
      const { ri, rc, html: st0, two, a, run, note } = r.loose ? r.loose : rowState(s, r, now);
      // a status on two lines breaks between its parts only ("11/14 23:42 · 1h 53m · to review"), never inside one
      const stHtml = st0.replace(/(^|>)([^<]+)/g, (m, gt, t) => gt + t.replace(/(?<!·) (?!·)/g, ' '));
      const live = LIVEKIND.includes(r.kind);   // in progress, paused or asking: these get a filled pill and an edge bar
      // queued: an outlined capsule like a done row's, in its slate (the user, 2026-12-04: "please make a capsule for the "queued..."")
      // a State in an agent's own words ("other": no known first word, e.g. a write that lost its "in progress 16:59: ")
      // is open too: the same ring and bar (the user, 2026-12-14: "why task 507 … do not have a status indication bar")
      const pk = live ? ' pill' : ['done', 'queued', 'other'].includes(r.kind) ? ' pill ring' : '';
      const stTip = esc(((/\.\.\.$|…$/.test(r.status) || r.kind !== 'done' && moreState(r)) && r.state ? r.state : r.status) + (note ? '\n' + note : '') + (['done', 'active'].includes(r.kind) && run?.born ? `\n${a && !run.agent ? 'its agent ' + a.label : 'worked on'}: ${whenHM(run.born, now)}–${run.last_ts ? whenHM(run.last_ts, now) : 'now'}` : '')
        + (a && run?.agent ? `\nits agent ${a.label} since ${whenHM(run.agent, now)} (took over)` : ''));
      const mine = a ? heldBy(w, a.id) : [], holds = mine.length > 0;   // a window's holder: red, as on the graph (lock, line, card)
      // no notes icon after the number any more: a click on the row opens the task view, its notes a tab of it (the user,
      // 2026-12-04: "do we still need the small notebook icon after the task's ID? anyway, we can click the row")
      // a click opens the task view (its whole text, its agents, its documents); an AG row with no number selects its agent
      const viewing = !r.loose && S.reader?.sid === s.id && S.reader.n === r.n;
      const act = r.loose ? (a ? `data-select="${esc(a.id)}"` : '') : `data-task="${r.n}"${a ? ` data-agent="${esc(a.id)}"` : ''} tabindex="0"`;   // Enter opens it too
      // what it waits for leads the row's own tip too, the State whole (the user, 2026-12-06: "waiting for message is not
      // shown on the mouse hover pop up?": the capsule's tip had it, the rest of the row did not)
      const waits = note ? (moreState(r) && r.state ? r.state + '\n' : '') + note + '\n\n' : '';
      const rtip = r.loose ? `Runs on ${r.runs_on}\n\n${r.task}` : `${waits}Runs on ${r.runs_on}\n\n${clip(r.task, 360)}\n\nclick: ${viewing ? 'close its task view' : 'the whole task, its agents and documents'}`;
      h += `<div ${r.loose ? '' : `id="row-${r.n}" `}class="wrow ${running.has(r.n) ? 'cur' : ''}${r.loose ? ' loose' : ''}${!r.loose || a ? ' bound' : ''}${viewing ? ' viewing' : ''}${live ? ` live c-${rc}` : r.kind === 'done' ? ` fin c-${rc}${RE_TO_REVIEW_ROW.test(r.status) ? ' review' : ''}` : ['queued', 'other'].includes(r.kind) ? ` inline c-${rc}` : ''}${holds ? ' holds' + lkClass(mine[0]) : ''}" ${act} data-tip="${esc(rtip)}">
        <span class="n">${r.loose ? '—' : r.n}</span><span class="t">${r.runs_on !== main ? `<span class="mtag">${esc(modelTag(r.runs_on, main))}</span>` : ''}${esc(r.title)}</span>${settings.wtsTwoLine && two && pk ? twoPills(two, ri, rc, pk, stTip, W) : `<span class="st2 c-${rc}${pk}" data-tip="${stTip}">${icon(ri)}<span>${stHtml}</span></span>`}`;
      // the row's agent, on a line of its own: what it is doing now. Named only when it is not the row's own agent
      // ("HP 296" under row 296 says nothing new); none for an agent that is done under a done row (the row says so)
      const quiet = a && a.state.key === 'ended' && a.state.sub === 'done' && ['done', 'closed'].includes(r.kind);
      if (a && !quiet) {
        const [ai, ac] = stLook(a.state), am = markOf(a);
        const mismatch = (r.kind === 'active' && (['dead', 'stuck'].includes(a.state.key) || a.state.api_error)) ||
          (['paused', 'parked'].includes(r.kind) && a.state.key === 'running' && !/window/.test(a.state.label));
        const who = a.label === `${g} ${r.n}` ? '' : esc(a.label) + ': ', tip = ` data-tip="${esc('Its agent: ' + a.label)}"`;
        if (holds) {   // its agent line in the window's colours: red with the lock (holds it), amber with the window (waits)
          const also = /^holds /.test(a.state.label) ? '' : ' · ' + a.state.label;
          h += `<span class="obs win c-${slotCol(mine[0])}"${tip}>${icon('i-lock')}${who}${holdsText(w, mine)} · ${dur(now - heldSince(w, mine))}${esc(also)}</span>`;
        } else if (a.state.key === 'waiting_window') {
          h += `<span class="obs win s-window"${tip}>${icon('i-window')}${who}${esc(a.state.label)}</span>`;
        } else if (!who && !mismatch && a.state.key === 'parked' && ['paused', 'parked'].includes(r.kind)) {
          // its own agent on hold says what the row's capsule says ("waiting for 232 and 245 22", cut at the time's colon):
          // no line (the user, 2026-12-06: "246's subtitle, is redundant"); the row's tips have the whole State
        } else
        h += `<span class="obs${mismatch ? ' mismatch' : !am ? ` act c-${ac}` : ''}"${tip}>${who}<span class="${am ? 'mk s-' + am : 'c-' + ac}">${icon(am ? MARK[am] : ai)}</span>${esc(a.state.label)}${mismatch ? ' · does not match the row' : ''}</span>`;
      } else if (!a && r.owner && r.owner !== (s.host ? s.id.slice(s.host.length + 1) : s.id).replace(/@\d+$/, '') && LIVEKIND.includes(r.kind)) {   // a remote session's id has its host in front; a second process on one conversation, @<pid> after it
        h += `<span class="obs">its agent is in another session (${esc(r.owner.slice(0, 8))})</span>`;
      } else if (!a && r.kind === 'active') {
        h += `<span class="obs">no agent seen for this row</span>`;
      }
      h += crewLines(crew.by, r.loose ? crew.byRoot.get(a?.id) : crew.byTask.get(r.n), r, a);
      h += '</div>';
    }
    h += '</div></div>';
  }
  $('panel').style.setProperty('--pw1', W.l1 + 'ch');
  return h + historyPanel(s, w);
}

// The agents working for a row beside its own, each on an indented line under the row's (the user, 2026-11-15: "task
// 377 spawn a couple of subagent, but it is not show in the LP section ... this is also true for the adv HEX, e.g. HP378
// has adv378 for advisor"): its advisor or critic (a helper the lead started for it: helps N), and every helper spawned
// under one of its agents, however deep; for an unfiled AG row, the helpers spawned under its agent. byTask: task
// number -> [agent], byRoot: the lead's own agent -> [agent], oldest first; each with its depth under the row (lvl).
function crewOf(s) {
  const by = new Map((s.agents || []).map(a => [a.id, a])), byTask = new Map(), byRoot = new Map();
  const put = (m, k, v) => (m.get(k) || m.set(k, []).get(k)).push(v);
  for (const a of s.agents || []) {
    if (a.role !== 'helper') continue;
    let x = a, k = 0, top = null;
    for (; x && k < 8; x = by.get(x.parent), k++) {
      if ((x.task ?? x.helps) != null) break;   // the nearest agent with a number: the row it works for
      top = x;
    }
    if (x && k < 8) put(byTask, x.task ?? x.helps, { a, lvl: Math.max(1, k + (x.role === 'helper' ? 1 : 0)) });
    else if (top && top !== a && top.parent === 'lead') put(byRoot, top.id, { a, lvl: Math.max(1, k - 1) });
  }
  for (const m of [byTask, byRoot]) for (const l of m.values()) l.sort((p, q) => (p.a.born || 0) - (q.a.born || 0));
  return { byTask, byRoot, by };
}
// has the usage limit an agent stopped on reset since? The plan's reading for its window, taken after the stop, is under
// 100% ("weekly limit": the week; "Fable weekly limit": the Fable week; "5-hour limit"). Other errors never pass.
function limitPassed(what, since) {
  const fab = /^(\S+) weekly limit$/.exec(what || '');
  const k = what === 'weekly limit' ? 'seven_day' : what === '5-hour limit' ? 'five_hour' : fab ? 'seven_day_' + fab[1].toLowerCase() : null;
  const w = k && (S.model?.plan?.windows || []).find(x => x.key === k);
  return !!w && w.used < 100 && (w.at ?? w.seen) > since;
}
// one line for each that is at work or waiting (its name, its state's mark and words; a click selects it), then the
// finished ones in one muted line while the row is open ("6 finished · 6 stopped: weekly limit", each in the tip)
function crewLines(by, list, r, own) {
  const mine = (list || []).filter(c => c.a.id !== own?.id);
  if (!mine.length) return '';
  let h = '';
  for (const { a: c, lvl } of mine.filter(c => !c.a.finished)) {
    const [ci, cc] = stLook(c.state), cm = markOf(c);
    const from = c.parent === 'lead' ? `started by the lead for ${r.n ?? 'it'}` : `spawned by ${by.get(c.parent)?.label || 'an agent that has gone'}`;
    const tip = `${c.label}${c.model ? ` (${modelName(c.model)})` : ''}${c.desc && c.desc !== c.label ? '\n' + c.desc : ''}\n${from}\n${c.state.label}${c.state.detail ? ' · ' + c.state.detail : ''}\nclick: select it on the graph`;
    // the graph's Fable mark after its name: a task's advisor on Fable reads as one here too (the user, 2026-11-22:
    // "in the WTS table, can we put a similar mark or legend there, for a tasks's advisor")
    const fm = isFable(c.model) ? `<span class="fmark" data-tip="${esc(`f: runs on ${modelName(c.model)}`)}">f</span>` : '';
    h += `<span class="obs crew l${Math.min(lvl, 3)}${c.id === S.sel ? ' sel' : ''}" data-select="${esc(c.id)}" data-tip="${esc(tip)}">`
      + `<span class="cn c-${roleCol(c.role)}">${esc(c.label)}</span>${fm}<span class="${cm ? 'mk s-' + cm : 'c-' + cc}">${icon(cm ? MARK[cm] : ci)}</span><span class="cs">${esc(c.state.label)}</span></span>`;
  }
  const fin = mine.filter(c => c.a.finished);
  if (fin.length && (r.loose || LIVEKIND.includes(r.kind))) {
    // why they stopped, while it still holds: a limit that has reset since is old news (the user, 2026-11-15: "the
    // weekly limit message in the WTS table, why it is still there. weekly limit has been reset"); the tip keeps it
    const why = new Map(), gone = c => limitPassed(c.a.state.api_error, c.a.state.since);
    fin.forEach(c => c.a.state.api_error && !gone(c) && why.set(c.a.state.api_error, (why.get(c.a.state.api_error) || 0) + 1));
    const tip = fin.map(c => `${c.a.label}: ${c.a.state.label}${c.a.state.api_error ? ` at ${hhmm(c.a.state.since)}${gone(c) ? ' (it has reset since)' : ''}` : ''}`).join('\n');
    h += `<span class="obs crew fin l1" data-tip="${esc(tip)}">${icon('i-done')}<span class="cs">${fin.length} finished${[...why].map(([k, n]) => ` · ${n} stopped: ${esc(k)}`).join('')}</span></span>`;
  }
  return h;
}

// ---- History: the closed rows, newest first (the user, 2026-11-14: "any accepted, or aborted task goes to there, and it
// is default collapsed, we can expand it"). The newest 50 come with every update; "Show all" asks /api/history ----
let histOpen = store.get('ccprobe.histOpen', false);
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function dayLabel(date) {
  if (!date) return 'Earlier';        // an older n/a row: no date was kept before 2026-11-14
  if (date === ymd(new Date())) return 'Today';
  if (date === ymd(new Date(Date.now() - 864e5))) return 'Yesterday';
  return new Date(date + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
function historyPanel(s, w) {
  if (!w.history) return '';           // an older worker skill: no History
  const n = w.history_n || 0, all = S.hist?.sid === s.id ? S.hist : null;
  if (histOpen && all?.rows && all.want !== n && !all.busy && !all.failed) setTimeout(() => loadHistory(s), 0);   // closed or reopened since (once per count: a stale reply never asks again and again)
  // HX: history's shorthand, two letters like the tables (the user, 2026-11-14)
  // the label, the count in a pill like the tables' legends, then the fold arrow (the user, 2026-11-14); all one button
  let h = `<div class="gh hist c-mauve" id="g-HX"><button class="hhead" data-hist aria-expanded="${histOpen}" data-tip="${esc(GROUPTIP.HX)}"><span class="gname">HX</span><span class="mode">${icon('i-done')}${n} closed</span>${icon('i-chev', 'ico12 hchev')}</button></div>`;
  if (!histOpen) return h;
  if (!n) return h + '<div class="empty-note">nothing closed yet: an accepted or cancelled task comes here</div>';
  const rows = all?.rows || w.history, stamp = r => [r.date, r.time].filter(Boolean).join(' ');
  let day = null;
  for (const r of rows) {
    const d = dayLabel(r.date);
    if (d !== day) { day = d; h += `<div class="hday">${esc(d)}</div>`; }
    // "folded into 312", "superseded by 299": the other row is a link (in its table, or here)
    const to = !r.ok && (r.why || '').match(/^(.*?)\b((?:folded into|superseded by|moved to)\s+#?(\d{1,4}))\b(.*)$/i);
    const why = r.ok ? '' : to ? `${esc(to[1])}<a data-jumprow="${to[3]}">${esc(to[2])}</a>${esc(to[4])}` : esc(r.why || 'n/a');
    const viewing = S.reader?.sid === s.id && S.reader.n === r.n;
    const tip = (r.ok ? `Accepted${stamp(r) ? ' ' + stamp(r) : ''}${r.why ? `\nthe user: "${r.why}"` : ''}`
      : `Closed (n/a)${stamp(r) ? ' ' + stamp(r) : ''}${r.why ? ': ' + r.why : ''}`) + `\nclick: ${viewing ? 'close its task view' : 'the whole task' + (r.notes ? ', its agents and notes' : ' and its agents')}\nreopen ${r.n}: back in its table`;
    h += `<div class="hrow bound${viewing ? ' viewing' : ''}" id="row-${r.n}" data-task="${r.n}" tabindex="0" data-tip="${esc(tip)}">`
      + `<span class="hs c-${r.ok ? 'green' : 'slate'}">${icon(r.ok ? 'i-done' : 'i-x')}</span><span class="n">${r.n}</span>`
      + `<span class="hg c-${GROUPCOL[r.pri] || 'slate'}">${esc(r.pri)}</span><span class="t">${esc(r.title)}</span>`
      + `<span class="hw">${why}</span><span class="ht">${esc(r.time || '')}</span></div>`;
  }
  if (rows.length < n) h += `<button class="hmore" data-histall>${all?.busy ? 'loading…' : all?.failed ? 'could not load them: try again' : `Show all ${n}`}</button>`;
  return h;
}
function loadHistory(s, then) {
  const n = s.wts?.history_n || 0, keep = S.hist?.sid === s.id ? S.hist.rows : null;
  S.hist = { sid: s.id, n, want: n, rows: keep, busy: true };
  fetch(`/api/history?s=${encodeURIComponent(s.id)}`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null).then(d => {
    if (S.hist?.sid !== s.id) return;
    S.hist = d?.rows ? { sid: s.id, n: d.rows.length, want: n, rows: d.rows } : { sid: s.id, n, want: n, rows: keep, failed: true };
    if (S.tab === 'wts') renderPanel();
    if (then && d?.rows) then();
  });
}
// scroll the WTS tab so el shows just below the sticky jump bar (its height varies: it wraps with the window slots), or
// a third of the way down (mid)
function belowBar(el, behavior, mid) {
  const bar = document.querySelector('.jump'), box = bar?.parentElement;
  if (!el || !box) return el?.scrollIntoView({ block: 'start' });
  const gap = el.getBoundingClientRect().top - bar.getBoundingClientRect().bottom - (mid ? (box.clientHeight - bar.offsetHeight) / 3 : 8);
  box.scrollTo({ top: box.scrollTop + gap, behavior });
}
// a row by number: in its table, or in History (opened for it); it flashes where it is
function jumpRow(n) {
  let el = $('row-' + n);
  if (!el && !histOpen) { histOpen = true; store.set('ccprobe.histOpen', true); renderPanel(); el = $('row-' + n); }
  // older than the newest 50: fetch them all, then jump (once: a row that is in none of them stays put)
  const s = cur(), all = S.hist?.sid === s?.id && S.hist.rows;
  if (!el && s && !all) return loadHistory(s, () => { if ($('row-' + n)) jumpRow(n); });
  if (!el) return;
  unfoldRow(n); el = $('row-' + n);
  belowBar(el, 'auto', true);
  el.classList.remove('flashrow'); void el.offsetWidth; el.classList.add('flashrow');
}
// the lead's agents with no row (the user, 2026-11-14: the AG table is their home): any live one the lead started that
// no row is tied to (a skill's own run such as /code-review, a fork, one not filed) is a row of the AG table, so none
// is missing from the WTS view, even one started before the AG table. It has no number ("—"), its job for a title, its
// live state on the line under it like a bound row, and a click selects it; it leaves the table when it finishes (the
// user, 2026-11-14: "yes do it as option 1", over the muted "Not filed" line under the table)
function unfiled(s, now) {
  return (s.agents || []).filter(a => a.parent === 'lead' && a.role === 'helper' && !a.finished && a.helps == null).map(a => {
    // its job without its name ("code-review: Review the diff" under the name it already has on its line)
    const m = modelName(a.model) || 'model ?', named = (a.desc || '').startsWith(a.label + ':') ? a.desc.slice(a.label.length + 1) : a.desc || '';
    const title = named.replace(RE_DESC_NAME, '').trim() || a.label;
    return {
      n: null, title, runs_on: m, kind: 'loose', agent: a.id, status: `Not filed: no row is tied to ${a.label}` + (a.born ? `\nstarted ${whenHM(a.born, now)}` : ''),
      task: `${a.desc || a.label}\n\nStarted by the lead with no row: the lead files one with queue.py add --pri AG, and names the agent ag<N>`,
      loose: { ri: 'i-queue', rc: 'slate', a, run: null, html: 'not filed' },   // short, so its title has the room (when it started: the tip)
    };
  });
}

function liveAlerts(m) {
  const now = Date.now() / 1000;
  return (m?.alerts || []).filter(a => !(dismissed[akey(a)] > now));
}
// a hidden alert stays hidden while its condition holds; once it has been gone for 2 minutes the entry is dropped, so
// the next time (stuck again, another question) it shows. Expired snoozes go too.
function pruneDismissed(m) {
  const now = Date.now() / 1000, live = new Set((m.alerts || []).map(a => a.key));
  // a server that just started has not raised its alerts yet (some wait out a grace period of up to 15 minutes): an
  // alert missing then has not ended, so only expired snoozes go
  const warm = m.now - (m.server?.started || 0) >= 900;
  if (!warm) S.gone.clear();
  for (const k of live) S.gone.delete(k);
  let changed = false;
  for (const [k, until] of Object.entries(dismissed)) {
    const key = k.slice(0, k.indexOf('|'));
    if (warm && !live.has(key) && !S.gone.has(key)) S.gone.set(key, now);
    if (until <= now || (warm && !live.has(key) && now - S.gone.get(key) >= 120)) { delete dismissed[k]; changed = true; }
  }
  if (changed) store.set('ccprobe.dismissed', dismissed);
}
// the bell, and "N in other sessions": the session with the worst alert, on its Alerts tab
function jumpWorstAlert(elsewhere) {   // elsewhere === true: "N in other sessions →" (the bell passes its click event)
  const other = elsewhere === true, live = (S.model ? liveAlerts(S.model) : []).filter(a => !other || a.session !== S.sid);
  if (other || !sessAlerts(S.model, cur()).length) { const a = live.find(x => x.sev === 'red') || live[0]; if (a) selectSession(a.session); }
  S.tab = 'alerts'; renderPanel();
}
const sessAlerts = (m, s) => s ? liveAlerts(m).filter(a => a.session === s.id) : [];
// a tab with nothing for this session (no queue, no alerts) is not shown; none chosen, or one that is gone, falls back to
// the first one shown (WTS when there is a queue)
function tabsFor(s) {
  const has = { agent: true, events: !!s, wts: !!s?.wts, alerts: !!S.model && (sessAlerts(S.model, s).length > 0 || (S.alUndo?.sid === s?.id && S.tab === 'alerts')), tokens: !!s?.tokens?.n };
  document.querySelectorAll('.tabs button').forEach(b => { b.hidden = !has[b.dataset.tab]; });
  // a tab gone for a tick (the session missing from one refresh, a queue read that failed) is only stood in for: back
  // on it as soon as it is there again, unless the user picked another tab meanwhile
  // (a tab gone for longer, as Alerts once its last alert is fixed, stays left: one coming back much later is news, not a gap)
  if (S.tabWas && Date.now() - S.tabWas.at > 15000) S.tabWas = null;
  if (S.tabWas && S.tab === S.tabWas.to && has[S.tabWas.from]) S.tab = S.tabWas.from;
  if (S.tabWas && S.tab !== S.tabWas.to) S.tabWas = null;
  if (!has[S.tab]) { const to = has.wts ? 'wts' : 'agent'; S.tabWas = S.tab ? { from: S.tab, to, at: Date.now() } : null; S.tab = to; }
  return has;
}
// ---- the Events tab: what happened, newest first. The list comes from /api/feed while the tab is open (fetched again
// when the session's feed changes); the model carries only each session's recent ids, for the unread count ----
const FEEDCATS = [['task', 'Tasks'], ['agent', 'Agents'], ['window', 'Windows'], ['alert', 'Alerts'], ['session', 'Session']];
let feedCats = Object.assign({ task: true, agent: true, window: false, alert: true, session: true }, store.get('ccprobe.feedCats', {}));
let feedSeen = store.get('ccprobe.feedSeen', {});      // session id -> [server start, newest event id seen on its tab]
const SEVCOL = { ok: 'green', info: 'cyan', warn: 'amber', bad: 'red', you: 'rose' };
// the newest event id seen in this session; first sight (or a restarted server, whose ids start over) counts as seen
function seenId(s) {
  const st = S.model.server.started, r = feedSeen[s.id];
  if (r && r[0] === st) return r[1];
  const top = Math.max(0, ...(s.feed?.recent || []).map(x => x[0]));
  feedSeen[s.id] = [st, top]; store.set('ccprobe.feedSeen', feedSeen);
  return top;
}
function feedUnread(s) {
  if (!s?.feed || !S.model) return [];
  const seen = seenId(s);
  return s.feed.recent.filter(([id, cat]) => id > seen && feedCats[cat]);
}
function fetchFeed(s) {
  const rev = s.feed?.rev;
  if (S.feedBusy || (S.feedData?.sid === s.id && S.feedData.rev === rev)) return;
  if (S.feedFail?.sid === s.id && Date.now() - S.feedFail.at < 5000) return;   // a failed fetch: try again in a while
  S.feedBusy = true;
  fetch(`/api/feed?s=${encodeURIComponent(s.id)}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null).catch(() => null)
    .then(d => {
      S.feedBusy = false;
      if (d) { S.feedData = { sid: s.id, rev, items: d.items || [] }; S.feedFail = null; if (S.tab === 'events' && cur()) renderPanel(); }
      else S.feedFail = { sid: s.id, at: Date.now() };
    });
}
const dayOf = t => { const d = new Date(t * 1000), n = new Date(S.model.now * 1000), y = new Date(n); y.setDate(n.getDate() - 1);
  return d.toDateString() === n.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday'
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }); };
// how long it took, in the words of its kind: a window held, an alert open, an agent's run, a task's
function feedSpan(e, now) {
  if (e.hold) return e.end ? `${hhmm(e.t)}–${hhmm(e.end)} · ${dur(e.dur)}` : `holding · ${dur(now - e.t)}`;
  if (e.cat === 'alert') return e.end ? `resolved after ${dur(e.dur)}` : `open · ${dur(now - e.t)}`;
  if (e.dur == null) return '';
  return (e.cat === 'task' ? 'took ' : 'ran ') + dur(e.dur);
}
function feedItem(e, s, now, unread) {
  const known = id => id === 'lead' || (s.agents || []).some(a => a.id === id);
  const name = id => id === 'lead' ? 'Lead' : (s.agents || []).find(a => a.id === id)?.label;
  const chips = [];
  if (e.group) chips.push(`<span class="fgrp c-${GROUPCOL[e.group]}">${e.group}</span>`);
  // the agent: its name in the title is the link to it on the graph; else a link of its own
  const ag = e.agent && known(e.agent) ? e.agent : null, own = ag && e.title.startsWith(name(ag) + ' ');
  if (ag && !own) chips.push(`<button class="linkbtn" data-select="${esc(ag)}">${esc(name(ag))}</button>`);
  if (e.notes) chips.push(`<button class="linkbtn fnotes" data-notes="${e.n}">${icon('i-doc')}notes</button>`);
  const span = feedSpan(e, now);
  if (span) chips.push(`<span class="fspan">${esc(span)}</span>`);
  if (e.model) chips.push(`<span class="fmodel">${esc(modelName(e.model))}</span>`);
  if (e.runs_on) chips.push(`<span class="fmodel">${esc(e.runs_on)}</span>`);
  const quote = e.cat === 'agent' && /finished|stopped/.test(e.title) && e.detail;
  const title = own ? `<button class="linkbtn" data-select="${esc(ag)}">${esc(name(ag))}</button>${esc(e.title.slice(name(ag).length))}` : esc(e.title);
  return `<div class="fe s-${e.sev} c-${SEVCOL[e.sev] || 'cyan'}${e.end ? ' ended' : ''}${unread ? ' unread' : ''}">${icon(e.icon || 'i-run', 'fi')}<div class="fb">`
    + `<div class="ft"><span class="fh">${title}</span><span class="tm" data-tip="${esc(new Date(e.t * 1000).toLocaleString('en-GB'))} · ${esc(ago(e.t, now))}">${hhmm(e.t)}</span></div>`
    + (e.sub ? `<div class="fsub">${esc(e.sub)}</div>` : '')
    + (e.detail ? `<div class="fd${quote ? ' q' : ''}" data-tip="${esc(e.detail)}">${esc(e.detail)}</div>` : '')
    + (chips.length ? `<div class="fc">${chips.join('')}</div>` : '') + '</div></div>';
}
function eventsPanel(s) {
  fetchFeed(s);
  const fd = S.feedData?.sid === s.id ? S.feedData : null;
  if (!fd) return '<div class="empty-note">Loading the events…</div>';
  const now = S.model.now, all = fd.items;
  // what you had seen when you opened the tab: kept while you stay on it
  if (S.feedMark?.sid !== s.id) S.feedMark = { sid: s.id, id: seenId(s) };
  const top = Math.max(0, ...all.map(e => e.id), ...(s.feed?.recent || []).map(x => x[0]));
  if (top > seenId(s)) { feedSeen[s.id] = [S.model.server.started, top]; store.set('ccprobe.feedSeen', feedSeen); }
  const n = cat => all.filter(e => e.cat === cat).length;
  // a kind with no events has no chip (unless you turned it off: then it stays, to turn it back on)
  let h = '<div class="fcats" role="group" aria-label="Show these events">' + FEEDCATS.filter(([c]) => n(c) || !feedCats[c]).map(([c, w]) =>
    `<button data-fcat="${c}" aria-pressed="${!!feedCats[c]}" class="${feedCats[c] ? 'on' : ''}">${w} <span class="n">${n(c)}</span></button>`).join('') + '</div>';
  const list = all.filter(e => feedCats[e.cat]).slice(0, 400);
  if (!all.length) return h + '<div class="empty-note">Nothing yet. Tasks queued, started and done, agents starting and finishing, windows taken and freed, alerts: each shows here as it happens (since the server started; what the queue and the transcripts date is filled in).</div>';
  if (!list.length) return h + `<div class="empty-note">${all.length} events, all of kinds turned off above.</div>`;
  // what came since you last had the tab open has a cyan edge (until you leave the tab)
  let day = null;
  for (const e of list) {
    const d = dayOf(e.t);
    if (d !== day) { h += `<div class="fday">${d}</div>`; day = d; }
    h += feedItem(e, s, now, e.id > S.feedMark.id);
  }
  return h;
}
function alertsPanel() {
  const m = S.model, list = sessAlerts(m, cur());
  const nHidden = (m.alerts || []).filter(a => a.session === S.sid).length - list.length;
  const elsewhere = liveAlerts(m).filter(a => a.session !== S.sid).length;
  const n = sev => list.filter(a => a.sev === sev).length, clearable = list.length - n('red');
  const undo = S.alUndo?.sid === S.sid ? S.alUndo : null;
  // the header: counts by severity, then Clear (amber and info; red ones are dismissed one at a time) or, after it, Undo
  let h = '<div class="alhead">' + [['red', 'needs you'], ['amber', 'warn'], ['info', 'info']].filter(([v]) => n(v)).map(([v, w]) => `<span class="alsev ${v}">${n(v)} ${w}</span>`).join('');
  // Dismiss all (red ones too) shows only when there is a red one: without, Clear already takes everything
  if (undo) h += `<span class="alundo">${undo.n} ${undo.verb} · <button data-alundo data-k="al-act">Undo</button></span>`;
  else if (list.length) h += '<span class="alact">'
    + (clearable ? `<button class="alclear" data-alclear data-k="al-act" data-tip="Hide the amber and info alerts until they change · red ones stay">Clear ${clearable}</button>` : '')
    + (n('red') ? `<button class="alclear" data-alall data-k="al-all" data-tip="Dismiss every alert here, red ones too, until they change">Dismiss all</button>` : '') + '</span>';
  h += '</div>';
  if (!list.length) h += '<div class="empty-note">Nothing needs a look here.</div>';
  const foot = (nHidden ? `<div class="alfoot">${nHidden} hidden here · <button data-alshow>Show</button></div>` : '')
    + (elsewhere ? `<div class="alfoot"><button data-alelse>${elsewhere} in other session${elsewhere === 1 ? '' : 's'} →</button></div>` : '');
  const ss = new Map((m.sessions || []).map(s => [s.id, s]));
  return h + list.map(a => {
    const s = ss.get(a.session);
    const agentName = a.agent && s ? (a.agent === 'lead' ? 'lead' : (s.agents || []).find(x => x.id === a.agent)?.label) : null;
    return `<div class="alert ${a.sev}"><div class="at">${esc(a.title)}<span class="tm">since ${hhmm(a.since)}</span></div>
      <div class="ad">${esc(a.detail)}</div>
      <div class="aa"><span class="proj">${esc(a.project || '')}</span>${agentName ? `<button data-select="${esc(a.agent)}" data-sid="${esc(a.session)}">show ${esc(agentName)}</button>` : ''}
      <button data-dismiss="${esc(akey(a))}">Dismiss</button><button data-snooze="${esc(akey(a))}">Snooze 1h</button></div></div>`;
  }).join('') + foot;
}

$('panel').addEventListener('click', e => {
  const al = e.target.closest('[data-alclear],[data-alall],[data-alundo],[data-alshow],[data-alelse]');
  if (al) {
    if (al.hasAttribute('data-alelse')) return jumpWorstAlert(true);
    if (al.hasAttribute('data-alclear') || al.hasAttribute('data-alall')) {
      const all = al.hasAttribute('data-alall'), these = sessAlerts(S.model, cur()).filter(a => all || a.sev !== 'red');
      S.alUndo = { sid: S.sid, n: these.length, verb: all ? 'dismissed' : 'cleared', prev: these.map(a => [akey(a), dismissed[akey(a)]]) };
      for (const a of these) dismissed[akey(a)] = all ? 1e12 : CLEARED;
      S.panelFocus = 'al-act';   // Undo takes the place of whichever was pressed
    } else if (al.hasAttribute('data-alundo') && S.alUndo) {
      for (const [k, v] of S.alUndo.prev) { if (v === undefined) delete dismissed[k]; else dismissed[k] = v; }
      S.alUndo = null; S.panelFocus = 'al-act';   // back on Clear (or the header's first button when only red ones are left)
    } else if (al.hasAttribute('data-alshow')) {
      for (const a of (S.model.alerts || []).filter(x => x.session === S.sid)) { delete dismissed[akey(a)]; delete dismissed[a.key + '|' + a.title]; }
    }
    store.set('ccprobe.dismissed', dismissed);
    return render();
  }
  const hb = e.target.closest('[data-hist],[data-histall],[data-jumprow]');   // History: open/close, show all, a linked row
  if (hb) {
    if (hb.hasAttribute('data-hist')) { histOpen = !histOpen; store.set('ccprobe.histOpen', histOpen); return renderPanel(); }
    if (hb.hasAttribute('data-histall')) { const s = cur(); if (s) loadHistory(s); return renderPanel(); }
    return jumpRow(+hb.dataset.jumprow);
  }
  const nb = e.target.closest('[data-notes],[data-pic]');   // a task's notes: the reader over the graph
  if (nb) {
    if (nb.dataset.notes) return openReader(+nb.dataset.notes, +(nb.dataset.doc || 0), null, nb.dataset.find || null);
    const nn = nb.closest('[data-nn]');
    if (nn) return openReader(+nn.dataset.nn, 0, +nb.dataset.pic);
  }
  const mg = e.target.closest('[data-msg]');
  if (mg && !e.target.closest('[data-select]')) {
    const k = S.sid + '|' + mg.dataset.msg;
    if (!S.msgOpen.delete(k)) { S.msgOpen.add(k); for (const old of S.msgOpen) { if (S.msgOpen.size <= MSG_OPEN_KEEP) break; S.msgOpen.delete(old); } }
    return renderPanel();
  }
  const tf = e.target.closest('[data-tfold]');
  if (tf) return foldTable(cur(), tf.dataset.tfold, tf.getAttribute('aria-expanded') === 'true', true);
  const f = e.target.closest('[data-fold]');
  if (f) {
    // a fold says whether it is open (one open by default, the Agents on a task, closes on the first click); a "more"
    // link is closed by default
    const id = S.sel === 'lead' || !S.sel ? 'lead' : S.sel, part = f.dataset.fold;
    const v = !(f.hasAttribute('aria-expanded') ? f.getAttribute('aria-expanded') === 'true' : isOpen(id, part, false));
    S.open[id + '.' + part] = v; S.foldPref[part] = v; store.set('ccprobe.folds', S.foldPref);
    return renderPanel();
  }
  const fc = e.target.closest('[data-fcat]');
  if (fc) { feedCats[fc.dataset.fcat] = !feedCats[fc.dataset.fcat]; store.set('ccprobe.feedCats', feedCats); return render(); }
  const k = e.target.closest('[data-tk],[data-tkall],[data-tktab]');
  if (k) {
    if (k.dataset.tk) { S.tokKind = k.dataset.tk; store.set('ccprobe.tokKind', S.tokKind); }
    if (k.dataset.tkall) S.tokAll = !S.tokAll;
    if (k.dataset.tktab) S.tab = 'tokens';
    return renderPanel();
  }
  if (e.target.closest('.wrow.loose .crew.fin')) return;   // an AG row's finished helpers: a summary, not its agent (the row's select)
  const tk = e.target.closest('[data-select],[data-task]');   // a row, or a task's number: its task view (a helper's line: that helper)
  if (tk?.dataset.task) return openTaskRow(+tk.dataset.task, tk.dataset.agent);
  const t = e.target.closest('[data-select],[data-dismiss],[data-snooze],[data-jump]');
  if (!t) return;
  if (t.dataset.jump) {
    if (t.dataset.jump === 'HX' && !histOpen) { histOpen = true; store.set('ccprobe.histOpen', true); renderPanel(); }   // a jump there opens it
    foldTable(cur(), t.dataset.jump, false);     // so does one to a folded table
    // History is far down: straight there (a smooth scroll that long is cut short by the panel's next update)
    belowBar($('g-' + t.dataset.jump), t.dataset.jump === 'HX' ? 'auto' : 'smooth'); return;
  }
  if (t.dataset.dismiss) { dismissed[t.dataset.dismiss] = 1e12; store.set('ccprobe.dismissed', dismissed); return render(); }
  if (t.dataset.snooze) { dismissed[t.dataset.snooze] = Date.now() / 1000 + 3600; store.set('ccprobe.dismissed', dismissed); return render(); }
  if (t.dataset.sid && t.dataset.sid !== S.sid) selectSession(t.dataset.sid);
  showAgent(t.dataset.select);
});
// a WTS or History row with the keyboard: Enter or Space opens its task view, as a click does
$('panel').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.wrow[data-task], .hrow[data-task]')) { e.preventDefault(); openTaskRow(+e.target.dataset.task, e.target.dataset.agent); }
});
// an agent asked for (a click on its name): selected, back on the diagram if it was hidden or folded away, and flashed
function showAgent(id) {
  unhideAgents([id]);   // asked to see it: put it back on the diagram
  if ((cur()?.agents || []).find(a => a.id === id)?.finished) S.expandFinished = true;   // unfold them
  S.sel = id;
  if (!S.tab || S.tab === 'alerts') S.tab = 'agent';
  render();
  const n = S.nodes.get(S.sel);
  if (n && settings.motion !== 'off') { n.flash.classList.remove('go'); void n.flash.getBBox(); n.flash.classList.add('go'); }
}

// ---- timeline ----
// a message going up: an agent's answer to the lead, or to the agent that started it (a reply or a handback),
// drawn in violet; one going down (the lead's or a parent's message, a spawn) or across in teal (the user, 2026-12-13: "the
// lead send down the message and the worker send up the response, they use the same color"; then "teal down and purple up")
const msgUp = (s, m) => m.kind !== 'spawn' && (m.to === 'lead' || (s.agents || []).find(a => a.id === m.from)?.parent === m.to);
const nameIn = (s, id) => id === 'lead' ? 'lead' : ((s.agents || []).find(a => a.id === id)?.label || id.slice(0, 7));
function renderTimeline(s) {
  const svg = $('tl');
  if (!s || !S.model) { svg.textContent = ''; return; }
  const W = svg.clientWidth || 800, span = settings.span, now = S.model.now, t0 = now - span, X0 = 100;
  const agents = new Map((s.agents || []).map(a => [a.id, a]));
  const lanes = S.order.filter(id => id === 'lead' || agents.has(id));
  const fin = (s.agents || []).filter(a => a.finished && !lanes.includes(a.id) && !(a.id in hidden)).map(a => a.id);
  const LH = 15, rows = Math.min(lanes.length + (fin.length ? 1 : 0), 14), H = rows * LH + 22;
  const x = t => X0 + (t - t0) / span * (W - X0 - 14);
  const step = span <= 900 ? 180 : span <= 2700 ? 300 : span <= 7200 ? 900 : 3600;
  // calls within 3 px share a mark. The slots are cut in time, not on the screen, so a call keeps its company as the
  // timeline slides (screen slots split and rejoined close pairs on every refresh). Every slot's centre has the same
  // fraction of a pixel, so rounding them to device pixels moves all marks together and keeps their spacing exact.
  const BIN = 3 * span / (W - X0 - 14), dpr = devicePixelRatio || 1;
  const binX = b => Math.round(x((b + 0.5) * BIN) * dpr) / dpr;
  let h = '';
  for (let t = Math.ceil(t0 / step) * step; t <= now; t += step) h += `<line class="gridl" x1="${x(t)}" x2="${x(t)}" y1="2" y2="${H - 16}"/><text x="${x(t)}" y="${H - 3}" text-anchor="middle">${hhmm(t)}</text>`;
  const laneY = new Map();
  const drawLane = (key, ids, label, i, cls) => {
    const y = 10 + i * LH;
    ids.forEach(id => laneY.set(id, y));
    h += `<text class="lane-l${ids.includes(S.sel) ? ' sel' : ''}" data-lane="${esc(ids[0])}" x="0" y="${y + 4}">${esc(clip(label, 13))}</text><line class="lane" x1="${X0}" x2="${W - 14}" y1="${y}" y2="${y}"/>`;
    const bins = new Map();
    for (const id of ids) for (const [t, tool] of (s.events || {})[id] || []) {
      if (t < t0) continue;
      const b = Math.floor(t / BIN);
      const v = bins.get(b) || { n: 0, tool, t };
      v.n++; v.tool = tool; v.t = t; bins.set(b, v);
    }
    for (const [b, v] of bins) {
      const cl = `ev-${toolCls(v.tool)}${cls ? ' ' + cls : ''}`, cx = binX(b);
      h += v.n > 1 ? `<rect class="${cl}" x="${cx - 1.5}" y="${y - 4}" width="3" height="8" rx="1"><title>${v.n} calls · ${hhmm(v.t, 1)}</title></rect>`
        : `<circle class="${cl}" cx="${cx}" cy="${y}" r="2.8"><title>${hhmm(v.t, 1)} ${esc(v.tool)}</title></circle>`;
    }
    for (const id of ids) {
      const n = id === 'lead' ? s.lead : agents.get(id);
      for (const c of (n && n.compactions) || []) if (c >= t0) h += `<path class="cmp" d="M${x(c) - 4},${y - 7}h8l-4,6z"><title>compacted ${hhmm(c, 1)}</title></path>`;
    }
  };
  lanes.slice(0, fin.length ? 13 : 14).forEach((id, i) => drawLane(id, [id], id === 'lead' ? 'lead' : agents.get(id).label, i, agents.get(id)?.finished ? 'fin' : ''));
  if (fin.length) drawLane('fin', fin, `finished (${fin.length})`, Math.min(lanes.length, 13), 'fin');
  for (const m of s.messages || []) {
    if (m.t < t0) continue;
    const y1 = laneY.get(m.from), y2 = laneY.get(m.to);
    if (y1 == null || y2 == null || y1 === y2) continue;
    const xx = x(m.t);
    // a bow from the sender's lane that lands on the receiver's lane with an arrowhead
    const up = msgUp(s, m);
    h += `<path class="arc${up ? ' up' : ''}${m.from === S.sel || m.to === S.sel ? ' sel' : ''}" marker-end="url(#tlArrow${up ? 'Up' : ''})" d="M${xx},${y1} Q${xx + 14},${(y1 + y2) / 2} ${xx},${y2 - Math.sign(y2 - y1) * 1.5}"><title>${hhmm(m.t, 1)} ${esc(nameIn(s, m.from))} → ${esc(nameIn(s, m.to))}: ${esc(m.summary)}</title></path>`;
  }
  h += `<line class="now" x1="${W - 14}" x2="${W - 14}" y1="2" y2="${H - 16}"/>`;
  // drawn in CSS pixels (W is its own width); its height eases, so the graph above resizes smoothly, never in a jump
  svg.removeAttribute('viewBox'); svg.style.height = H + 'px';
  svg.innerHTML = '<defs><marker id="tlArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="4.5" markerHeight="4.5" orient="auto"><path class="tl-ah" d="M0,0L10,5L0,10z"/></marker>'
    + '<marker id="tlArrowUp" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="4.5" markerHeight="4.5" orient="auto"><path class="tl-ah up" d="M0,0L10,5L0,10z"/></marker></defs>' + h;
  const nEv = lanes.concat(fin).reduce((k, id) => k + ((s.events || {})[id] || []).filter(e => e[0] >= t0).length, 0);
  setT($('tlTitle'), `${pname(s)} · last ${dur(span)} · ${nEv} tool calls · ${(s.messages || []).filter(m => m.t >= t0).length} messages`);
}
$('tl').addEventListener('click', e => { const l = e.target.closest('[data-lane]'); if (l && l.dataset.lane !== 'fin') select(l.dataset.lane); });
new ResizeObserver(() => { if (S.model) renderTimeline(cur()); }).observe($('tl'));

// ---- tooltip: one shared div ----
let tipTimer = 0;
function showTip(anchor, text) {
  if (!text) return;
  S.tipAnchor = anchor;
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    const t = $('tip'), r = anchor.getBoundingClientRect();
    t.textContent = text; t.hidden = false;
    const tw = t.offsetWidth, th = t.offsetHeight;
    let x = r.right + 8, y = r.top;
    if (x + tw > innerWidth - 8) x = Math.max(8, r.left - tw - 8);
    if (y + th > innerHeight - 8) y = innerHeight - th - 8;
    t.style.left = x + 'px'; t.style.top = Math.max(8, y) + 'px';
  }, 150);
}
function hideTip() { clearTimeout(tipTimer); $('tip').hidden = true; S.tipAnchor = null; }
document.addEventListener('mouseover', e => {
  const t = e.target.closest('[data-tip]');
  if (t && !t.closest('#graph') && !(t.closest('#tokChip, #planChip') && !$('tokPop').hidden)) showTip(t, t.dataset.tip);   // no tip over its own popover
});
document.addEventListener('mouseout', e => { if (e.target.closest('[data-tip]')) hideTip(); });

// ---- notifications: once per new red alert, only while the tab is hidden ----
function notify(m) {
  for (const a of m.alerts || []) {
    const red = a.sev === 'red' || a.key.startsWith('asks:');
    if (!red || S.notified.has(a.key)) continue;
    S.notified.add(a.key);
    if (S.first || !settings.notify || !document.hidden || dismissed[akey(a)] > Date.now() / 1000) continue;
    try { if (Notification.permission === 'granted') new Notification(`ccprobe · ${a.project || ''}`, { body: a.title, tag: a.key }); } catch (e) { /* no notifications here */ }
  }
  const live = new Set((m.alerts || []).map(a => a.key));
  for (const k of [...S.notified]) if (!live.has(k)) S.notified.delete(k);   // it may fire again if it comes back
}

// ---- settings popover ----
function syncSettingsUi() {
  document.querySelectorAll('.seg[data-set]').forEach(seg => seg.querySelectorAll('button').forEach(b => {
    const on = String(settings[seg.dataset.set]) === b.dataset.v;
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
  }));
  document.querySelectorAll('input[data-set]').forEach(i => { i.checked = !!settings[i.dataset.set]; });
}
document.addEventListener('click', e => {
  const b = e.target.closest('.seg[data-set] button');
  if (b) {
    const k = b.closest('.seg').dataset.set;
    settings[k] = k === 'span' ? +b.dataset.v : b.dataset.v;
    saveSettings(); applyTheme(); syncSettingsUi();
    if (S.model) { if (k === 'motion') clearGraph(); render(); }
    return;
  }
  const tp = $('tokPop');
  if (e.target.closest('#tokChip, #planChip')) { tp.hidden = !tp.hidden; hideTip(); renderTokPop(S.model); return; }
  const ts = e.target.closest('[data-tksid]');
  if (ts) { tp.hidden = true; selectSession(ts.dataset.tksid); S.tab = 'tokens'; renderPanel(); return; }
  if (!tp.hidden && !e.target.closest('#tokPop')) tp.hidden = true;
  const pop = $('settings');
  if (e.target.closest('#gearBtn')) { pop.hidden = !pop.hidden; $('gearBtn').setAttribute('aria-expanded', String(!pop.hidden)); syncSettingsUi(); return; }
  if (!pop.hidden && !e.target.closest('#settings')) { pop.hidden = true; $('gearBtn').setAttribute('aria-expanded', 'false'); }
});
document.querySelectorAll('input[data-set]').forEach(i => i.addEventListener('change', async () => {
  const k = i.dataset.set;
  settings[k] = i.checked;
  if (k === 'notify' && i.checked) {
    try {
      const p = await Notification.requestPermission();
      if (p !== 'granted') { settings.notify = false; i.checked = false; $('popFoot').textContent = 'Notifications are blocked for this page in the browser settings.'; }
    } catch (e) { settings.notify = false; i.checked = false; }
  }
  saveSettings(); applyTheme();
  if (S.model) render();
}));
$('resetBtn').addEventListener('click', () => {
  dismissed = {}; store.set('ccprobe.dismissed', dismissed);
  hidden = {}; store.set('ccprobe.hidden', hidden);
  autoHid = {}; store.set('ccprobe.autoHid', autoHid);
  railOrder = { v: 1, keys: [] }; store.set('ccprobe.railOrder', railOrder); S.railForce = true;
  resetSplitters();
  S.expandFinished = false; S.userPanned = false;
  if (S.model) { clearGraph(); render(); }
});

// ---- keyboard ----
document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea, select')) return;
  if (readerKey(e)) return void e.preventDefault();
  if (e.key === 'Escape') { if (!$('settings').hidden) $('settings').hidden = true; else if (!$('tokPop').hidden) $('tokPop').hidden = true; else select('lead'); }
  else if (e.key === 'f' || e.key === 'F') doFit();
  else if (e.key.length === 1 && '12345'.includes(e.key)) {   // the shown tabs, in order
    tabsFor(cur()); const t = [...document.querySelectorAll('.tabs button:not([hidden])')][+e.key - 1]?.dataset.tab; if (t) { S.tab = t; S.tabWas = null; renderPanel(); }
  }
  else if (e.key === '[' || e.key === ']') {
    const ss = [...$('railList').children].map(b => b.dataset.sid); const i = ss.indexOf(S.sid);   // as shown
    if (ss.length) selectSession(ss[(i + (e.key === ']' ? 1 : -1) + ss.length) % ss.length]);
  }
});

// ---- splitters: drag to resize the sessions panel (left) and the side panel (right); widths are kept in settings ----
const STAGE_MIN = 360;   // the graph keeps at least this much between the two panels
function splitter(id, { cssVar, key, min, def, frac, left }) {
  const sp = $(id);
  const width = () => parseInt(getComputedStyle(document.documentElement).getPropertyValue(cssVar), 10) || def;
  const other = () => (left ? sideW : railW)();
  const set = (w, save) => {
    const max = Math.max(min, Math.round(Math.min(innerWidth * frac, innerWidth - other() - STAGE_MIN - 14)));
    w = Math.round(Math.min(max, Math.max(min, w)));
    document.documentElement.style.setProperty(cssVar, w + 'px');   // CSSOM: allowed by the CSP
    sp.setAttribute('aria-valuenow', w); sp.setAttribute('aria-valuemin', min); sp.setAttribute('aria-valuemax', max);
    if (save) { settings[key] = w; saveSettings(); }
    return w;
  };
  const at = x => left ? x : innerWidth - x;   // the panel's width if its edge sat at x
  sp.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const grab = at(ev.clientX) - width();   // keep the pointer where it took hold
    sp.setPointerCapture(ev.pointerId);
    sp.classList.add('drag'); document.body.classList.add('resizing'); hideTip();
    const move = e => set(at(e.clientX) - grab, false);
    const up = e => {
      sp.removeEventListener('pointermove', move); sp.removeEventListener('pointerup', up); sp.removeEventListener('pointercancel', up);
      sp.classList.remove('drag'); document.body.classList.remove('resizing');
      set(at(e.clientX) - grab, true);
      if (S.model) renderTimeline(cur());
    };
    sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up); sp.addEventListener('pointercancel', up);
  });
  sp.addEventListener('dblclick', () => set(def, true));
  sp.addEventListener('keydown', e => {
    const step = (e.shiftKey ? 80 : 20) * (left ? 1 : -1);   // the arrow points the way the edge moves
    if (e.key === 'ArrowRight') { e.preventDefault(); set(width() + step, true); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); set(width() - step, true); }
    else if (e.key === 'Home') { e.preventDefault(); set(def, true); }
  });
  return { set, width, def, key };
}
const SIDE = splitter('splitter', { cssVar: '--side-w', key: 'sideW', min: 280, def: 380, frac: .6, left: false });
const RAIL = splitter('splitterL', { cssVar: '--rail-w', key: 'railW', min: 160, def: 230, frac: .35, left: true });
function sideW() { return SIDE.width(); }
function railW() { return RAIL.width(); }
const resetSplitters = () => { RAIL.set(RAIL.def, true); SIDE.set(SIDE.def, true); };
addEventListener('resize', () => { RAIL.set(settings.railW || RAIL.def, false); SIDE.set(settings.sideW || SIDE.def, false); });   // re-clamp to the new window
RAIL.set(settings.railW || RAIL.def, false); SIDE.set(settings.sideW || SIDE.def, false);

applyTheme();
syncSettingsUi();
const hashTab = (location.hash.match(/tab=(agent|events|wts|alerts|tokens)/) || [])[1];
if (hashTab) S.tab = hashTab;
if (/\bpoll\b/.test(location.hash)) startPolling(); else connect();   // #poll: plain polling (headless checks, odd proxies)
