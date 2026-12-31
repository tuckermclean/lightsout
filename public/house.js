// The rules of the house. Used by both the page and the Worker, so they always agree on
// what day it is, whose turn it is and what is left to do.
//
// Everything is a small document at a path:
//   home/main               {people:[{id,name,kid}], anchor, tz, remind}
//   spots/<id>              {name, done, adult, on, order}
//   nights/<day>            {day, checker, away, closedAt, by, off}
//   nights/<day>/items/<id> {s:'todo'|'done'|'back'|'pass', who, k:[ticked steps]}
// `get(path)` returns a document or undefined. `spots()` returns [{id, ...}].

const two = (n) => String(n).padStart(2, '0');
const parts = (day) => day.split('-').map(Number);
export const dayNumber = (day) => { const [y, m, d] = parts(day); return Date.UTC(y, m - 1, d) / 864e5; };
export const shift = (day, n) => new Date((dayNumber(day) + n) * 864e5).toISOString().slice(0, 10);
export const asDate = (day) => { const [y, m, d] = parts(day); return new Date(y, m - 1, d); };

/** Wall-clock fields for a moment in the house's time zone. */
export function wall(ms, tz) {
  const f = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(ms)) f[p.type] = +p.value;
  return f;
}
/** The house day. A night runs until 4 am. */
export function houseDay(ms, tz) {
  const w = wall(ms, tz), day = `${w.year}-${two(w.month)}-${two(w.day)}`;
  return w.hour < 4 ? shift(day, -1) : day;
}
/** The next moment after `ms` when the house clock shows `hhmm`. */
export function nextAt(ms, hhmm, tz) {
  const [h, m] = hhmm.split(':').map(Number), w = wall(ms, tz);
  for (let i = 0; i < 3; i++) {
    const want = Date.UTC(w.year, w.month - 1, w.day + i, h, m);
    let t = want;
    for (let k = 0; k < 2; k++) { const x = wall(t, tz); t += want - Date.UTC(x.year, x.month - 1, x.day, x.hour, x.minute); }
    if (t > ms) return t;
  }
  return ms + 864e5;
}

export const steps = (spot) => String(spot.done || '').split('\n').map((x) => x.trim()).filter(Boolean);
export const isOpen = (t) => !!t && (t.s === 'todo' || t.s === 'back');

/** Everything worked out from the documents for one night. */
export function view(get, spots, day) {
  const home = get('home/main');
  const people = home?.people || [];
  const person = (id) => people.find((p) => p.id === id);
  const night = (d = day) => get('nights/' + d) || {};
  const isAway = (id, d = day) => (night(d).away || []).includes(id);
  const item = (id) => get(`nights/${day}/items/${id}`);
  const active = spots.filter((s) => s.on !== false).sort((a, b) => (a.order || 0) - (b.order || 0));
  function checker(d = day) {
    if (!people.length) return null;
    const n = night(d), chosen = n.checker && person(n.checker);
    if (chosen) return chosen;
    const len = people.length, i = (((dayNumber(d) - dayNumber(home.anchor)) % len) + len) % len;
    for (let k = 0; k < len; k++) { const p = people[(i + k) % len]; if (!isAway(p.id, d)) return p; }
    return people[i];
  }
  // A job whose person was removed or is away tonight has to be handed out again.
  const isLost = (t) => isOpen(t) && (!person(t.who) || isAway(t.who));
  const load = (id) => active.filter((s) => item(s.id)?.who === id).length;
  /** Who can take a spot, fairest first. */
  function fair(spot) {
    const c = people.findIndex((p) => p.id === checker()?.id);
    return [...people.slice(c + 1), ...people.slice(0, c + 1)]
      .filter((p) => !isAway(p.id) && !(spot.adult && p.kid))
      .sort((a, b) => load(a.id) - load(b.id));
  }
  return {
    home, people, person, night, isAway, item, active, checker, load, fair,
    closed: !!night().closedAt,
    off: !!night().off,
    toLook: active.filter((s) => !item(s.id) || isLost(item(s.id))),
    open: active.filter((s) => isOpen(item(s.id)) && !isLost(item(s.id))),
    ready: active.filter((s) => item(s.id)?.s === 'done'),
    left: active.filter((s) => item(s.id)?.s !== 'pass').length,
  };
}

/** Tidies a name, or throws when it's empty, too long or already someone else's. */
export function cleanName(name, people, personId) {
  const n = text(name, 60).replace(/\s+/g, ' ').trim();
  if (!n || n.length > 20) throw new Error('bad name');
  if (people.some((p) => p.id !== personId && p.name.toLowerCase() === n.toLowerCase())) throw new Error('name taken');
  return n;
}

/* ---------- checking what a phone sends before it is stored ---------- */
const ID = /^[a-z0-9-]{1,40}$/i, DAY = /^\d{4}-\d{2}-\d{2}$/;
const text = (v, max) => { if (typeof v !== 'string' || v.length > max) throw new Error('bad text'); return v; };
const id = (v) => { if (typeof v !== 'string' || !ID.test(v)) throw new Error('bad id'); return v; };
const day = (v) => { if (typeof v !== 'string' || !DAY.test(v) || Number.isNaN(dayNumber(v)) || shift(v, 0) !== v) throw new Error('bad day'); return v; };
const list = (v, max) => { if (!Array.isArray(v) || v.length > max) throw new Error('bad list'); return v; };

/** Returns a clean copy of `v` for `path`, or throws. `null` means delete. */
export function clean(path, v) {
  const s = String(path).split('/');
  const kind = path === 'home/main' ? 'home' : s[0] === 'spots' && s.length === 2 ? 'spot' : s[0] === 'nights' && s.length === 2 ? 'night' : s[0] === 'nights' && s[2] === 'items' && s.length === 4 ? 'item' : null;
  if (!kind) throw new Error('bad path');
  if (kind === 'spot') id(s[1]);
  if (kind === 'night' || kind === 'item') day(s[1]);
  if (kind === 'item') id(s[3]);
  if (v === null) { if (kind === 'home') throw new Error('cannot delete home'); return null; }
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('bad document');
  if (kind === 'home') {
    const people = list(v.people, 8).map((p) => ({ id: id(p.id), name: text(p.name, 20), kid: !!p.kid }));
    if (!people.length || new Set(people.map((p) => p.id)).size !== people.length) throw new Error('bad people');
    const tz = text(v.tz, 60); wall(0, tz); // throws on an unknown time zone
    const remind = text(v.remind ?? '', 5);
    if (remind && !/^([01]\d|2[0-3]):[0-5]\d$/.test(remind)) throw new Error('bad time');
    return { people, anchor: day(v.anchor), tz, remind };
  }
  if (kind === 'spot') return { name: text(v.name, 24), done: text(v.done, 600), adult: !!v.adult, on: v.on !== false, order: Number.isFinite(v.order) ? v.order : 0 };
  if (kind === 'night') {
    const n = { day: s[1], away: list(v.away || [], 8).map(id) };
    if (v.checker) n.checker = id(v.checker);
    if (v.off) n.off = true;
    if (v.closedAt) { n.closedAt = Number(v.closedAt) || 0; if (v.by) n.by = id(v.by); }
    return n;
  }
  if (!['todo', 'done', 'back', 'pass'].includes(v.s)) throw new Error('bad state');
  const t = { s: v.s };
  if (v.who) { t.who = id(v.who); t.k = [...new Set(list(v.k || [], 40).filter((n) => Number.isInteger(n) && n >= 0 && n < 40))]; }
  else if (v.s !== 'pass') throw new Error('nobody has this job');
  return t;
}
