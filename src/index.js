import { settings, login, pictureOf } from './access.js';
export { House } from './house-object.js';

const SECURITY = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};
const page = (status, title, body) => new Response(`<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:18px/1.5 sans-serif;background:#0f3f46;color:#eefaf5;max-width:34em;margin:15vh auto;padding:0 20px"><h1>${title}</h1><p>${body}</p>`, { status, headers: { ...SECURITY, 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), access = settings(env);
    // Until the login is set up, nobody gets in.
    if (!access) return page(503, 'Almost there', 'The app is deployed. It stays locked until the Google login is set up. The README in the repo has the steps.');
    const who = await login(request, access);
    if (!who) return page(403, 'Not signed in', 'This needs a Cloudflare Access login. If you just set it up, check that TEAM_DOMAIN and POLICY_AUD match the values Cloudflare showed you.');

    if (url.pathname === '/api/ping') return new Response('ok', { headers: { ...SECURITY, 'cache-control': 'no-store' } });
    const house = env.HOUSE.get(env.HOUSE.idFromName('home'));
    if (url.pathname.startsWith('/api/face/')) {
      const f = await house.face(url.pathname.slice(10), who.email);
      if (!f) return new Response('No picture', { status: 404, headers: SECURITY });
      return new Response(f.body, { headers: { ...SECURITY, 'content-type': f.type, 'cache-control': 'private, max-age=31536000, immutable', 'content-security-policy': "default-src 'none'" } });
    }
    if (url.pathname === '/api/ws') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      // Another website must not be able to open this with your login.
      let origin; try { origin = new URL(request.headers.get('origin')).host; } catch { /* missing or not a URL */ }
      if (origin !== url.host) return new Response('Wrong origin', { status: 403 });
      const headers = new Headers(request.headers);
      headers.delete('cf-access-jwt-assertion'); headers.delete('cookie');
      headers.set('x-email', who.email); headers.set('x-exp', String(who.exp)); // set here, never taken from the caller
      ctx.waitUntil(pictureOf(who, access).then((p) => p && house.picture(who.email, p)));
      return house.fetch(new Request(request, { headers }));
    }
    if (url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404, headers: SECURITY });

    const file = await env.ASSETS.fetch(request), res = new Response(file.body, file);
    for (const [k, v] of Object.entries(SECURITY)) res.headers.set(k, v);
    res.headers.set('content-security-policy', `default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://${url.host}; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
    return res;
  },
};
