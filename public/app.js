import { view as nightView, houseDay, shift, asDate, steps, isOpen } from './house.js';
import { report, roast, POINTS } from './report.js';

const $ = (i) => document.getElementById(i);
const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const COL = ['#ffb3c4', '#93d3ff', '#c3ea7d', '#ffbf7a', '#d8c4ff', '#8fe6d2', '#f3e08f', '#ffd0ea'];
const myTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
// Starter list offered at first setup. Nothing is saved until someone presses Start.
// id, name, what done means, grown-ups only, looked at every night
const START = [
  ['dishes', 'Dishes', 'Sink is empty\nDishwasher loaded or dishes drying\nSink rinsed out', 0, 1],
  ['counters', 'Counters', 'Food put away\nCounters wiped\nStove off and wiped', 1, 1],
  ['table', 'Table', 'Nothing left on it\nWiped\nChairs pushed in', 0, 1],
  ['living', 'Living room', 'Cups and plates to the kitchen\nBlankets folded\nStuff off the floor', 0, 1],
  ['bathroom', 'Bathroom', 'Towels hung up\nSink wiped\nClothes off the floor', 0, 1],
  ['door', 'Front door', 'Shoes in their place\nCoats and bags hung up', 0, 1],
  ['floors', 'Floors', 'Kitchen floor swept\nNo crumbs you can feel', 0, 1],
  ['trash', 'Trash', 'Kitchen bag taken out if full\nNew bag in\nRecycling out of the kitchen', 0, 1],
  ['laundry', 'Laundry', 'Nothing wet left in the washer\nOne load put away', 0, 1],
  ['pets', 'Pets', 'Food and water filled\nMess cleaned up', 0, 0],
  ['hall', 'Hall and stairs', 'Nothing on the stairs\nHallway clear', 0, 0],
];
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch { /* private mode */ } },
};
const tab = {
  get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch { /* private mode */ } },
};

let docs = {}; // what the house has saved
let sent = []; // taps not confirmed yet: {id, docs:[[path, value]], as, done}
let screen = 'load', draft = null;
let linked = null, borrowed = tab.get('lo-as'), email = '', pushKey = '', faces = {}, logins = [], removed = [], asks = [], asked = null, out = false, why = ''; // who this login is, and who is using it right now
let log = null, range = 7, picked = null; // the scoreboard: its events, how many nights, and the night tapped
let redo = {}, timer = +ls.get('lo-timer') || 0, hasSub = false;

/* ---------- connection ---------- */
let ws = null, up = false, retry = 0, retryTimer, slowTimer, heard = 0, nextId = 1;
const waiting = new Map(); // other messages, by id
function connect() {
  clearTimeout(retryTimer);
  if (out) return;
  if (ws && ws.readyState < 2) return;
  const s = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`);
  clearTimeout(slowTimer);
  slowTimer = setTimeout(() => { if (s === ws && !up) { s.close(); lost(s); } }, 10000);
  s.onmessage = (ev) => { if (s !== ws) return; heard = Date.now(); if (ev.data !== 'pong') receive(JSON.parse(ev.data)); };
  s.onclose = () => lost(s);
}
async function lost(s) {
  if (s !== ws) return;
  ws = null; up = false; clearTimeout(slowTimer);
  if (out) return;
  for (const w of waiting.values()) w(false);
  waiting.clear();
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, Math.min(30000, 1000 * 2 ** retry++) * (0.7 + Math.random() * 0.6));
  if (retry > 1) note(sent.length ? 'No connection. Your taps will be saved once you’re back.' : 'No connection. Trying again.');
  try { // an expired login answers with a redirect to the sign-in page
    const r = await fetch('/api/ping', { redirect: 'manual', cache: 'no-store' });
    if (r.type === 'opaqueredirect' || r.status === 401 || r.status === 403) { clearTimeout(retryTimer); note('Your login ran out.', 'Sign in again'); }
  } catch { /* offline */ }
}
function alive() {
  if (!ws) return connect();
  if (!up) return;
  const t = Date.now(), s = ws; s.send('ping');
  setTimeout(() => { if (s === ws && heard < t) { s.close(); lost(s); } }, 6000);
}
setInterval(() => { if (!document.hidden) alive(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { retry = 0; alive(); draw(); } });
addEventListener('online', () => { retry = 0; alive(); });

function receive(m) {
  if (m.t === 'out') { // a grown-up took this person off the list
    out = true; docs = {}; sent = []; faces = {}; log = null; linked = null; draft = null; screen = 'load';
    if ($('dlg').open) $('dlg').close();
    $('sub').textContent = 'Signed out'; note('You’re not in this house any more. A grown-up can let you back in under “Edit people and spots”.', 'Try again'); draw(); return;
  }
  if (m.t === 'all') {
    up = true; retry = 0; clearTimeout(slowTimer); note('');
    ({ docs, me: linked, email, push: pushKey, faces, asks = [], asked = null } = m);
    if (!linked && docs['home/main']) { screen = 'home'; draft = null; log = null; if ($('dlg').open) $('dlg').close(); }
    for (const s of sent) transmit(s);
    if (!docs['home/main'] && screen === 'load') edit();
    else if (screen === 'load') screen = 'home';
    refreshSub();
    refreshLog();
    draw();
  } else if (m.t === 'faces') {
    ({ faces } = m); draw();
  } else if (m.t === 'asks') {
    ({ asks } = m); draw();
  } else if (m.t === 'docs') {
    for (const [p, v] of m.docs) { if (v === null) delete docs[p]; else docs[p] = v; }
    // Someone else finished setting up while this form was open.
    if (screen === 'edit' && draft?.first && docs['home/main'] && !sent.length) { draft = null; screen = 'home'; }
    clearTimeout(logTimer); logTimer = setTimeout(refreshLog, screen === 'report' ? 300 : 3000);
    draw();
  } else if (m.t === 'ok' || m.t === 'no') {
    const i = sent.findIndex((s) => s.id === m.id), ok = m.t === 'ok'; why = m.say || '';
    if (i >= 0) { const [s] = sent.splice(i, 1); if (!ok) sorry(); s.done(ok); draw(); }
    waiting.get(m.id)?.(ok && (m.data ?? true)); waiting.delete(m.id);
  }
}
const transmit = (s) => ws.send(JSON.stringify({ op: 'put', id: s.id, as: s.as, docs: s.docs }));
/** Saves documents together. Shows them at once and keeps them until the house confirms. */
function put(...pairs) {
  return new Promise((done) => { const s = { id: nextId++, docs: pairs, as: me(), done }; sent.push(s); if (up) transmit(s); draw(); });
}
function ask(m) {
  if (!up) return Promise.resolve(false);
  return new Promise((done) => { const id = nextId++; waiting.set(id, done); ws.send(JSON.stringify({ ...m, id })); });
}

let logTimer;
async function refreshLog() { if (!linked) return; const x = await ask({ op: 'report' }); if (Array.isArray(x)) { log = x; draw(); } }

/* ---------- facts ---------- */
const get = (p) => { for (let i = sent.length - 1; i >= 0; i--) for (const [q, v] of sent[i].docs) if (q === p) return v ?? undefined; return docs[p]; };
function allSpots() {
  const ids = new Set(Object.keys(docs).filter((p) => p.startsWith('spots/')));
  for (const s of sent) for (const [p] of s.docs) if (p.startsWith('spots/')) ids.add(p);
  return [...ids].map((p) => ({ ...get(p), id: p.slice(6), gone: !get(p) })).filter((s) => !s.gone);
}
const today = () => houseDay(Date.now(), get('home/main')?.tz || myTz);
const now = () => nightView(get, allSpots(), today());
function me() { const P = get('home/main')?.people || [], ok = (id) => P.some((p) => p.id === id); return ok(borrowed) ? borrowed : ok(linked) ? linked : null; }
/** Grown-up powers go by the login, and pause while the screen is lent to a kid. */
function grown() { const P = get('home/main')?.people || [], f = (id) => P.find((p) => p.id === id); return !!f(linked) && !f(linked).kid && !f(me())?.kid; }
const face = (id) => (faces[id] ? `<img class="face" src="/api/face/${e(id)}?v=${e(faces[id])}" alt="">` : '');
const color = (v, id) => COL[Math.max(0, v.people.findIndex((p) => p.id === id)) % COL.length];
const setItem = (id, x) => put([`nights/${today()}/items/${id}`, x]);
const setNight = (x) => { const d = today(); return put([`nights/${d}`, { ...(get('nights/' + d) || {}), day: d, ...x }]); };

/* ---------- drawing ---------- */
function html(el, s) { if (el._h === s) return; const f = document.activeElement, id = f && el.contains(f) && f.id; el.innerHTML = s; el._h = s; if (id) $(id)?.focus(); }
const sorry = () => { toast(why || 'That didn’t save. Try it again.'); why = ''; };
let tt; function toast(m) { $('toast').textContent = m; $('toast').hidden = false; clearTimeout(tt); tt = setTimeout(() => { $('toast').hidden = true; }, 6000); }
function note(m, button) { $('note').hidden = !m; html($('note'), m ? e(m) + (button ? `<br><button data-a="reload">${e(button)}</button>` : '') : ''); }
const listNames = (L) => L.map((s) => e(s.name)).join(', ');
const btn = (v, p, act, pre, on, c = color(v, p.id), extra = '', before = '') => `<button id="${pre}-${e(p.id)}" data-a="${act}" data-v="${e(p.id)}" style="--c:${c}" aria-pressed="${on}">${before}${e(p.name)}${extra}</button>`;

function draw() {
  const home = screen === 'home' && !!get('home/main');
  $('report').hidden = screen !== 'report';
  $('setup').hidden = screen !== 'edit'; $('tonight').hidden = $('low').hidden = !home;
  if (!home) { html($('who'), ''); if (screen === 'report') drawReport(); if (screen === 'edit') $('sub').textContent = draft?.first ? 'A nightly house check that takes turns' : 'Changing the setup'; return; }
  const v = now(), c = v.checker(), mine = me(), day = today();
  const week = log && scores(7), holder = week ? week.couch.map((s) => s.id) : [];
  $('sub').textContent = asDate(day).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }) + ' · ' + c.name + ' is the checker';
  html($('who'), v.people.map((p) => btn(v, p, 'me', 'me', mine === p.id, undefined, holder.includes(p.id) ? COUCH_TAG : '', face(p.id))).join(''));
  html($('wins'), v.active.map((s) => {
    const t = v.item(s.id), b = !t ? 0 : t.s === 'pass' ? 100 : t.s === 'done' ? 60 : 0, w = t && t.s !== 'pass' && v.person(t.who);
    const say = !t ? 'not looked at yet' : t.s === 'pass' ? 'finished' : t.s === 'done' ? 'done, waiting for the final check' : 'job for ' + (w ? w.name : 'nobody yet');
    return `<button id="w-${e(s.id)}" data-a="spot" data-v="${e(s.id)}" aria-label="${e(s.name)}: ${e(say)}"><span class="pane" style="--b:${b}%">${w ? `<span class="tag" style="--c:${color(v, w.id)}">${e(w.name)}</span>` : ''}</span><span class="nm">${e(s.name)}</span></button>`;
  }).join(''));
  $('attic').setAttribute('fill', v.closed ? '#123f48' : '#ffd573');
  html($('card'), card(v, c, mine, day));
  let wk = '';
  for (let i = -3; i < 4; i++) {
    const k = shift(day, i), n = v.night(k), past = i < 0, q = past ? v.person(n.by) : v.checker(k);
    wk += `<div class="${i ? '' : 'now '}${past ? 'past ' : ''}${n.closedAt ? 'slept' : ''}"><small>${i ? asDate(k).toLocaleDateString(undefined, { weekday: 'short' }) : 'Now'}</small><b style="${q && !n.closedAt ? `--c:${color(v, q.id)}` : ''}">${q ? (!n.closedAt && face(q.id)) || e([...q.name][0].toUpperCase()) : ''}</b><small>${q ? e(q.name) : past && n.closedAt ? 'Asleep' : '&nbsp;'}</small></div>`;
  }
  html($('week'), wk);
  $('tweaks').hidden = !grown();
  html($('asks'), grown() ? asks.map((a) => { const p = v.person(a.person); return p ? `<div class="askbox"><p><b>${e(a.email)}</b> wants to join as <b>${e(p.name)}</b>, a grown-up.</p><div class="row"><button class="main" data-a="answer" data-v="${e(a.email)}" data-w="1">Let them in</button><button data-a="answer" data-v="${e(a.email)}">No</button></div></div>` : ''; }).join('') : '');
  $('low').hidden = !mine;
  html($('tweak'), `<p>Checker tonight</p><div class="pick">${v.people.map((p) => btn(v, p, 'ck', 'ck', c.id === p.id)).join('')}</div><p>Not home tonight</p><div class="pick">${v.people.map((p) => btn(v, p, 'aw', 'aw', v.isAway(p.id), '#ffe08a')).join('')}</div><div class="pick"><button data-a="off" data-v="${day}" data-w="${v.off ? '' : 1}">${v.off ? 'Night’s back on' : 'Night off for everyone'}</button></div>`);
  html($('score'), `<h2>Scoreboard</h2>${week?.top.length ? `<p>${namesOf(week.top)} ${week.top.length > 1 ? 'are' : 'is'} ahead this week with ${week.top[0].points} points.${week.couch.length ? ` The couch has claimed ${namesOf(week.couch)}.` : ''}</p>` : '<p>Points, the graph and the receipts. It fills in as you finish nights.</p>'}<button class="main" data-a="score">See the scoreboard</button>`);
  html($('phone'), phone(v));
  tick();
}
const ul = (s) => `<ul class="steps">${steps(s).map((x) => `<li>${e(x)}</li>`).join('')}</ul>`;
const giveTo = (v, s, skip) => {
  const F = v.fair(s);
  return `<div class="give">${F.filter((p) => p.id !== skip).map((p) => { const n = v.load(p.id); return `<button id="g-${e(s.id)}-${e(p.id)}" data-a="give" data-v="${e(s.id)}" data-w="${e(p.id)}" style="--c:${color(v, p.id)}"><span>${face(p.id)}${p.id === me() ? 'Me, ' + e(p.name) : e(p.name)}</span><small>${n === 1 ? '1 job' : n + ' jobs'}${p === F[0] && F.length > 1 ? ', fairest pick' : ''}</small></button>`; }).join('')}</div>${s.adult ? '<p class="k" style="margin-top:8px">Grown-ups only.</p>' : ''}`;
};
const tickRow = (s, i, x, act, on, pre) => `<li style="padding:0"><button id="${pre}-${e(s.id)}-${i}" data-a="${act}" data-v="${e(s.id)}" data-w="${i}" aria-pressed="${on}"><i></i><span>${e(x)}</span></button></li>`;

function card(v, c, mine, day) {
  const want = !mine && v.person(asked);
  if (want) return `<p class="k">Nearly in</p><h2>Waiting for a grown-up</h2><p>Someone who’s already in has to say you’re ${e(want.name)}. Ask them to open the app and tap “Let them in”.</p><p class="sep">Not ${e(want.name)}?</p><div class="give">${v.people.filter((p) => p.id !== asked).map((p) => `<button id="iam-${e(p.id)}" data-a="iam" data-v="${e(p.id)}" style="--c:${color(v, p.id)}">${e(p.name)}</button>`).join('')}</div>`;
  if (!mine) return `<p class="k">You’re signed in as ${e(email)}</p><h2>Which one are you?</h2><div class="give">${v.people.map((p) => `<button id="iam-${e(p.id)}" data-a="iam" data-v="${e(p.id)}" style="--c:${color(v, p.id)}"><span>${face(p.id)}${e(p.name)}</span></button>`).join('')}</div>`;
  if (!v.active.length) return '<h2>No spots yet</h2><p>A grown-up can add some under “Edit people and spots”.</p>';
  if (v.closed) return `<p class="k">All done</p><h2>The house is asleep</h2><p>You’ll wake up to a clean one. Tomorrow’s checker is <b>${e(v.checker(shift(day, 1)).name)}</b>.</p><div class="row"><button class="main" data-a="score">See the scoreboard</button><button data-a="reopen">Turn the lights back on</button></div>`;
  if (v.off) return `<p class="k">No jobs tonight</p><h2>Night off</h2><p>It doesn’t count for or against anyone.</p>${grown() ? `<div class="row"><button data-a="off" data-v="${day}">Night’s back on</button></div>` : ''}`;
  const boss = mine === c.id, own = v.open.filter((s) => v.item(s.id).who === mine), others = v.open.filter((s) => v.item(s.id).who !== mine);
  if (boss && v.toLook.length) {
    const s = v.toLook[0], t = v.item(s.id);
    return `<p class="k">Look round, ${v.toLook.length} to go</p><h2>${e(s.name)}</h2><p>${t ? 'The person who had this isn’t here tonight. Is it fine now?' : 'Go and stand there. Is it like this?'}</p>${ul(s)}<button class="main wide" data-a="fine" data-v="${e(s.id)}">Yes, it’s fine</button><p class="sep">No, give it to</p>${giveTo(v, s)}`;
  }
  if (own.length) {
    const s = own[0], t = v.item(s.id), S = steps(s), k = t.k || [], left = S.filter((x, i) => !k.includes(i)).length;
    return `<p class="k">Your job${own.length > 1 ? `, then ${own.length - 1} more` : ', the only one left'}</p><h2>${e(s.name)}</h2>${t.s === 'back' ? `<p class="back">${e(c.name)} looked. Just the unticked bit${left === 1 ? '' : 's'} left.</p>` : ''}<ul class="steps">${S.map((x, i) => tickRow(s, i, x, 'step', k.includes(i), 's')).join('')}</ul><button class="main wide" data-a="done" data-v="${e(s.id)}" ${left ? 'disabled' : ''}>${left ? 'Tick each one, then Done' : 'Done'}</button><div class="row"><button data-a="timer"><span id="clock">Start a 10-minute timer</span></button></div>`;
  }
  if (boss && v.ready.length) {
    const s = v.ready[0], r = redo[s.id] || [];
    return `<p class="k">Final check, ${v.ready.length} ready</p><h2>${e(s.name)}</h2><p>${e(v.person(v.item(s.id).who)?.name || 'Someone')} says it’s done. Tap anything that isn’t.</p><ul class="steps redo">${steps(s).map((x, i) => tickRow(s, i, x, 'redo', r.includes(i), 'r')).join('')}</ul>${r.length ? `<button class="main wide" data-a="back" data-v="${e(s.id)}">Send back for ${r.length === 1 ? 'that one' : 'those ' + r.length}</button>` : `<button class="main wide" data-a="pass" data-v="${e(s.id)}">All good, blind down</button>`}`;
  }
  if (boss && !v.left) return `<p class="k">Every blind is down</p><h2>That’s the whole house</h2><p>${v.people.map((p) => e(p.name)).join(', ').replace(/, ([^,]*)$/, ' and $1')}, nice work.</p><button class="main wide" style="margin-top:14px" data-a="close">Turn out the lights</button>`;
  if (boss) return `<p class="k">Nothing for you right now</p><h2>Waiting on ${others.length === 1 ? 'one job' : others.length + ' jobs'}</h2><ul class="steps">${others.map((s) => `<li><b>${e(v.person(v.item(s.id).who)?.name)}</b>: ${e(s.name)}</li>`).join('')}</ul><p>It’ll pop up here for the final check.</p>`;
  if (v.toLook.length) return `<p class="k">Hang on</p><h2>${e(c.name)} is looking round</h2><p>If there’s a job for you it will show up here.</p>`;
  return `<p class="k">You’re done</p><h2>Nothing left for you</h2><p>${v.ready.length ? `${e(c.name)} still has to check: ${listNames(v.ready)}. Stay close in case one comes back.` : others.length ? `Still going: ${listNames(others)}. Helping is allowed.` : `${e(c.name)} just needs to turn out the lights.`}</p>`;
}
function tick() {
  const c = $('clock'); if (!c) return;
  const s = Math.ceil((timer - Date.now()) / 1000);
  c.textContent = !timer ? 'Start a 10-minute timer' : s > 0 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left, tap to stop` : 'Time’s up! Tap to clear';
}

/* ---------- scoreboard ---------- */
const COUCH = '<svg viewBox="0 0 200 120" aria-hidden="true"><ellipse cx="100" cy="112" rx="92" ry="7" fill="#d5e5de"/><path d="M34 104h10v10H34zM156 104h10v10h-10z" fill="#4c1a1c"/><rect x="28" y="30" width="144" height="60" rx="16" fill="#a93c2d"/><rect x="28" y="70" width="144" height="36" rx="8" fill="#dd5b45"/><rect x="14" y="54" width="28" height="52" rx="13" fill="#c44a38"/><rect x="158" y="54" width="28" height="52" rx="13" fill="#c44a38"/><path d="M99 28c21 0 31 17 30 36-1 20-12 32-30 32S70 84 70 63c0-20 10-35 29-35z" fill="#d9a766"/><path d="M99 28c21 0 31 17 30 36-1 20-12 32-30 32 14-9 19-20 18-36-1-15-7-27-18-32z" fill="#bf8b4c"/><g fill="#8f6331"><circle cx="82" cy="44" r="2.500"/><circle cx="112" cy="80" r="2.500"/><circle cx="84" cy="82" r="2"/></g><path d="M82 58h12M102 58h12" stroke="#2b1a10" stroke-width="3.500" stroke-linecap="round"/><path d="M91 72q7 4 14 0" fill="none" stroke="#2b1a10" stroke-width="3" stroke-linecap="round"/><path d="M128 70l18 6" stroke="#bf8b4c" stroke-width="7" stroke-linecap="round"/><rect x="140" y="66" width="9" height="22" rx="3" fill="#0b2b30" transform="rotate(14 144 77)"/></svg>';
const COUCH_TAG = '<svg class="ct" viewBox="0 0 24 16" role="img" aria-label=", has the couch trophy"><path d="M5 1h14a3 3 0 0 1 3 3v3H2V4a3 3 0 0 1 3-3z" fill="#7c2a2c"/><path d="M0 7a2 2 0 0 1 4 0v3h16V7a2 2 0 0 1 4 0v7H0z" fill="#dd5b45"/></svg>';
const scores = (n) => { const h = get('home/main'); return report(log || [], h.people, today(), n, shift(h.anchor, 1)); };
const namesOf = (L) => L.map((s) => e(s.name)).join(' and ');
const nice = (d, o = { weekday: 'short', month: 'short', day: 'numeric' }) => asDate(d).toLocaleDateString(undefined, o);
const clock = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
// Columns of the graph: single nights, or weeks when there are too many nights to tap.
function columns(R) {
  if (range < 90) return R.nights.map((n) => ({ from: n.day, to: n.day, label: nice(n.day), off: !n.counts, per: n.per }));
  const out = [];
  for (let end = R.nights.length; end > 0; end -= 7) {
    const part = R.nights.slice(Math.max(0, end - 7), end), per = {};
    for (const n of part) for (const [id, x] of Object.entries(n.per)) { per[id] ||= { finished: 0, missed: 0 }; per[id].finished += x.finished; per[id].missed += x.missed; }
    out.unshift({ from: part[0].day, to: part.at(-1).day, label: `${nice(part[0].day, { month: 'short', day: 'numeric' })} to ${nice(part.at(-1).day, { month: 'short', day: 'numeric' })}`, off: part.every((n) => !n.counts), per });
  }
  return out;
}
function drawReport() {
  $('sub').textContent = 'Points, graph and receipts';
  const h = get('home/main'), v = now(), el = $('report').firstElementChild;
  const pills = `<div class="pick" role="group" aria-label="How far back">${[[7, '7 nights'], [30, '30 nights'], [90, '90 nights']].map(([n, t]) => `<button id="rg-${n}" data-a="range" data-v="${n}" style="--c:#ffe08a" aria-pressed="${range === n}">${t}</button>`).join('')}</div>`;
  const head = `<div class="rephead"><h2>Scoreboard</h2><button data-a="home">Back to tonight</button></div>${pills}`;
  if (!log) { html(el, head + '<p>Fetching the log.</p>'); return; }
  const R = scores(range), most = Math.max(1, ...R.board.map((s) => s.points)), since = shift(h.anchor, 1);
  const trophies = `<div class="trophies"><div class="troph"><h3>${R.top.length ? `${namesOf(R.top)} ${R.top.length > 1 ? 'are tied on top' : 'is on top'}` : 'Nobody’s on the board yet'}</h3><p>${R.top.length ? `${R.top[0].points} points. Top spot picks the music tomorrow.` : 'Finish a job to get the first points.'}</p></div>
  <div class="troph couch">${COUCH}<h3>${R.couch.length ? `The couch has claimed ${namesOf(R.couch)}` : R.warm ? 'The couch is empty' : 'The couch is waiting'}</h3>${R.couch.length ? R.couch.map((s) => `<p>${R.couch.length > 1 ? `<b>${e(s.name)}:</b> ` : ''}${e(roast(s, today()))}</p>`).join('') + '<p class="k">Finish what you’re given and it lets go.</p>' : `<p>${R.warm ? 'Nobody left anything undone. Suspicious.' : 'It needs to see someone get three chances before it picks a favorite.'}</p>`}</div></div>`;
  const board = `<h3>Standings</h3><ol class="board">${R.board.map((s) => `<li><span class="rk">${s.rank}</span><div><div class="bl"><b>${face(s.id)}${e(s.name)}</b><b>${s.points}</b></div><div class="bar"><i style="width:${(s.points / most) * 100}%;background:${color(v, s.id)}"></i></div><p>${s.given ? `Finished ${s.finished} of ${count(s.given, 'job')}, ${s.first} first try` : 'No jobs yet'}${s.turns ? `. Closed ${s.kept} of ${count(s.turns, 'checker night')}` : ''}.</p></div></li>`).join('')}</ol><p class="hint">${POINTS.job} points for a finished job, ${POINTS.first} more if it passes first try, ${POINTS.night} for the checker when the lights go out. The couch goes by the share of jobs and checker nights left undone, so being handed fewer jobs can’t land you on it.</p>`;
  const C = columns(R), up1 = Math.max(1, ...C.flatMap((c) => Object.values(c.per).map((x) => x.finished))), dn = Math.max(...C.flatMap((c) => Object.values(c.per).map((x) => x.missed)), 0);
  const sel = C.find((c) => c.from <= picked && picked <= c.to) || C.at(-1), si = C.indexOf(sel);
  const U = 52, D = dn ? Math.max(14, Math.round((U * dn) / up1)) : 0, dk = Math.min(D, 40);
  const graph = `<h3>Who did what, ${range < 90 ? 'night by night' : 'week by week'}</h3><p class="hint key"><i></i>Above the line: jobs finished${dn ? '<i class="un"></i>Below: left undone' : ''}. Tap ${range < 90 ? 'a night' : 'a week'}.</p>
  <div id="graph" tabindex="0" role="group" aria-label="Graph. Use the left and right arrow keys to move between ${range < 90 ? 'nights' : 'weeks'}." style="--n:${C.length};--s:${si}"><span class="pickline"></span>${h.people.map((p) => `<div class="grow"><b>${e(p.name)}</b><div class="cols2" style="height:${U + dk + 1}px;--u:${U}px">${C.map((c) => { const x = c.per[p.id]; return `<span class="${c.off ? 'offn' : ''}">${x.finished ? `<i style="bottom:${dk + 1}px;height:${(x.finished / up1) * U}px;background:${color(v, p.id)}"></i>` : ''}${x.missed ? `<i class="un" style="top:${U + 1}px;height:${(x.missed / dn) * dk}px"></i>` : ''}</span>`; }).join('')}</div></div>`).join('')}<div class="ax"><span>${e(C[0].label)}</span><span>${range < 90 ? 'Tonight' : 'This week'}</span></div></div>
  <p id="read" aria-live="polite"><b>${e(sel.label)}</b>: ${sel.off ? (sel.to < since ? 'before you started.' : 'night off, doesn’t count.') : h.people.map((p) => { const x = sel.per[p.id]; return `${e(p.name)} ${x.finished} done${x.missed ? `, ${x.missed} left` : ''}`; }).join(' · ')}</p>`;
  const shown = R.nights.filter((n) => n.day >= since && n.day >= sel.from && n.day <= sel.to).reverse();
  const receipts = `<h3>The receipts</h3>${shown.map((n) => receipt(n, h)).join('') || '<p>Nothing logged for then. Pick another night on the graph.</p>'}`;
  html(el, head + trophies + `<div class="two"><section>${board}</section><section>${graph}</section></div><section>${receipts}</section>`);
}
function receipt(n, h) {
  const who = (id) => e(h.people.find((p) => p.id === id)?.name || 'Someone');
  const given = {}, rows = [];
  for (const [ts, , kind, w, spot, name, by, phone] of n.events) {
    const job = `<b>${e(name)}</b>`, at = phone && by && phone !== by ? ` <span class="hint">(on ${who(phone)}’s phone)</span>` : '';
    if (kind === 'give') given[spot] = ts;
    const mins = Math.round((ts - given[spot]) / 6e4);
    const text = { give: `${who(by)} gave ${job} to ${by === w ? 'themselves' : who(w)}`, done: `${who(w)} finished ${job}${given[spot] && mins >= 1 && mins < 600 ? `, ${count(mins, 'minute')} after getting it` : ''}`, back: `${who(by)} sent ${job} back to ${who(w)}`, pass: `${who(by)} passed ${job}`, fine: `${who(by)} said ${job} was fine`, undo: `${who(by)} wants another look at ${job}`, close: `${who(by)} turned out the lights`, reopen: `${who(by)} turned the lights back on`, off: `${who(by)} called a night off`, on: `${who(by)} put the night back on` }[kind];
    if (text) rows.push(`<li><time>${clock(ts)}</time><span>${text}${at}</span></li>`);
  }
  const over = n.day < today();
  return `<div class="rcpt"><div class="rephead"><h4>${e(nice(n.day, { weekday: 'long', month: 'long', day: 'numeric' }))}</h4><span>${n.off ? 'Night off' : n.closed ? 'House asleep' : over ? 'Lights left on' : 'Still going'}</span></div><p>${n.turn ? `Checker: ${who(n.turn)}` : 'No checker recorded'}</p>${rows.length ? `<ol>${rows.join('')}</ol>` : '<p>Nobody tapped anything.</p>'}${grown() ? `<button data-a="off" data-v="${n.day}" data-w="${n.off ? '' : 1}">${n.off ? 'Count this night' : 'Don’t count this night'}</button>` : ''}</div>`;
}
function pickAt(i) { const C = columns(scores(range)); picked = C[Math.max(0, Math.min(C.length - 1, i))].to; draw(); }
document.addEventListener('click', (ev) => { // anywhere in a column counts, so thin ones are still easy to hit
  const g = ev.target.closest('#graph'), c = g?.querySelector('.cols2'); if (!c) return;
  const r = c.getBoundingClientRect(), n = +g.style.getPropertyValue('--n'); if (ev.clientX >= r.left && ev.clientX <= r.right) pickAt(Math.floor(((ev.clientX - r.left) / r.width) * n));
});
document.addEventListener('keydown', (ev) => {
  const g = $('graph'), d = { ArrowLeft: -1, ArrowRight: 1 }[ev.key];
  if (d && g && document.activeElement === g) { ev.preventDefault(); pickAt(+g.style.getPropertyValue('--s') + d); }
});

/* ---------- reminders and login ---------- */
const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
function phone(v) {
  const who = v.person(linked), now = v.person(me());
  const push = !canPush
    ? (isApple && !installed ? '<p>On an iPhone, add this to your Home Screen first: tap Share, then “Add to Home Screen”. Open it from there and turn reminders on.</p>' : '<p>This browser can’t show notifications.</p>')
    : hasSub ? '<p>This phone hears about your checker nights and your jobs.</p><button data-a="unsub">Turn reminders off</button>'
      : Notification.permission === 'denied' ? '<p>Notifications are blocked for this app in the phone’s settings.</p>'
        : `<p>Hear about it when you’re the checker or have a job.</p><button class="main" data-a="sub" ${linked ? '' : 'disabled'}>Turn on reminders</button>`;
  const you = now ? `<div class="youis">${face(now.id)}<b>${e(now.name)}</b><button data-a="rename">Change name</button></div>` : '';
  return `<h2>You and this phone</h2>${you}${push}<div class="sect"><p class="hint">Signed in as ${e(email)}${who ? `, who is ${e(who.name)}` : ''}. Tap a name at the top to lend this screen to someone.</p>${who && !who.kid && me() === linked ? '<button data-a="notme">That’s not me</button>' : ''}</div>`;
}
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function currentSub() { const r = await navigator.serviceWorker.getRegistration(); return r?.pushManager.getSubscription(); }
async function refreshSub() { // keeps the saved copy right if the phone changed it
  if (!canPush) return;
  try { const s = await currentSub(); hasSub = !!s && Notification.permission === 'granted'; if (hasSub && linked) await ask({ op: 'sub', sub: s.toJSON(), person: linked }); draw(); } catch { /* not supported here */ }
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

/* ---------- people and spots form ---------- */
function edit() {
  const h = get('home/main');
  draft = h ? { people: h.people.map((p) => ({ ...p })), remind: h.remind, spots: allSpots().sort((a, b) => (a.order || 0) - (b.order || 0)) }
    : { first: true, remind: '19:30', people: [{ id: 'p1', name: '' }, { id: 'p2', name: '' }, { id: 'p3', name: '', kid: true }], spots: START.map(([id, name, done, adult, on], order) => ({ id, name, done, adult: !!adult, on: !!on, order })) };
  screen = 'edit'; logins = []; removed = []; draw(); form();
  if (h) ask({ op: 'logins', as: me() }).then((r) => { if (r?.logins && screen === 'edit') { ({ logins, removed } = r); form(); } });
}
function form() {
  const first = draft.first;
  $('form').innerHTML = `<h2>${first ? 'Set up your house' : 'People and spots'}</h2>${first ? '<p style="margin-top:8px">You only do this once, and you can change any of it later.</p>' : ''}
  <h3>Who’s in?</h3><p>The checker goes down this list, one person a night.</p>
  ${draft.people.map((p, i) => `<div class="per"><input id="pn${i}" data-f="people.${i}.name" value="${e(p.name)}" placeholder="Name" aria-label="Person ${i + 1} name" maxlength="20" autocomplete="off"><label class="c"><input type="checkbox" id="pk${i}" data-f="people.${i}.kid" ${p.kid ? 'checked' : ''}>Kid</label><button type="button" class="x" data-a="rmp" data-v="${i}" aria-label="Remove ${e(p.name) || 'person ' + (i + 1)}">Remove</button>${logins.filter((l) => l.person === p.id).map((l) => `<p class="lg"><span>${e(l.email)}</span>${l.email === email ? '<span>you</span>' : `<button type="button" data-a="cut" data-v="${e(l.email)}">Disconnect</button>`}</p>`).join('')}</div>`).join('')}
  ${first ? '' : '<p style="font-size:15px;margin-top:8px">Removing someone signs them out of this house and stops their reminders.</p>'}
  ${removed.map((r) => `<p class="lg"><span>${e(r.name)} was removed: ${e(r.email)}</span><button type="button" data-a="unblock" data-v="${e(r.email)}">Let back in</button></p>`).join('')}
  ${draft.people.length < 8 ? '<div class="end" style="margin-top:10px"><button type="button" data-a="addp">Add a person</button></div>' : ''}
  <h3>When to remind the checker</h3><p><label for="rem">Every night at this time. Clear it for no nightly reminder.</label></p>
  <input type="time" id="rem" style="margin-top:8px" value="${e(draft.remind)}">
  <h3>Spots to look at</h3><p>Ticked spots are looked at every night. If a night drags on, untick a few.</p>
  <div style="margin-top:10px">${draft.spots.map((s, i) => `<div class="sp"><div><input type="checkbox" id="so${i}" data-f="spots.${i}.on" ${s.on !== false ? 'checked' : ''} aria-label="Look at ${e(s.name) || 'this spot'} every night"><input id="sn${i}" data-f="spots.${i}.name" value="${e(s.name)}" placeholder="Spot name" aria-label="Spot name" maxlength="24" autocomplete="off"></div><details id="sd${i}" ${s.o ? 'open' : ''}><summary>What “done” means</summary><div><textarea id="st${i}" data-f="spots.${i}.done" rows="4" maxlength="600" aria-label="What done means, one per line">${e(s.done)}</textarea><p style="font-size:15px">One thing per line. Things you can see, not “clean it properly”.</p><label class="c"><input type="checkbox" id="sa${i}" data-f="spots.${i}.adult" ${s.adult ? 'checked' : ''}>Grown-ups only</label><button type="button" data-a="rms" data-v="${i}">Remove this spot</button></div></details></div>`).join('')}</div>
  ${draft.spots.length < 40 ? '<div class="end"><button type="button" data-a="adds">Add a spot</button></div>' : ''}
  <div class="end"><button class="main" id="save">${first ? 'Start tonight' : 'Save'}</button>${first ? '' : '<button type="button" data-a="cancel">Cancel</button>'}</div>`;
}
$('form').addEventListener('input', (ev) => {
  if (ev.target.id === 'rem') { draft.remind = ev.target.value; return; }
  const f = ev.target.dataset.f; if (!f) return;
  const [a, i, k] = f.split('.'); draft[a][i][k] = ev.target.type === 'checkbox' ? ev.target.checked : ev.target.value;
});
$('form').addEventListener('toggle', (ev) => { const m = /^sd(\d+)$/.exec(ev.target.id); if (m && draft?.spots[m[1]]) draft.spots[m[1]].o = ev.target.open; }, true);
$('form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const people = draft.people.map((p) => ({ id: p.id, name: p.name.trim(), kid: !!p.kid })).filter((p) => p.name);
  if (!people.length) { toast('Add at least one name first.'); $('pn0')?.focus(); return; }
  if (!people.some((p) => !p.kid)) { toast('Someone has to be the grown-up.'); return; }
  if (!up) { toast('No connection right now. Try again in a moment.'); return; }
  const spots = draft.spots.filter((s) => s.name.trim()).map((s, i) => ({ id: s.id, name: s.name.trim(), done: s.done.trim() || 'Looks tidy', adult: !!s.adult, on: s.on !== false, order: i }));
  const h = get('home/main'), old = allSpots();
  const b = $('save'), was = b.textContent; b.disabled = true; b.textContent = 'Saving';
  const ok = await put(
    ['home/main', { people, anchor: h?.anchor || today(), tz: h?.tz || myTz, remind: draft.remind.slice(0, 5) }],
    ...old.filter((s) => !spots.some((x) => x.id === s.id)).map((s) => ['spots/' + s.id, null]),
    ...spots.map(({ id, ...s }) => ['spots/' + id, s]));
  if (!ok) { b.disabled = false; b.textContent = was; return; }
  draft = null; screen = 'home'; draw(); scrollTo(0, 0);
});

/* ---------- taps ---------- */
const newId = (p) => p + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
const flip = (L, i) => (L.includes(i) ? L.filter((x) => x !== i) : [...L, i]);
const item = (id) => get(`nights/${today()}/items/${id}`);
const act = {
  reload() { location.reload(); },
  me(v) { if (!linked) return act.iam(v); borrowed = v === linked ? null : v; tab.set('lo-as', borrowed); draw(); },
  async iam(v) { const r = await ask({ op: 'iam', person: v }); if (r?.asked) { asked = r.asked; draw(); } else if (r) { linked = v; asked = null; borrowed = null; tab.set('lo-as', null); draw(); refreshSub(); } else sorry(); },
  rename() {
    const p = now().person(me());
    $('dlg').innerHTML = `<form id="nf"><h2 id="dlgt"><label for="nn">What should we call you?</label></h2><input id="nn" value="${e(p.name)}" maxlength="20" autocomplete="off"><p id="ne" class="back" role="alert" hidden></p><div class="row"><button class="main">Save</button><button type="button" data-a="shut">Cancel</button></div></form>`;
    $('dlg').showModal(); $('nn').select();
    $('nf').addEventListener('submit', async (ev) => { ev.preventDefault(); if (await ask({ op: 'name', person: p.id, name: $('nn').value })) { $('dlg').close(); return; } $('ne').hidden = false; $('ne').textContent = why || 'That didn’t save. Try it again.'; why = ''; });
  },
  async answer(v, w) { if (!await ask({ op: 'answer', email: v, yes: !!w, as: me() })) sorry(); },
  async unblock(v) { if (!await ask({ op: 'unblock', email: v, as: me() })) { sorry(); return; } removed = removed.filter((r) => r.email !== v); form(); toast('They can sign in and pick who they are again.'); },
  async cut(v) { if (!await ask({ op: 'disconnect', email: v, as: me() })) { sorry(); return; } logins = logins.filter((l) => l.email !== v); form(); },
  notme() { linked = null; borrowed = null; tab.set('lo-as', null); draw(); scrollTo(0, 0); },
  fine(v) { setItem(v, { s: 'pass' }); },
  give(v, w) { $('dlg').close(); setItem(v, { s: 'todo', who: w, k: [] }); },
  step(v, w) { const t = item(v); setItem(v, { ...t, k: flip(t.k || [], +w) }); },
  done(v) { timer = 0; ls.set('lo-timer', ''); setItem(v, { ...item(v), s: 'done' }); },
  redo(v, w) { redo[v] = flip(redo[v] || [], +w); draw(); },
  back(v) { const s = allSpots().find((x) => x.id === v), r = redo[v] || []; delete redo[v]; setItem(v, { ...item(v), s: 'back', k: steps(s).map((x, i) => i).filter((i) => !r.includes(i)) }); },
  pass(v) { delete redo[v]; setItem(v, { ...item(v), s: 'pass' }); },
  close() { setNight({ closedAt: Date.now(), by: me() }); },
  reopen() { setNight({ closedAt: 0, by: null }); },
  timer() { timer = timer ? 0 : Date.now() + 6e5; ls.set('lo-timer', timer || ''); tick(); },
  ck(v) { setNight({ checker: v, away: (now().night().away || []).filter((x) => x !== v) }); },
  aw(v) { const n = now().night(), a = flip(n.away || [], v); if (a.length >= now().people.length) { toast('Somebody has to be home.'); return; } setNight({ away: a, checker: n.checker === v ? null : n.checker }); },
  score() { screen = 'report'; picked = null; draw(); refreshLog(); scrollTo(0, 0); },
  home() { screen = 'home'; draw(); scrollTo(0, 0); },
  range(v) { range = +v; picked = null; draw(); },
  async off(v, w) { if (!await ask({ op: 'off', day: v, off: !!w, as: me() })) sorry(); },
  edit() { if (!grown()) return; edit(); scrollTo(0, 0); },
  cancel() { draft = null; screen = 'home'; draw(); scrollTo(0, 0); },
  addp() { draft.people.push({ id: newId('p'), name: '' }); form(); $('pn' + (draft.people.length - 1)).focus(); },
  rmp(v) { draft.people.splice(+v, 1); form(); },
  adds() { draft.spots.push({ id: newId('s'), name: '', done: '', on: true, o: true }); form(); $('sn' + (draft.spots.length - 1)).focus(); },
  rms(v) { draft.spots.splice(+v, 1); form(); },
  over(v) { $('dlg').close(); setItem(v, null); },
  shut() { $('dlg').close(); },
  async sub() {
    try {
      if (await Notification.requestPermission() !== 'granted') { draw(); return; }
      const r = await navigator.serviceWorker.ready;
      const s = await r.pushManager.getSubscription() || await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(pushKey) });
      if (!await ask({ op: 'sub', sub: s.toJSON(), person: linked, hello: true })) throw new Error('not saved');
      hasSub = true; draw();
    } catch { toast('Couldn’t turn reminders on. Try it again.'); }
  },
  async unsub() { const s = await currentSub(); if (s) { await ask({ op: 'unsub', endpoint: s.endpoint }); await s.unsubscribe(); } hasSub = false; draw(); },
  spot(id) {
    const v = now(), s = v.active.find((x) => x.id === id), t = v.item(id), boss = me() === v.checker().id, w = t && v.person(t.who);
    if (!s) return;
    $('dlg').innerHTML = `<h2 id="dlgt">${e(s.name)}</h2><p>${!t ? 'Nobody has looked yet.' : t.s === 'pass' ? 'Finished for tonight.' : t.s === 'done' ? `${e(w?.name || 'Someone')} says it’s done. Waiting for the final check.` : `${e(w?.name || 'Nobody')} is on it.`}</p>${ul(s)}${v.closed ? '' : boss ? `${t ? `<button class="wide" data-a="over" data-v="${e(id)}">Look at it again</button>` : ''}<p class="sep">Give it to</p>${giveTo(v, s, isOpen(t) ? t.who : 0)}` : `<p>Only ${e(v.checker().name)} can move jobs tonight.</p>`}<div class="row"><button class="main" data-a="shut">Close</button></div>`;
    $('dlg').showModal();
  },
};
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-a]');
  if (b && !b.disabled) act[b.dataset.a](b.dataset.v, b.dataset.w);
  else if (ev.target === $('dlg')) $('dlg').close();
});
setInterval(tick, 1000);
let shown = ''; setInterval(() => { const d = today(); if (d !== shown) { shown = d; redo = {}; draw(); } }, 30000);
connect();
