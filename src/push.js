import { buildPushPayload } from '@block65/webcrypto-web-push';

// Only real push services, so a saved subscription can't make the Worker call other sites.
const HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.apple\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

export function cleanSub(sub) {
  const url = new URL(sub?.endpoint);
  if (url.protocol !== 'https:' || url.port || String(sub.endpoint).length > 1000 || !HOSTS.some((h) => h.test(url.hostname))) throw new Error('bad push service');
  const { p256dh, auth } = sub.keys || {};
  if (![p256dh, auth].every((k) => typeof k === 'string' && k.length < 200)) throw new Error('bad push keys');
  return { endpoint: url.href, expirationTime: null, keys: { p256dh, auth } };
}

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function newVapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicKey: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)), privateKey: jwk.d };
}

/** Sends one notification. Returns false when the phone no longer wants them. */
export async function send(sub, message, vapid) {
  const req = await buildPushPayload({ data: JSON.stringify(message), options: { ttl: 4 * 3600, urgency: 'high' } }, sub, vapid);
  const res = await fetch(sub.endpoint, req);
  await res.body?.cancel();
  if (!res.ok) console.warn('push refused', new URL(sub.endpoint).hostname, res.status);
  return res.status !== 404 && res.status !== 410;
}
