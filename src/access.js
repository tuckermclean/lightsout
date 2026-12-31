// Every request must carry a login token that Cloudflare Access signed for this app.
import { createRemoteJWKSet, jwtVerify } from 'jose';

const keys = new Map();

export function settings(env) {
  let team = String(env.TEAM_DOMAIN || '').trim().replace(/\/+$/, '');
  if (team && !team.includes('://')) team = 'https://' + team;
  const aud = String(env.POLICY_AUD || '').trim();
  return team && aud ? { team, aud } : null;
}

/** Returns {email, exp, picture, token} for a valid login, otherwise null. */
export async function login(request, { team, aud }) {
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return null;
  if (!keys.has(team)) keys.set(team, createRemoteJWKSet(new URL(team + '/cdn-cgi/access/certs')));
  try {
    const { payload } = await jwtVerify(token, keys.get(team), { issuer: team, audience: aud, algorithms: ['RS256'], requiredClaims: ['exp'] });
    return typeof payload.email === 'string' && payload.email ? { email: payload.email.toLowerCase(), exp: payload.exp, picture: payload.custom?.picture, token } : null;
  } catch {
    return null;
  }
}

const looked = new Map(); // email -> when we last asked
/** The Google photo's address. It comes with the login when `picture` is one of the OIDC claims
 *  in Cloudflare; a login from before that was set up has to be looked up. */
export async function pictureOf(who, { team }) {
  if (who.picture) return who.picture;
  if (looked.get(who.email) > Date.now() - 36e5) return null;
  looked.set(who.email, Date.now());
  try {
    const res = await fetch(team + '/cdn-cgi/access/get-identity', { headers: { cookie: 'CF_Authorization=' + who.token }, redirect: 'manual' });
    if (!res.ok) { await res.body?.cancel(); return null; }
    const id = await res.json();
    return id.oidc_fields?.picture ?? id.custom?.picture ?? null;
  } catch { return null; }
}
