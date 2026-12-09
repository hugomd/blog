import * as oauth from 'oauth4webapi';
import { fileURLToPath } from 'node:url';

const issuer = new URL('https://auth.ii.md');
const path = '/_emdash/api/auth/pocket-id';
const cookie = '__Host-emdash-pocket-id';
const ttl = 600;
const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
const redirect = location => new Response(null, { status: 302, headers: { ...headers, Location: location } });
const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, '0')).join('');

export function pocketID() {
  return {
    id: 'pocket-id', label: 'Pocket ID', adminEntry: '@hugomd/emdash-spike/pocket-id/admin',
    routes: [path, `${path}/callback`].map(pattern => ({ pattern, entrypoint: fileURLToPath(new URL('./pocket-id-route.mjs', import.meta.url)) })),
    publicRoutes: [path, `${path}/callback`],
  };
}

// Only this fixed issuer and a preselected subject can sign into the existing
// owner account. No email-based account linking, signup or role provisioning.
export async function handlePocketID(context, env) {
  const { request, locals, session, cookies } = context;
  const url = new URL(request.url);
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
  if (![path, `${path}/callback`].includes(url.pathname)) return new Response(null, { status: 404, headers });
  const { POCKET_ID_CLIENT_ID: clientId, POCKET_ID_CLIENT_SECRET: secret, POCKET_ID_OWNER_SUBJECT: subject,
    PHOTO_STUDIO_OWNER_EMAIL: owner } = env;
  const db = locals.emdash?.db;
  if (!db || !session || ![clientId, secret, subject, owner].every(value => typeof value === 'string' && value.length)) {
    return new Response('Pocket ID is not configured.', { status: 503, headers });
  }
  // Never derive the callback from a caller-controlled Host or return URL.
  const origin = locals.emdash.config.siteUrl;
  if (!origin || new URL(origin).protocol !== 'https:') return new Response('Pocket ID needs an HTTPS site URL.', { status: 503, headers });
  const callback = new URL(`${path}/callback`, origin).href;
  const client = { client_id: clientId, id_token_signed_response_alg: 'RS256' };
  const options = { signal: () => AbortSignal.timeout(10_000) };
  try {
    if (url.pathname === path) {
      let allowed;
      try {
        // Use the adapter's client address, not caller-supplied forwarding headers.
        // Admit starts before discovery or D1 work; callbacks retain their one-use challenge.
        const address = context.clientAddress;
        if (!address || !env.POCKET_ID_LOGIN_LIMITER) throw new Error('Throttling unavailable');
        const result = await env.POCKET_ID_LOGIN_LIMITER.limit({ key: `${new URL(callback).origin}:${address}` });
        allowed = result.success;
      } catch {
        return new Response('Pocket ID sign-in is temporarily unavailable.', { status: 503, headers: { ...headers, 'Retry-After': '60' } });
      }
      if (!allowed) return new Response('Too many sign-in attempts. Try again in a minute.', { status: 429, headers: { ...headers, 'Retry-After': '60' } });
    }
    let flow;
    if (url.pathname === `${path}/callback`) {
      const state = url.searchParams.get('state'), binding = cookies.get(cookie)?.value;
      if (![state, binding].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value))) throw new Error('Missing browser state');
      // Reject fabricated/replayed callbacks before making any issuer requests.
      // Only one concurrent callback may consume the browser-bound challenge.
      const pending = await db.deleteFrom('auth_challenges')
        .where('type', '=', 'pocket-id').where('challenge', '=', `${state}:${await digest(binding)}`)
        .where('expires_at', '>', new Date().toISOString()).returning('data').executeTakeFirst();
      if (!pending) throw new Error('Invalid browser state');
      cookies.delete(cookie, { path: '/', secure: true });
      flow = JSON.parse(pending.data);
      if (flow.callback !== callback) throw new Error('Callback changed');
    }
    const as = await oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, options));
    for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
      if (!as[key] || new URL(as[key]).origin !== issuer.origin) throw new Error('Unexpected issuer endpoint');
    }
    if (!as.code_challenge_methods_supported?.includes('S256')) throw new Error('PKCE required');

    if (url.pathname === path) {
      const state = oauth.generateRandomState(), binding = oauth.generateRandomState();
      const verifier = oauth.generateRandomCodeVerifier(), nonce = oauth.generateRandomNonce();
      await db.deleteFrom('auth_challenges').where('type', '=', 'pocket-id').where('expires_at', '<=', new Date().toISOString()).execute();
      // A separate browser-only secret prevents a copied authorization URL from
      // completing in another browser. The database never stores that secret.
      await db.insertInto('auth_challenges').values({
        challenge: `${state}:${await digest(binding)}`, type: 'pocket-id', user_id: null,
        data: JSON.stringify({ state, verifier, nonce, callback }), expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
      }).execute();
      cookies.set(cookie, binding, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: ttl });
      const authorization = new URL(as.authorization_endpoint);
      authorization.search = new URLSearchParams({ client_id: clientId, redirect_uri: callback,
        response_type: 'code', scope: 'openid', state, nonce,
        code_challenge: await oauth.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256' }).toString();
      return redirect(authorization.href);
    }

    const params = oauth.validateAuthResponse(as, client, url, flow.state);
    const response = await oauth.authorizationCodeGrantRequest(as, client, oauth.ClientSecretPost(secret), params, callback, flow.verifier, options);
    const result = await oauth.processAuthorizationCodeResponse(as, client, response, { expectedNonce: flow.nonce, requireIdToken: true });
    await oauth.validateApplicationLevelSignature(as, response, options);
    const claims = oauth.getValidatedIdTokenClaims(result);
    if (claims.sub !== subject) throw new Error('Not the owner');
    const user = await db.selectFrom('users').select(['id', 'role', 'disabled']).where('email', '=', owner.toLowerCase()).executeTakeFirst();
    if (!user || user.role !== 50 || user.disabled) throw new Error('Owner unavailable');
    await db.updateTable('users').set({ last_login_at: new Date().toISOString() }).where('id', '=', user.id).execute();
    // Follow EmDash's native login contract and rotate away any pre-login session.
    await session.regenerate();
    session.set('user', { id: user.id });
    return redirect('/_emdash/admin');
  } catch {
    // Do not expose codes, tokens, issuer responses or account details in logs.
    return new Response('Pocket ID sign-in failed. Return to the login page and try again.', { status: 401, headers });
  }
}
