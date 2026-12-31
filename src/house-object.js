// One Durable Object holds the whole household: it stores the documents, tells every open
// phone about each change, and sends the notifications.
import { DurableObject } from 'cloudflare:workers';
import { view, clean, cleanName, houseDay, nextAt, shift, isOpen } from '../public/house.js';
import { cleanSub, newVapidKeys, send } from './push.js';

const KEEP_NIGHTS = 60, KEEP_LOG = 400, REPORT_NIGHTS = 92;

/** A refusal with something useful to tell the person. */
class Refused extends Error { constructor(say) { super(say); this.say = say; } }
const GROWNUPS = 'Only grown-ups can change that.';
const PHOTO = /^https:\/\/lh\d+\.googleusercontent\.com\//, WEEK = 7 * 864e5;

/** What a saved change means for the log: [kind, who], or null when it means nothing. */
function meaning(was, now) {
  if (!now) return was ? ['undo', was.who] : null;
  if (now.s === 'pass') return was?.s === 'pass' ? null : now.who ? ['pass', now.who] : ['fine', null];
  if (now.s === 'done') return was?.s === 'done' && was.who === now.who ? null : ['done', now.who];
  if (now.s === 'back') return was?.s === 'back' ? null : ['back', now.who];
  return isOpen(was) && was.who === now.who ? null : ['give', now.who]; // ticking a step is not news
}

export class House extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS logins (email TEXT PRIMARY KEY, person TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, body TEXT NOT NULL, person TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (n INTEGER PRIMARY KEY, ts INTEGER NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, who TEXT, spot TEXT, name TEXT, by_ TEXT, phone TEXT);
      CREATE INDEX IF NOT EXISTS events_day ON events (day);
      CREATE TABLE IF NOT EXISTS faces (email TEXT PRIMARY KEY, url TEXT NOT NULL, ts INTEGER NOT NULL, type TEXT NOT NULL, body BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /* ---------- storage ---------- */
  meta(k, v) {
    if (v !== undefined) this.sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', k, v);
    else return this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0]?.v;
  }
  get(path) { const r = this.sql.exec('SELECT body FROM docs WHERE path = ?', path).toArray()[0]; return r && JSON.parse(r.body); }
  spots() { return this.sql.exec("SELECT path, body FROM docs WHERE path LIKE 'spots/%'").toArray().map((r) => ({ ...JSON.parse(r.body), id: r.path.slice(6) })); }
  now() { const h = this.get('home/main'); return h ? view((p) => this.get(p), this.spots(), houseDay(Date.now(), h.tz)) : null; }
  async vapid() {
    let v = this.meta('vapid');
    if (!v) { v = JSON.stringify(await newVapidKeys()); const other = this.meta('vapid'); if (other) v = other; else this.meta('vapid', v); }
    return JSON.parse(v);
  }

  /* ---------- the log behind the scoreboard ---------- */
  log(day, kind, { who = null, spot = null, name = null, by = null, phone = null } = {}) {
    this.sql.exec('INSERT INTO events (ts, day, kind, who, spot, name, by_, phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', Date.now(), day, kind, who, spot, name, by, phone);
  }
  logChange(path, was, now, by, phone) {
    const [top, day, , spot] = path.split('/');
    if (top !== 'nights') return;
    if (spot) {
      const m = meaning(was, now);
      if (m) this.log(day, m[0], { who: m[1], spot, name: this.get('spots/' + spot)?.name || spot, by, phone });
      return;
    }
    if (!!was?.closedAt !== !!now?.closedAt) this.log(day, now?.closedAt ? 'close' : 'reopen', { by, phone });
    if (!!was?.off !== !!now?.off) this.log(day, now?.off ? 'off' : 'on', { by, phone });
  }
  /** Notes whose turn tonight is, and again if it changes hands. */
  logTurn() {
    const h = this.get('home/main'); if (!h) return;
    const day = houseDay(Date.now(), h.tz), boss = this.now().checker().id;
    const last = this.sql.exec("SELECT who FROM events WHERE day = ? AND kind = 'turn' ORDER BY n DESC LIMIT 1", day).toArray()[0]?.who;
    if (boss !== last) this.log(day, 'turn', { who: boss });
  }
  events() {
    const h = this.get('home/main'); if (!h) return [];
    return this.sql.exec('SELECT ts, day, kind, who, spot, name, by_, phone FROM events WHERE day > ? ORDER BY n', shift(houseDay(Date.now(), h.tz), -REPORT_NIGHTS)).toArray().map((r) => Object.values(r));
  }

  /* ---------- phones ---------- */
  async fetch(request) {
    const email = request.headers.get('x-email'), exp = +request.headers.get('x-exp');
    this.meta('origin', new URL(request.url).origin);
    const vapid = await this.vapid();
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ email, exp });
    server.send(JSON.stringify({ t: 'all', docs: this.recent(), me: this.personFor(email), email, faces: this.faces(), push: vapid.publicKey }));
    return new Response(null, { status: 101, webSocket: client });
  }
  personFor(email) { return this.sql.exec('SELECT person FROM logins WHERE email = ?', email).toArray()[0]?.person ?? null; }
  /** Grown-up powers go by the login, and pause while the screen is lent to a kid. */
  grown(person, as) {
    const people = this.get('home/main')?.people || [], find = (id) => people.find((p) => p.id === id);
    return !!find(person) && !find(person).kid && !find(as)?.kid;
  }

  /* ---------- pictures ---------- */
  // Copies are kept here, so phones never load anything from Google.
  async picture(email, url) {
    if (typeof url !== 'string' || url.length > 1500 || !PHOTO.test(url)) return;
    const old = this.sql.exec('SELECT url, ts FROM faces WHERE email = ?', email).toArray()[0];
    if (old?.url === url && old.ts > Date.now() - WEEK) return;
    try {
      const res = await fetch(url.replace(/=s\d+(-c)?$/, '=s192-c'), { redirect: 'manual' }), type = (res.headers.get('content-type') || '').split(';')[0];
      if (!res.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type) || +res.headers.get('content-length') > 5e5) { await res.body?.cancel(); return; }
      const body = await res.arrayBuffer();
      if (!body.byteLength || body.byteLength > 5e5) return;
      this.sql.exec('INSERT OR REPLACE INTO faces VALUES (?, ?, ?, ?, ?)', email, url, Date.now(), type, body);
      this.tellAll({ t: 'faces', faces: this.faces() });
    } catch (err) { console.warn('picture failed', err.message); }
  }
  /** {person: version} for everyone with a picture. */
  faces() { return Object.fromEntries(this.sql.exec('SELECT person, ts FROM faces JOIN logins USING (email) ORDER BY ts').toArray().map((r) => [r.person, r.ts])); }
  face(person) { return this.sql.exec('SELECT type, body FROM faces JOIN logins USING (email) WHERE person = ? ORDER BY ts DESC LIMIT 1', person).toArray()[0] || null; }

  recent() {
    const h = this.get('home/main'), from = h ? shift(houseDay(Date.now(), h.tz), -4) : '';
    const rows = this.sql.exec("SELECT path, body FROM docs WHERE path NOT LIKE 'nights/%' OR path >= ?", 'nights/' + from).toArray();
    return Object.fromEntries(rows.map((r) => [r.path, JSON.parse(r.body)]));
  }
  expired(ws) {
    const { exp } = ws.deserializeAttachment() || {};
    if (exp > Date.now() / 1000) return false;
    try { ws.close(4401, 'Login expired'); } catch { /* already closed */ }
    return true;
  }
  tellAll(msg) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) { if (this.expired(ws)) continue; try { ws.send(s); } catch { /* closing */ } }
  }

  async webSocketMessage(ws, raw) {
    if (this.expired(ws)) return;
    let m = {};
    try {
      if (typeof raw !== 'string' || raw.length > 100_000) throw new Error('too big');
      m = JSON.parse(raw);
      const data = await this.handle(ws, m);
      ws.send(JSON.stringify({ t: 'ok', id: m.id, data }));
    } catch (err) {
      console.warn('refused', m?.op, err.message);
      try { ws.send(JSON.stringify({ t: 'no', id: m?.id, say: err.say })); } catch { /* closed */ }
    }
  }
  webSocketClose(ws, code) { try { ws.close(code >= 1000 && code < 5000 && ![1005, 1006, 1015].includes(code) ? code : 1000); } catch { /* already closed */ } }
  webSocketError() {}

  name(name, people, id) {
    try { return cleanName(name, people, id); }
    catch (err) { throw new Refused(err.message === 'name taken' ? 'Somebody already has that name.' : 'Names need 1 to 20 letters.'); }
  }
  async handle(ws, m) {
    const { email } = ws.deserializeAttachment(), phone = this.personFor(email);
    if (m.op === 'put') {
      if (!Array.isArray(m.docs) || !m.docs.length || m.docs.length > 60) throw new Error('bad batch');
      const docs = m.docs.map(([p, v]) => [p, clean(p, v)]);
      const before = this.now();
      const was = new Map(docs.map(([p]) => [p, this.get(p)]));
      const by = before?.person(m.as) ? m.as : phone;
      if (before && !this.grown(phone, m.as)) for (const [p, v] of docs) { // the very first setup has no grown-ups yet
        const [top, , items] = p.split('/'), old = was.get(p);
        if (top === 'nights' && items) continue; // doing and handing out jobs is for everyone
        const rest = (n) => JSON.stringify([n?.checker || null, n?.away || [], !!n?.off]);
        if (top !== 'nights' || !v || rest(v) !== rest(old)) throw new Refused(GROWNUPS); // turning out the lights is fine
      }
      const home = docs.find(([p]) => p === 'home/main')?.[1];
      if (home) {
        for (const p of home.people) p.name = this.name(p.name, home.people, p.id);
        if (!home.people.some((p) => !p.kid)) throw new Refused('Someone has to be the grown-up.');
        if (before && home.people.find((p) => p.id === phone)?.kid !== false) throw new Refused('You can’t remove yourself or make yourself a kid.');
      }
      this.ctx.storage.transactionSync(() => {
        for (const [p, v] of docs) {
          if (v === null) this.sql.exec('DELETE FROM docs WHERE path = ?', p);
          else this.sql.exec('INSERT OR REPLACE INTO docs VALUES (?, ?)', p, JSON.stringify(v));
        }
        if (this.sql.exec("SELECT COUNT(*) AS n FROM docs WHERE path LIKE 'spots/%'").one().n > 40) throw new Error('too many spots');
        for (const [p, v] of docs) this.logChange(p, was.get(p), v, by, phone);
        this.logTurn();
      });
      this.tellAll({ t: 'docs', docs });
      if (docs.some(([p]) => p === 'home/main')) await this.schedule();
      this.ctx.waitUntil(this.notify(before, docs, was, m.as));
    } else if (m.op === 'report') {
      return this.events();
    } else if (m.op === 'off') { // works for past nights too, which phones may no longer hold
      if (!this.grown(phone, m.as)) throw new Refused(GROWNUPS);
      const h = this.get('home/main'), path = 'nights/' + m.day;
      const was = this.get(path), v = clean(path, { ...was, day: m.day, off: !!m.off }), today = houseDay(Date.now(), h.tz);
      if (m.day > today || m.day <= shift(today, -REPORT_NIGHTS)) throw new Error('bad night');
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('INSERT OR REPLACE INTO docs VALUES (?, ?)', path, JSON.stringify(v));
        this.logChange(path, was, v, h.people.some((p) => p.id === m.as) ? m.as : phone, phone);
      });
      this.tellAll({ t: 'docs', docs: [[path, v]] });
    } else if (m.op === 'iam') {
      if (!this.get('home/main')?.people.some((p) => p.id === m.person)) throw new Error('nobody by that id');
      // Otherwise a kid could become a grown-up by picking one.
      if (phone && phone !== m.person && this.get('home/main').people.some((p) => p.id === phone && p.kid)) throw new Refused('Ask a grown-up to change who you are.');
      if (this.sql.exec('SELECT email FROM logins WHERE person = ? AND email <> ?', m.person, email).toArray().length) throw new Refused('Someone else is already signed in as them. A grown-up can disconnect them under “Edit people and spots”.');
      this.sql.exec('INSERT OR REPLACE INTO logins VALUES (?, ?)', email, m.person);
      this.tellAll({ t: 'faces', faces: this.faces() });
    } else if (m.op === 'name') { // your own name, whoever you are
      const h = this.get('home/main');
      if (m.person !== phone && !this.grown(phone)) throw new Refused('You can only change your own name.');
      if (!h.people.some((p) => p.id === m.person)) throw new Error('nobody by that id');
      const name = this.name(m.name, h.people, m.person), v = { ...h, people: h.people.map((p) => (p.id === m.person ? { ...p, name } : p)) };
      this.sql.exec('INSERT OR REPLACE INTO docs VALUES (?, ?)', 'home/main', JSON.stringify(v));
      this.tellAll({ t: 'docs', docs: [['home/main', v]] });
    } else if (m.op === 'logins') {
      if (!this.grown(phone, m.as)) throw new Refused(GROWNUPS);
      return this.sql.exec('SELECT email, person FROM logins ORDER BY email').toArray();
    } else if (m.op === 'disconnect') {
      if (!this.grown(phone, m.as)) throw new Refused(GROWNUPS);
      if (m.email === email) throw new Refused('That’s you. Use “That’s not me” instead.');
      this.sql.exec('DELETE FROM logins WHERE email = ?', String(m.email));
      for (const other of this.ctx.getWebSockets()) if (other.deserializeAttachment()?.email === m.email) other.close(4000, 'Pick again');
      this.tellAll({ t: 'faces', faces: this.faces() });
    } else if (m.op === 'sub') {
      const sub = cleanSub(m.sub);
      if (!this.get('home/main')?.people.some((p) => p.id === m.person)) throw new Error('nobody by that id');
      if (this.sql.exec('SELECT COUNT(*) AS n FROM subs').one().n >= 30) throw new Error('too many phones');
      this.sql.exec('INSERT OR REPLACE INTO subs VALUES (?, ?, ?)', sub.endpoint, JSON.stringify(sub), m.person);
      if (m.hello) this.ctx.waitUntil(this.pushSubs([{ body: JSON.stringify(sub), endpoint: sub.endpoint }], { title: 'Reminders are on', body: 'You’ll hear about your nights and your jobs here.' }));
    } else if (m.op === 'unsub') {
      this.sql.exec('DELETE FROM subs WHERE endpoint = ?', String(m.endpoint));
    } else throw new Error('unknown message');
  }

  /* ---------- notifications ---------- */
  async pushSubs(rows, message) {
    const vapid = { ...(await this.vapid()), subject: this.meta('origin') };
    await Promise.all(rows.map(async (r) => {
      try { if (!(await send(JSON.parse(r.body), message, vapid))) this.sql.exec('DELETE FROM subs WHERE endpoint = ?', r.endpoint); }
      catch (err) { console.warn('push failed', err.message); }
    }));
  }
  /** Sends to one person's phones. Returns how many they have. */
  async push(person, message) {
    const rows = this.sql.exec('SELECT endpoint, body FROM subs WHERE person = ?', person).toArray();
    await this.pushSubs(rows, message);
    return rows.length;
  }

  // People hear about jobs once the look-round is finished, in one message, not one per tap.
  async notify(before, docs, was, as) {
    const after = this.now();
    if (!before || !after || before.closed || after.closed || after.off) return;
    const prefix = `nights/${houseDay(Date.now(), after.home.tz)}/items/`;
    const changed = docs.filter(([p]) => p.startsWith(prefix)).map(([p, v]) => ({ spot: after.active.find((s) => p === prefix + s.id), now: v, was: was.get(p) })).filter((c) => c.spot);
    if (!changed.length || after.toLook.length) return;
    const jobs = new Map(), add = (who, spot) => { if (who !== as) jobs.set(who, [...(jobs.get(who) || []), spot.name]); };
    if (before.toLook.length) for (const s of after.open) add(after.item(s.id).who, s);
    else for (const c of changed) if (isOpen(c.now) && c.now.s === 'todo' && (!isOpen(c.was) || c.was.who !== c.now.who)) add(c.now.who, c.spot);
    const out = [...jobs].map(([who, names]) => this.push(who, { title: names.length === 1 ? 'One job for you' : `${names.length} jobs for you`, body: names.join(', ') }));
    for (const c of changed) if (c.now?.s === 'back' && c.was?.s !== 'back' && c.now.who !== as) out.push(this.push(c.now.who, { title: `${c.spot.name}: nearly there`, body: 'Just the unticked bit left.' }));
    const boss = after.checker();
    if (!after.open.length && before.open.length && after.ready.length && boss.id !== as) out.push(this.push(boss.id, { title: 'Ready for your final check', body: after.ready.map((s) => s.name).join(', ') }));
    await Promise.all(out);
  }

  /* ---------- nightly reminder ---------- */
  async schedule() {
    const h = this.get('home/main');
    if (h) await this.ctx.storage.setAlarm(nextAt(Date.now(), h.remind || '04:30', h.tz)); // still runs with reminders off, to tidy up
  }
  async alarm() {
    const h = this.get('home/main');
    if (!h) return;
    await this.schedule();
    const day = houseDay(Date.now(), h.tz), v = this.now();
    const old = shift(day, -KEEP_NIGHTS);
    this.sql.exec("DELETE FROM docs WHERE path LIKE 'nights/%' AND path < ?", 'nights/' + old);
    this.sql.exec('DELETE FROM events WHERE day < ?', shift(day, -KEEP_LOG));
    this.logTurn();
    if (!h.remind || v.closed || v.off || !v.active.length || this.meta('reminded') === day) return;
    this.meta('reminded', day); // an alarm can run twice
    const boss = v.checker();
    const n = await this.push(boss.id, { title: 'You’re the checker tonight', body: 'Have a look round and hand out the jobs.' });
    // A checker with no phone signed up, such as a kid, still needs someone to know.
    if (!n) await this.pushSubs(this.sql.exec('SELECT endpoint, body FROM subs').toArray(), { title: `${boss.name} is the checker tonight`, body: 'Time for the look round.' });
  }
}
