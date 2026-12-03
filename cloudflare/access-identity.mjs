import { createRemoteJWKSet, jwtVerify } from 'jose';
import { normalizeEmail } from './access-rules.mjs';

const keySets = new Map();

export async function verifiedAccessEmail(request, env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return null;
  const team = new URL(env.TEAM_DOMAIN);
  if (team.protocol !== 'https:' || !env.POLICY_AUD) throw new Error('Cloudflare Access is not configured');
  const issuer = team.origin;
  if (!keySets.has(issuer)) keySets.set(issuer, createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer)));
  const { payload } = await jwtVerify(token, keySets.get(issuer), { issuer, audience: env.POLICY_AUD });
  const email = normalizeEmail(payload.email);
  return email ? { email, iat: payload.iat, exp: payload.exp } : null;
}

export function accessSignInResponse(request, env) {
  const acceptsHtml = /\btext\/html\b/i.test(request.headers.get('Accept') || '');
  if (!acceptsHtml || !env.TEAM_DOMAIN || !env.POLICY_AUD) {
    return new Response('Cloudflare Access sign-in required', { status: 401, headers: { 'Cache-Control': 'private, no-store' } });
  }
  const requested = new URL(request.url);
  const login = new URL(`/cdn-cgi/access/login/${encodeURIComponent(requested.hostname)}`, env.TEAM_DOMAIN);
  login.searchParams.set('kid', env.POLICY_AUD);
  login.searchParams.set('redirect_url', `${requested.pathname}${requested.search}`);
  return new Response(null, { status: 302, headers: { Location: login.href, 'Cache-Control': 'private, no-store' } });
}
