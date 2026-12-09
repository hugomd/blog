import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Kysely } from 'kysely';
import { createDialect } from 'emdash/db/sqlite';
import { runMigrations } from 'emdash/db';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { calculatePKCECodeChallenge } from 'oauth4webapi';
import { handlePocketID, pocketID } from '../src/auth/pocket-id.mjs';

test('Pocket ID signs in only the pinned owner through a browser-bound, single-use OIDC flow', async t => {
  const scratch = fileURLToPath(new URL('../../.amp/in/orb-backup/pocket-id-tests/', import.meta.url));
  await mkdir(scratch, { recursive: true });
  const work = await mkdtemp(`${scratch}run-`);
  const db = new Kysely({ dialect: createDialect({ url: `file:${work}/auth.sqlite` }) });
  t.after(() => db.destroy());
  await runMigrations(db);
  await db.insertInto('users').values({ id: 'existing-owner', email: 'cloudflare@hu.md', role: 50, disabled: 0, email_verified: 1 }).execute();
  const issuer = 'https://auth.ii.md', origin = 'https://beta.hugo.md', path = '/_emdash/api/auth/pocket-id';
  const config = { siteUrl: origin, authProviders: [pocketID()] };
  const env = { POCKET_ID_CLIENT_ID: 'test-client', POCKET_ID_CLIENT_SECRET: 'synthetic-client-secret',
    POCKET_ID_OWNER_SUBJECT: 'pocket-owner', PHOTO_STUDIO_OWNER_EMAIL: 'cloudflare@hu.md' };
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const wrongKey = (await generateKeyPair('RS256')).privateKey;
  const key = { ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  let exchanges = 0, issuerRequests = 0, claimsOverride = {}, signingKey = privateKey;
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    issuerRequests++;
    const url = new URL(input);
    assert.equal(url.origin, issuer, 'never follow an arbitrary issuer or redirect');
    if (url.pathname === '/.well-known/openid-configuration') return Response.json({ issuer,
      authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/api/oidc/token`, jwks_uri: `${issuer}/.well-known/jwks.json`,
      code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true });
    if (url.pathname === '/.well-known/jwks.json') return Response.json({ keys: [key] });
    assert.equal(url.pathname, '/api/oidc/token');
    const body = new URLSearchParams(options.body), flow = codes.get(body.get('code'));
    assert.ok(flow, 'test issuer only accepts issued codes');
    assert.equal(body.get('client_id'), env.POCKET_ID_CLIENT_ID);
    assert.equal(body.get('client_secret'), env.POCKET_ID_CLIENT_SECRET);
    assert.equal(body.get('redirect_uri'), `${origin}${path}/callback`);
    assert.equal(await calculatePKCECodeChallenge(body.get('code_verifier')), flow.get('code_challenge'));
    exchanges++;
    const token = await new SignJWT({ iss: issuer, aud: env.POCKET_ID_CLIENT_ID, sub: 'pocket-owner',
      email: 'different@ii.md', nonce: flow.get('nonce'), iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 120, ...claimsOverride })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(signingKey);
    return Response.json({ access_token: 'unused', token_type: 'Bearer', id_token: token });
  };
  t.after(() => { globalThis.fetch = fetch; });
  const virtual = {
    'virtual:emdash/build': 'export const devServer = false;',
    'virtual:emdash/config': `export default ${JSON.stringify(config)};`,
    'virtual:emdash/auth': 'export const authenticate = undefined;',
    'astro:middleware': 'export const defineMiddleware = f => f;',
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return Object.hasOwn(virtual, specifier) ? { url: `pocket-test:${specifier}`, shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith('pocket-test:')) return { format: 'module', source: virtual[url.slice(12)], shortCircuit: true };
      const loaded = next(url, context);
      if (url.includes('/node_modules/emdash/dist/') && loaded.source)
        return { ...loaded, source: loaded.source.toString().replaceAll('import.meta.env', '({ DEV: false })') };
      return loaded;
    },
  });
  t.after(() => hooks.deregister());
  const { onRequest: authenticate } = await import('emdash/internal/middleware/auth');
  const { POST: logout } = await import('emdash/internal/routes/api/auth/logout');
  function browser() {
    const jar = new Map(), values = new Map();
    let sessionId = crypto.randomUUID();
    const session = { get: async key => values.get(key), set: (key, value) => values.set(key, value),
      regenerate: async () => { sessionId = crypto.randomUUID(); }, destroy: () => values.clear() };
    const cookies = { get: name => jar.has(name) ? { value: jar.get(name) } : undefined,
      set: (name, value, options) => {
        assert.ok(options.secure && options.httpOnly && options.sameSite === 'lax'); jar.set(name, value);
      }, delete: name => jar.delete(name) };
    const context = (url, options) => ({ request: new Request(url, options), url: new URL(url),
      locals: { emdash: { db, config } }, session, cookies, redirect: location => new Response(null, { status: 302, headers: { Location: location } }) });
    const call = (url, options) => {
      const ctx = context(url, options);
      return authenticate(ctx, () => handlePocketID(ctx, env));
    };
    return { jar, values, context, call, get sessionId() { return sessionId; }, async start() {
      const response = await call(`${origin}${path}?redirect=https://evil.test`);
      assert.equal(response.status, 302);
      const params = new URL(response.headers.get('Location')).searchParams;
      assert.equal(params.get('redirect_uri'), `${origin}${path}/callback`);
      assert.equal(params.get('code_challenge_method'), 'S256');
      assert.equal(params.get('scope'), 'openid');
      const code = crypto.randomUUID(); codes.set(code, params);
      return `${origin}${path}/callback?${new URLSearchParams({ code, state: params.get('state'), iss: issuer })}`;
    } };
  }

  await t.test('existing account, session fixation protection, admin authorization and logout', async () => {
    const b = browser(), originalId = b.sessionId; b.values.set('iaWriterPending', 'pending-connection');
    const callback = await b.start();
    const response = await b.call(callback);
    assert.equal(response.status, 302); assert.equal(response.headers.get('Location'), '/_emdash/admin');
    assert.deepEqual(b.values.get('user'), { id: 'existing-owner' });
    assert.notEqual(b.sessionId, originalId);
    assert.equal(b.values.get('iaWriterPending'), 'pending-connection', 'Astro preserves pending consent while rotating the session ID');
    assert.equal((await db.selectFrom('users').selectAll().execute()).length, 1);
    let ctx = b.context(`${origin}/_emdash/admin`);
    assert.equal((await authenticate(ctx, () => Response.json({ id: ctx.locals.user.id }))).status, 200);
    ctx = b.context(`${origin}/_emdash/api/auth/logout`, { method: 'POST', headers: { 'X-EmDash-Request': '1', Origin: origin } });
    assert.equal((await authenticate(ctx, () => logout(ctx))).status, 200);
    ctx = b.context(`${origin}/_emdash/api/admin/users`);
    assert.equal((await authenticate(ctx, () => new Response('must not reach'))).status, 401);
  });

  await t.test('copied callback, missing cookie, tampered state and expired state cannot sign in', async () => {
    const b = browser(), callback = await b.start(), before = exchanges;
    let requests = issuerRequests;
    assert.equal((await browser().call(`${origin}${path}/callback`)).status, 401);
    assert.equal((await browser().call(callback)).status, 401);
    assert.equal(issuerRequests, requests, 'Malformed and wrong-browser callbacks do not contact Pocket ID');
    const other = browser(); await other.start();
    requests = issuerRequests;
    assert.equal((await other.call(callback)).status, 401);
    const tampered = new URL(callback); tampered.searchParams.set('state', 'x'.repeat(43));
    assert.equal((await b.call(tampered)).status, 401);
    assert.equal(issuerRequests, requests, 'Nonexistent challenges fail before discovery');
    assert.equal(exchanges, before);
    assert.equal((await b.call(callback)).status, 302, 'wrong-browser attempts must not consume the legitimate flow');
    assert.equal((await b.call(callback)).status, 401, 'callback is one use');
    const expired = browser(), old = await expired.start();
    await db.updateTable('auth_challenges').set({ expires_at: new Date(0).toISOString() }).execute();
    assert.equal((await expired.call(old)).status, 401);
  });

  await t.test('concurrent callbacks exchange only once', async () => {
    const b = browser(), callback = await b.start(), before = exchanges;
    assert.deepEqual((await Promise.all([b.call(callback), b.call(callback)])).map(r => r.status).sort(), [302, 401]);
    assert.equal(exchanges - before, 1);
  });

  await t.test('wrong owner, issuer, audience, nonce, expiry and signature fail closed', async () => {
    for (const claims of [{ sub: 'someone-else', email: env.PHOTO_STUDIO_OWNER_EMAIL }, { iss: 'https://evil.test' },
      { aud: 'other-client' }, { nonce: 'other-nonce' }, { exp: 1 }]) {
      claimsOverride = claims;
      const b = browser(); assert.equal((await b.call(await b.start())).status, 401, JSON.stringify(claims));
      assert.equal(b.values.has('user'), false);
    }
    claimsOverride = {}; signingKey = wrongKey;
    const b = browser(); assert.equal((await b.call(await b.start())).status, 401);
    signingKey = privateKey;
  });

  await t.test('disabled or demoted local accounts cannot sign in', async () => {
    for (const values of [{ disabled: 1, role: 50 }, { disabled: 0, role: 40 }]) {
      await db.updateTable('users').set(values).execute();
      const b = browser(); assert.equal((await b.call(await b.start())).status, 401);
      assert.equal(b.values.has('user'), false);
    }
    await db.updateTable('users').set({ disabled: 0, role: 50 }).execute();
  });
});
