// Runs the real Worker and Durable Object in Cloudflare's local runtime. Cloudflare Access
// and the push service are played by this file.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare, Response as MfResponse } from 'miniflare';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { houseDay } from '../public/house.js';

const TEAM = 'https://test.cloudflareaccess.com', AUD = 'test-aud', SITE = 'https://lightsout.example';
const TZ = 'America/Los_Angeles', day = houseDay(Date.now(), TZ);
let script, good, bad, mf; const pushed = [], photos = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const start = (bindings) => new Miniflare(convertV4MiniflareOptions({
  name: 'lightsout',
  modules: [{ type: 'ESModule', path: 'index.js', contents: script }],
  compatibilityDate: '2026-12-01',
  bindings,
  durableObjects: { HOUSE: { className: 'House', useSQLite: true } },
  serviceBindings: { ASSETS: () => new MfResponse('the app', { headers: { 'content-type': 'text/html' } }) },
  async outboundService(req) {
    const url = new URL(req.url);
    if (url.href === TEAM + '/cdn-cgi/access/certs') return MfResponse.json({ keys: [{ ...(await exportJWK(good.publicKey)), kid: 'k', alg: 'RS256' }] });
    if (url.hostname === 'fcm.googleapis.com') { pushed.push({ url, headers: req.headers, body: Buffer.from(await req.arrayBuffer()) }); return new MfResponse(null, { status: url.pathname.includes('gone') ? 410 : 201 }); }
    if (url.href === TEAM + '/cdn-cgi/access/get-identity') return MfResponse.json(req.headers.get('cookie').includes('CF_Authorization=ey') ? { oidc_fields: { picture: 'https://lh3.googleusercontent.com/a/fallback=s96-c' } } : {});
    if (url.hostname === 'lh3.googleusercontent.com') { photos.push(url.href); return new MfResponse(url.pathname.includes('html') ? '<script>' : 'JPEG' + url.pathname, { headers: { 'content-type': url.pathname.includes('html') ? 'text/html' : 'image/jpeg' } }); }
    return new MfResponse('unexpected ' + url, { status: 500 });
  },
}));
const token = (email, { key = good.privateKey, aud = AUD, iss = TEAM, exp = '1h', custom } = {}) => new SignJWT({ email, ...(custom ? { custom } : {}) }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(iss).setAudience(aud).setExpirationTime(exp).sign(key);
const call = async (path, jwt, headers = {}) => mf.dispatchFetch(SITE + path, { headers: { ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}), ...headers } });

async function phone(email, opts) {
  const res = await call('/api/ws', await token(email, opts), { upgrade: 'websocket', origin: SITE });
  assert.equal(res.status, 101);
  const ws = res.webSocket, seen = []; let n = 0;
  ws.addEventListener('message', (ev) => seen.push(JSON.parse(ev.data))); ws.accept();
  const until = async (f) => { for (let i = 0; i < 100; i++) { const m = seen.find(f); if (m) return m; await wait(20); } throw new Error('nothing came: ' + JSON.stringify(seen)); };
  const ask = async (m) => { const id = ++n; ws.send(JSON.stringify({ ...m, id })); const r = await until((x) => x.id === id); return r.t === 'ok' && (r.data ?? true); };
  return { ws, seen, until, ask, put: (as, ...docs) => ask({ op: 'put', as, docs }), all: await until((m) => m.t === 'all') };
}
function fakePhoneKeys(name) {
  const ec = createECDH('prime256v1'); ec.generateKeys(); const auth = randomBytes(16);
  return { ec, auth, sub: { endpoint: 'https://fcm.googleapis.com/fcm/send/' + name, keys: { p256dh: ec.getPublicKey('base64url'), auth: auth.toString('base64url') } } };
}
function read({ body }, { ec, auth }) { // RFC 8291, what a phone does on arrival
  const salt = body.subarray(0, 16), len = body[20], server = body.subarray(21, 21 + len), data = body.subarray(21 + len);
  const ikm = hkdfSync('sha256', ec.computeSecret(server), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ec.getPublicKey(), server]), 32);
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16)), iv = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const d = createDecipheriv('aes-128-gcm', key, iv); d.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
}
const inbox = async (keys, count) => { for (let i = 0; i < 50 && pushed.length < count; i++) await wait(20); await wait(60); return pushed.splice(0).map((p) => ({ to: p.url.pathname.split('/').pop(), ...read(p, keys[p.url.pathname.split('/').pop()]) })); };

before(async () => {
  const out = mkdtempSync(join(tmpdir(), 'lightsout-'));
  execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', out], { stdio: 'pipe', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  script = readFileSync(join(out, 'index.js'), 'utf8');
  good = await generateKeyPair('RS256', { extractable: true }); bad = await generateKeyPair('RS256');
  mf = start({ TEAM_DOMAIN: TEAM, POLICY_AUD: AUD });
});
after(() => mf.dispose());

test('locked until the login is set up', async () => {
  for (const b of [{}, { TEAM_DOMAIN: TEAM }, { POLICY_AUD: AUD }]) {
    const m = start(b);
    for (const p of ['/', '/app.js', '/api/ws']) assert.equal((await m.dispatchFetch(SITE + p, { headers: { 'cf-access-jwt-assertion': await token('a@x.com') } })).status, 503);
    await m.dispose();
  }
});
test('only a valid login gets in', async () => {
  const refused = [undefined, 'junk', await token('a@x.com', { key: bad.privateKey }), await token('a@x.com', { aud: 'other-app' }), await token('a@x.com', { iss: 'https://evil.cloudflareaccess.com' }), await token('a@x.com', { exp: Math.floor(Date.now() / 1000) - 60 })];
  for (const t of refused) for (const p of ['/', '/app.js', '/api/ping', '/api/ws']) assert.equal((await call(p, t, { 'x-email': 'dad@x.com' })).status, 403);
  const ok = await call('/', await token('a@x.com'));
  assert.equal(await ok.text(), 'the app'); assert.match(ok.headers.get('content-security-policy'), /default-src 'self'/);
});
test('another website cannot open the connection', async () => {
  for (const origin of [undefined, 'https://evil.example', 'null']) assert.equal((await call('/api/ws', await token('a@x.com'), { upgrade: 'websocket', ...(origin ? { origin } : {}) })).status, 403);
});

test('a whole night on two phones, with notifications', async () => {
  const dad = await phone('Dad@x.com');
  assert.deepEqual(dad.all.docs, {}); assert.equal(dad.all.me, null); assert.equal(dad.all.email, 'dad@x.com');
  const spot = (name, order, adult = false) => ({ name, done: 'Clear\nWiped', adult, on: true, order });
  const home = { people: [{ id: 'd', name: 'Dad' }, { id: 'm', name: 'Mom' }, { id: 'k', name: 'Kid', kid: true }], anchor: day, tz: TZ, remind: '19:30' };
  assert.ok(await dad.put(null, ['home/main', home], ['spots/table', spot('Table', 0)], ['spots/sink', spot('Sink', 1)], ['spots/hall', spot('Hall', 2)]));
  assert.ok(await dad.ask({ op: 'iam', person: 'd' }));
  assert.equal(await dad.ask({ op: 'iam', person: 'nobody' }), false);

  const mom = await phone('mom@x.com');
  assert.equal(mom.all.docs['home/main'].people.length, 3); assert.ok(await mom.ask({ op: 'iam', person: 'm' }));
  const keys = { dad: fakePhoneKeys('dad'), mom: fakePhoneKeys('mom') };
  assert.ok(await dad.ask({ op: 'sub', person: 'd', sub: keys.dad.sub })); assert.ok(await mom.ask({ op: 'sub', person: 'm', sub: keys.mom.sub, hello: true }));
  assert.deepEqual((await inbox(keys, 1)).map((x) => [x.to, x.title]), [['mom', 'Reminders are on']]);
  assert.equal(await mom.ask({ op: 'sub', person: 'm', sub: { ...keys.mom.sub, endpoint: 'https://internal.example/x' } }), false);

  const it = (s) => `nights/${day}/items/${s}`;
  await dad.put('d', [it('table'), { s: 'todo', who: 'm', k: [] }]);
  await dad.put('d', [it('sink'), { s: 'todo', who: 'm', k: [] }]);
  assert.deepEqual(await inbox(keys, 0), [], 'nothing is sent until the look-round is finished');
  await dad.put('d', [it('hall'), { s: 'pass' }]);
  assert.deepEqual(await inbox(keys, 1), [{ to: 'mom', title: '2 jobs for you', body: 'Table, Sink' }]);
  await mom.until((m) => m.t === 'docs' && m.docs[0][0] === it('hall'));

  await mom.put('m', [it('table'), { s: 'done', who: 'm', k: [0, 1] }]);
  await mom.put('m', [it('sink'), { s: 'done', who: 'm', k: [0, 1] }]);
  assert.deepEqual(await inbox(keys, 1), [{ to: 'dad', title: 'Ready for your final check', body: 'Table, Sink' }]);
  await dad.put('d', [it('sink'), { s: 'back', who: 'm', k: [0] }]);
  assert.deepEqual(await inbox(keys, 1), [{ to: 'mom', title: 'Sink: nearly there', body: 'Just the unticked bit left.' }]);

  assert.equal(await mom.put('m', ['logins/dad@x.com', { person: 'm' }]), false);
  assert.equal(await mom.put('m', ['spots/ok', spot('Fine', 3)], ['home/main', null]), false);
  const again = await phone('mom@x.com');
  assert.equal(again.all.me, 'm'); assert.equal(again.all.docs['spots/ok'], undefined, 'a refused batch saves nothing'); assert.equal(again.all.docs[it('sink')].s, 'back');

  // The log behind the scoreboard: what happened, in order, and whose phone it came from.
  await dad.put('k', [it('sink'), { s: 'back', who: 'm', k: [0, 1] }]); // a ticked step is not an event
  await mom.put('k', [it('sink'), { s: 'done', who: 'm', k: [0, 1] }]);
  const log = await dad.ask({ op: 'report' });
  assert.deepEqual(log.map((e) => e.slice(2, 5).join(' ')), ['turn d ', 'give m table', 'give m sink', 'fine  hall', 'done m table', 'done m sink', 'back m sink', 'done m sink']);
  assert.deepEqual(log.at(-1).slice(5), ['Sink', 'k', 'm']);
  assert.ok(await dad.ask({ op: 'off', day, off: true, as: 'd' }));
  await mom.until((m) => m.t === 'docs' && m.docs[0][1]?.off);
  assert.equal((await dad.ask({ op: 'report' })).at(-1)[2], 'off');
  assert.equal(await dad.ask({ op: 'off', day: '2099-01-01', off: true }), false);
  assert.ok(await dad.ask({ op: 'off', day, off: false, as: 'd' }));
});
test('the nightly reminder goes to the checker once, and gone phones are dropped', async () => {
  const dad = await phone('dad@x.com'), gone = fakePhoneKeys('gone'); pushed.length = 0;
  await dad.ask({ op: 'sub', person: 'd', sub: gone.sub });
  // The reminder minute has just passed: set it one minute ahead and let the real alarm fire.
  const at = new Date(Math.ceil((Date.now() + 1500) / 60000) * 60000);
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  await dad.put('d', ['home/main', { ...dad.all.docs['home/main'], remind: hhmm }]);
  for (let i = 0; i < 700 && pushed.length < 2; i++) await wait(100);
  assert.deepEqual(pushed.map((p) => p.url.pathname.split('/').pop()).sort(), ['dad', 'gone']);
  pushed.length = 0;
  await dad.ask({ op: 'sub', person: 'd', sub: fakePhoneKeys('dad').sub, hello: true });
  for (let i = 0; i < 50 && !pushed.length; i++) await wait(20);
  assert.equal(pushed.length, 1);
});

test('kids do jobs and turn out the lights, grown-ups change things, and it holds without the app', async () => {
  const dad = await phone('dad@x.com'), kid = await phone('kid@x.com'), home = dad.all.docs['home/main'], N = `nights/${day}`;
  const why = async (p, m) => { const n = p.seen.length; assert.equal(await p.ask(m), false); return p.seen.slice(n).find((x) => x.t === 'no').say; };
  assert.match(await why(kid, { op: 'iam', person: 'd' }), /already signed in/);
  assert.match(await why(kid, { op: 'put', as: 'd', docs: [['home/main', home]] }), /grown-ups/, 'not picked yet is not a grown-up');
  assert.ok(await kid.ask({ op: 'iam', person: 'k' }));
  for (const docs of [[['home/main', home]], [['spots/table', null]], [[N, { away: ['k'] }]], [[N, { checker: 'm', away: [] }]], [[N, { off: true, away: [] }]], [[N, null]]]) assert.match(await why(kid, { op: 'put', as: 'd', docs }), /grown-ups/);
  for (const m of [{ op: 'off', day, off: true }, { op: 'logins' }, { op: 'disconnect', email: 'dad@x.com' }]) assert.match(await why(kid, { ...m, as: 'd' }), /grown-ups/);
  assert.match(await why(kid, { op: 'iam', person: 'm' }), /Ask a grown-up/);
  assert.ok(await kid.put('k', [`${N}/items/hall`, { s: 'pass' }])); assert.ok(await kid.put('k', [N, { away: [], closedAt: 5, by: 'k' }]));

  assert.ok(await kid.ask({ op: 'name', person: 'k', name: '  Captain   Sock ' }));
  assert.equal((await dad.until((m) => m.t === 'docs' && m.docs[0][1]?.people?.[2].name === 'Captain Sock')).docs[0][1].people[2].id, 'k');
  assert.match(await why(kid, { op: 'name', person: 'd', name: 'Butler' }), /own name/); assert.match(await why(kid, { op: 'name', person: 'k', name: 'dad' }), /already has/); assert.match(await why(kid, { op: 'name', person: 'k', name: '  ' }), /1 to 20/);

  assert.match(await why(dad, { op: 'put', as: 'k', docs: [['home/main', home]] }), /grown-ups/, 'a grown-up phone lent to the kid');
  assert.match(await why(dad, { op: 'put', as: 'd', docs: [['home/main', { ...home, people: home.people.map((p) => ({ ...p, kid: true })) }]] }), /grown-up/);
  assert.match(await why(dad, { op: 'put', as: 'd', docs: [['home/main', { ...home, people: home.people.slice(1) }]] }), /yourself/);
  assert.ok(await dad.put('d', ['home/main', { ...home, remind: '' }]));
  assert.ok((await dad.ask({ op: 'logins', as: 'd' })).some((l) => l.email === 'kid@x.com' && l.person === 'k'));
  assert.ok(await dad.ask({ op: 'disconnect', email: 'kid@x.com', as: 'd' })); assert.equal((await phone('kid@x.com')).all.me, null);
});
test('Google pictures are copied in, and only from Google', async () => {
  const dad = await phone('dad@x.com', { custom: { picture: 'https://lh3.googleusercontent.com/a/dad=s96-c' } });
  await dad.until((m) => m.faces?.d); assert.ok(photos.includes('https://lh3.googleusercontent.com/a/dad=s192-c'));
  const res = await call('/api/face/d', await token('mom@x.com')); assert.equal(await res.text(), 'JPEG/a/dad=s192-c'); assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal((await call('/api/face/d')).status, 403); assert.equal((await call('/api/face/k', await token('mom@x.com'))).status, 404);
  const n = photos.length; await phone('dad@x.com', { custom: { picture: 'https://lh3.googleusercontent.com/a/dad=s96-c' } }); await phone('dad@x.com', { custom: { picture: 'https://evil.example/a.jpg' } }); await wait(150); assert.equal(photos.length, n);
  await phone('dad@x.com', { custom: { picture: 'https://lh3.googleusercontent.com/html' } }); await wait(150); assert.equal(await (await call('/api/face/d', await token('mom@x.com'))).text(), 'JPEG/a/dad=s192-c');
  const mom = await phone('mom@x.com'); assert.ok(mom.all.faces.m || await mom.until((m) => m.faces?.m), 'looked up when the login does not carry it');
});
