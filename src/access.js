// Every request must carry a login token that Cloudflare Access signed for this app.
import { createRemoteJWKSet, jwtVerify } from 'jose';

const keys = new Map();

export function settings(env) {
  let team = String(env.TEAM_DOMAIN || '').trim().replace(/\/+$/, '');
  if (team && !team.includes('://')) team = 'https://' + team;
  const aud = String(env.POLICY_AUD || '').trim();
  return team && aud ? { team, aud } : null;
}

/** Returns {email, exp} for a valid login, otherwise null. */
export async function login(request, { team, aud }) {
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return null;
  if (!keys.has(team)) keys.set(team, createRemoteJWKSet(new URL(team + '/cdn-cgi/access/certs')));
  try {
    const { payload } = await jwtVerify(token, keys.get(team), { issuer: team, audience: aud, algorithms: ['RS256'], requiredClaims: ['exp'] });
    return typeof payload.email === 'string' && payload.email ? { email: payload.email.toLowerCase(), exp: payload.exp } : null;
  } catch {
    return null;
  }
}
