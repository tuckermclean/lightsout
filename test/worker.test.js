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
let script, good, bad, mf; const pushed = [];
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
    return new MfResponse('unexpected ' + url, { status: 500 });
  },
}));
const token = (email, { key = good.privateKey, aud = AUD, iss = TEAM, exp = '1h' } = {}) => new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(iss).setAudience(aud).setExpirationTime(exp).sign(key);
const call = async (path, jwt, headers = {}) => mf.dispatchFetch(SITE + path, { headers: { ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}), ...headers } });

async function phone(email) {
  const res = await call('/api/ws', await token(email), { upgrade: 'websocket', origin: SITE });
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
