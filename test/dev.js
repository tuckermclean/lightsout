// `npm run dev`: runs the app on this computer with a pretend login in front.
// Open http://dad.localhost:8787, http://mom.localhost:8787 and so on: the first part of the
// address is who you are signed in as. Nothing here is deployed.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const PORT = 8787, APP = 8788, KEYS = 8789, team = `http://127.0.0.1:${KEYS}`;
const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'dev', alg: 'RS256' }] });
http.createServer((q, r) => r.setHeader('content-type', 'application/json').end(jwks)).listen(KEYS, '127.0.0.1');

const extra = process.argv.slice(2);
const app = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--ip', '127.0.0.1', '--port', String(APP), '--var', `TEAM_DOMAIN:${team}`, '--var', 'POLICY_AUD:dev', ...extra], { stdio: ['ignore', 'inherit', 'inherit'] });
app.on('exit', (c) => process.exit(c ?? 0));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => app.kill());

async function forward(req) {
  const who = req.headers.host.split('.')[0].replace(/[^a-z0-9]/gi, '') || 'dad';
  const jwt = await new SignJWT({ email: `${who}@example.com` }).setProtectedHeader({ alg: 'RS256', kid: 'dev' }).setIssuer(team).setAudience('dev').setExpirationTime('8h').sign(privateKey);
  const headers = { ...req.headers, host: `127.0.0.1:${APP}`, 'cf-access-jwt-assertion': jwt };
  if (headers.origin === `http://${req.headers.host}`) headers.origin = `http://127.0.0.1:${APP}`;
  return http.request({ host: '127.0.0.1', port: APP, path: req.url, method: req.method, headers });
}
const server = http.createServer(async (req, res) => {
  const up = await forward(req);
  up.on('response', (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => { res.writeHead(502).end(); });
  req.pipe(up);
});
server.on('upgrade', async (req, socket, head) => {
  const up = await forward(req);
  up.on('upgrade', (r, s, first) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    if (first.length) socket.write(first); if (head.length) s.write(head);
    s.pipe(socket).pipe(s); s.on('error', () => socket.destroy()); socket.on('error', () => s.destroy());
  });
  up.on('response', () => socket.destroy()); up.on('error', () => socket.destroy()); up.end();
});
server.listen(PORT, '127.0.0.1', () => console.log(`\nOpen http://dad.localhost:${PORT} or http://mom.localhost:${PORT}\n`));
