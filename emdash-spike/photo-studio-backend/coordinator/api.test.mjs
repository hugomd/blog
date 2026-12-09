import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPair, exportJWK, SignJWT, decodeJwt } from 'jose';
import { build } from 'esbuild';
import { Miniflare, Response as MFResponse, convertV4MiniflareOptions } from 'miniflare';
import sharp from 'sharp';

const directory = dirname(fileURLToPath(import.meta.url));
const origin = 'https://photo-studio.test';
const teamDomain = 'photo-studio-access.test';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const requestId = () => `${Date.now()}-${randomBytes(16).toString('hex')}`;
async function eventually(read, predicate) {
  const end = Date.now() + 30_000;
  do { const value = await read(); if (predicate(value)) return value; await delay(40); } while (Date.now() < end);
  throw new Error('Timed out waiting for API proof');
}

test('owner-authenticated native EmDash API through real coordinator, signer, R2 and processor', { timeout: 150_000 }, async t => {
  const scratch = resolve(directory, '../../../.amp/in/orb-backup/photo-api-proof');
  await mkdir(scratch, { recursive: true });
  const work = await mkdtemp(join(scratch, 'run-'));
  const env = { PHOTO_STUDIO_OWNER_EMAIL: 'owner@example.test', PHOTO_STUDIO_LIBRARY: 'owner-local', PHOTO_STUDIO_ORIGIN: origin };
  globalThis.__photoStudioProofEnv = env;
  // Supply Astro's build-time virtual modules and the Workers binding boundary to Node.
  // Production authentication, JWT verification, route dispatch/parsing and plugin code stay real.
  const virtual = {
    'virtual:emdash/build': 'export const devServer = false; export const buildTime = 0;',
    'virtual:emdash/config': 'export default {};',
    'virtual:emdash/auth': 'export { authenticate } from "@emdash-cms/cloudflare/auth";',
    'cloudflare:workers': 'export const env = globalThis.__photoStudioProofEnv;',
    'astro:middleware': 'export const defineMiddleware = handler => handler;',
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (Object.hasOwn(virtual, specifier)) return { url: `photo-proof:${specifier}`, shortCircuit: true };
      // Resolve the real Access provider relative to this installed EmDash app.
      if (context.parentURL?.startsWith('photo-proof:')) return next(specifier, { ...context, parentURL: import.meta.url });
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith('photo-proof:')) return { format: 'module', source: virtual[url.slice(12)], shortCircuit: true };
      const loaded = next(url, context);
      if (url.includes('/node_modules/emdash/dist/') && url.endsWith('.mjs') && loaded.source)
        return { ...loaded, source: loaded.source.toString().replaceAll('import.meta.env', '({ DEV: false })') };
      return loaded;
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.__photoStudioProofEnv; });
  const { EmDashRuntime, dispatchPluginApiRequest } = await import('emdash/internal/plugin-test-runtime');
  const { onRequest: authenticate } = await import('emdash/internal/middleware/auth');
  const { POST: createToken } = await import('emdash/internal/routes/api/admin/api-tokens/index');
  const { createDialect } = await import('emdash/db/sqlite');
  const { createPlugin } = await import('../../src/photo-studio/plugin.mjs');
  const runtime = await EmDashRuntime.create({
    config: { database: { entrypoint: 'photo-api-proof', config: { url: `file:${join(work, 'emdash.sqlite')}` } },
      siteUrl: origin, auth: { type: 'external', entrypoint: '@emdash-cms/cloudflare/auth',
        config: { teamDomain, audience: 'photo-api-proof', defaultRole: 50 } } },
    createDialect, plugins: [createPlugin()], sandboxedPluginEntries: [], sandboxEnabled: false,
  });
  t.after(() => runtime.db.destroy());

  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'local-proof', alg: 'RS256', use: 'sig' };
  const realFetch = globalThis.fetch;
  let identityReads = 0;
  globalThis.fetch = async (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.hostname !== teamDomain) return realFetch(input, options);
    if (url.pathname === '/cdn-cgi/access/certs') return Response.json({ keys: [jwk] });
    assert.equal(url.pathname, '/cdn-cgi/access/get-identity');
    identityReads++;
    const jwt = new Headers(options.headers).get('cookie').slice('CF_Authorization='.length);
    return Response.json({ email: decodeJwt(jwt).email, name: 'Synthetic photo owner' });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const jwt = (email, claims = {}) => new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'local-proof' })
    .setSubject(email).setIssuer(`https://${teamDomain}`).setAudience('photo-api-proof').setIssuedAt()
    .setExpirationTime('5m').setJti(randomBytes(8).toString('hex')).setNotBefore(0)
    .sign(privateKey).then(async token => {
      if (!Object.keys(claims).length) return token;
      return new SignJWT({ ...decodeJwt(token), ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'local-proof' }).sign(privateKey);
    });
  const ownerJwt = await jwt(env.PHOTO_STUDIO_OWNER_EMAIL), otherJwt = await jwt('other@example.test');
  const sessionValues = new Map();
  const session = { get: key => sessionValues.get(key), set: (key, value) => sessionValues.set(key, value),
    regenerate: async () => sessionValues.clear(), destroy: () => sessionValues.clear() };
  async function call(route, { body, headers = {}, token = ownerJwt, method = body === undefined ? 'GET' : 'POST', rawBody } = {}) {
    const request = new Request(`${origin}/_emdash/api/plugins/photo-studio/${route}`, { method,
      headers: { 'X-EmDash-Request': '1', Origin: origin, ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const context = { request, url: new URL(request.url), locals: { emdash: runtime }, session,
      cookies: { get: () => undefined } };
    const response = await authenticate(context, () => dispatchPluginApiRequest({ runtime, pluginId: 'photo-studio',
      path: `/${route.split('?')[0]}`, request, user: context.locals.user, tokenScopes: context.locals.tokenScopes }));
    const text = await response.text();
    let value; try { value = JSON.parse(text); } catch { value = text; }
    assert.match(response.headers.get('Cache-Control') ?? '', /no-store/);
    return { status: response.status, value, text };
  }

  const bundle = async file => (await build({ entryPoints: [join(directory, file)], bundle: true, write: false,
    platform: 'neutral', format: 'esm', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const storageOrigin = `http://127.0.0.1:${port}`, endpoint = `${storageOrigin}/cdn-cgi/local/r2/s3`;
  const credentials = { accessKeyId: 'local-proof-access', secretAccessKey: 'local-proof-secret-not-a-cloud-credential' };
  const signer = new Miniflare(convertV4MiniflareOptions({ name: 'signer', modules: true, script: await bundle('signer.ts'),
    compatibilityDate: '2026-12-07', bindings: { STORAGE_ENDPOINT: endpoint, STORAGE_BUCKET: 'photo-studio-local',
      R2_ACCESS_KEY_ID: credentials.accessKeyId, R2_SECRET_ACCESS_KEY: credentials.secretAccessKey } }));
  t.after(() => signer.dispose()); await signer.ready;
  let processorOrigin, loseAcceptance = false, backendFailure = false, oversizedResponse = false;
  const coordinator = new Miniflare(convertV4MiniflareOptions({ name: 'coordinator', modules: true,
    host: '127.0.0.1', port, script: await bundle('worker.ts'), compatibilityDate: '2026-12-07',
    compatibilityFlags: ['nodejs_compat'],
    resourcePersistencePath: join(work, 'state'), durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
    r2Buckets: { PRIVATE_MEDIA: { id: 'photo-studio-local', s3Credentials: credentials }, PUBLIC_DELIVERY: 'public-local', PROTECTED_DELIVERY: 'protected-local' },
    bindings: { STORAGE_ENDPOINT: endpoint, STORAGE_BUCKET: 'photo-studio-local', ALARM_INTERVAL_MS: '40', ATTEMPT_TIMEOUT_MS: '60000',
      MEDIA_URL: 'https://media.example.test', GALLERY_URL: 'https://gallery.example.test/photos' },
    serviceBindings: {
      SIGNER: async request => { const response = await signer.dispatchFetch(request.url, { method: request.method, body: await request.text() });
        return new MFResponse(await response.arrayBuffer(), { status: response.status }); },
      PROCESSOR: async request => { const response = await fetch(processorOrigin + new URL(request.url).pathname, { method: request.method,
        body: request.method === 'POST' ? await request.text() : undefined });
      return new MFResponse(await response.arrayBuffer(), { status: response.status }); },
    } }));
  t.after(() => coordinator.dispose()); await coordinator.ready;
  let coordinatorCalls = 0;
  env.PHOTO_STUDIO_COORDINATOR = { async fetch(url, options) {
    coordinatorCalls++;
    assert.ok(new URL(url).pathname.startsWith('/libraries/owner-local/'));
    for (const name of ['cookie', 'authorization', 'cf-access-jwt-assertion', 'x-emdash-request', 'x-caller-secret'])
      assert.equal(new Headers(options.headers).get(name), null, `Do not forward ${name}`);
    if (backendFailure) return new Response('private diagnostic credential=do-not-disclose', { status: 500 });
    if (oversizedResponse) return Response.json({ padding: 'x'.repeat(65_536) });
    const response = await coordinator.dispatchFetch(url, options);
    if (loseAcceptance && new URL(url).pathname.endsWith('/finalize') && response.status === 202) {
      loseAcceptance = false; await response.body.cancel(); throw new Error('Lost acceptance response');
    }
    return response;
  } };
  const processorWork = join(work, 'processor'); await mkdir(processorWork);
  const processor = spawn(process.execPath, ['server.mjs'], { cwd: resolve(directory, '../processor'),
    env: { ...process.env, PORT: '0', STORAGE_ORIGIN: storageOrigin, PROCESSOR_WORK: processorWork }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (processor.exitCode === null) { const exited = once(processor, 'exit'); processor.kill('SIGKILL'); await exited; } });
  let stdout = '', stderr = '';
  processor.stdout.on('data', chunk => { stdout += chunk; }); processor.stderr.on('data', chunk => { stderr += chunk; });
  processorOrigin = `http://127.0.0.1:${await eventually(() => {
    if (processor.exitCode !== null) throw new Error(`Processor failed: ${stderr}`);
    return stdout.match(/"port":(\d+)/)?.[1];
  }, Boolean)}`;

  await t.test('anonymous, forged/direct-origin, wrong audience, expired JWT and non-owner admin cannot reach storage', async () => {
    const reads = identityReads, calls = coordinatorCalls;
    const forgedOwner = await new SignJWT(decodeJwt(ownerJwt)).setProtectedHeader({ alg: 'RS256', kid: 'local-proof' })
      .sign((await generateKeyPair('RS256')).privateKey);
    for (const token of [null, 'forged', await jwt(env.PHOTO_STUDIO_OWNER_EMAIL, { aud: 'wrong' }),
      forgedOwner, await jwt(env.PHOTO_STUDIO_OWNER_EMAIL, { iss: 'https://another-team.test' }),
      await jwt(env.PHOTO_STUDIO_OWNER_EMAIL, { exp: Math.floor(Date.now() / 1000) - 120 })]) {
      assert.equal((await call('jobs/list', { token, headers: { 'Cf-Access-Authenticated-User-Email': env.PHOTO_STUDIO_OWNER_EMAIL } })).status, 401);
    }
    assert.equal(identityReads, reads, 'Invalid JWT must fail before identity lookup');
    const nonOwner = await call('jobs/list', { token: otherJwt });
    assert.equal(nonOwner.status, 403); assert.deepEqual(nonOwner.value, { error: 'owner_required' });
    const previewBody = { photoId: 'a'.repeat(32), variant: '1280.jpg' };
    assert.equal((await call('photos/preview', { token: null, body: previewBody })).status, 401);
    assert.equal((await call('photos/preview', { token: otherJwt, body: previewBody })).status, 403);
    assert.equal((await call('photos/preview', { body: previewBody, headers: { 'X-EmDash-Request': '' } })).status, 403);
    assert.equal((await call('photos/preview', { body: previewBody, headers: { Origin: 'https://attacker.test' } })).status, 403);
    assert.equal(coordinatorCalls, calls);
  });

  await t.test('owner works; a persisted session cannot bypass Access; CSRF, roles, disabled accounts and PATs fail closed', async () => {
    assert.equal((await call('jobs/list')).status, 200);
    assert.ok(sessionValues.get('user'));
    assert.equal((await call('jobs/list', { token: null })).status, 401);
    assert.equal((await call('jobs/list', { token: null, headers: { Cookie: `CF_Authorization=${ownerJwt}` } })).status, 200);
    assert.equal((await call('jobs/list', { headers: { 'X-EmDash-Request': '' } })).status, 403);
    assert.equal((await call('jobs/list', { headers: { Origin: 'https://attacker.test' } })).status, 403);
    const owner = await runtime.db.selectFrom('users').selectAll().where('email', '=', env.PHOTO_STUDIO_OWNER_EMAIL).executeTakeFirstOrThrow();
    const patResponse = await createToken({ locals: { emdash: runtime, user: owner }, request: new Request(origin, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'photo-proof', scopes: ['admin'] }) }) });
    assert.equal(patResponse.status, 201);
    const pat = (await patResponse.json()).data.token;
    assert.equal((await call('jobs/list', { token: null, headers: { Authorization: `Bearer ${pat}` } })).status, 403);
    assert.equal((await call('jobs/list', { headers: { Authorization: `Bearer ${pat}` } })).status, 403);
    await runtime.db.updateTable('users').set({ role: 40 }).where('id', '=', owner.id).execute();
    assert.equal((await call('jobs/list')).status, 403);
    await runtime.db.updateTable('users').set({ role: 50, disabled: 1 }).where('id', '=', owner.id).execute();
    assert.equal((await call('jobs/list')).status, 403);
    await runtime.db.updateTable('users').set({ disabled: 0 }).where('id', '=', owner.id).execute();
    const email = env.PHOTO_STUDIO_OWNER_EMAIL; delete env.PHOTO_STUDIO_OWNER_EMAIL;
    assert.equal((await call('jobs/list')).status, 503); env.PHOTO_STUDIO_OWNER_EMAIL = email;
    const binding = env.PHOTO_STUDIO_COORDINATOR; delete env.PHOTO_STUDIO_COORDINATOR;
    assert.equal((await call('jobs/list')).status, 503); env.PHOTO_STUDIO_COORDINATOR = binding;
    backendFailure = true;
    const failure = await call('jobs/list'); assert.equal(failure.status, 503);
    assert.deepEqual(failure.value, { error: 'photo_studio_unavailable' }); backendFailure = false;
    oversizedResponse = true;
    assert.equal((await call('jobs/list')).status, 503); oversizedResponse = false;
  });

  await t.test('bounded fixed routes reject library/key/URL injection, repeated IDs, malformed bodies and wrong methods', async () => {
    const calls = coordinatorCalls;
    for (const route of ['jobs/list?library=other', 'jobs/list?after=-1', 'uploads/status?requestId=../../jobs',
      `uploads/status?requestId=${requestId()}&requestId=${requestId()}`, 'photos/get?photoId=https://attacker.test', 'jobs'])
      assert.ok([400, 404].includes((await call(route)).status), route);
    assert.equal((await call('uploads/create', { body: { requestId: requestId(), filename: 'a.jpg', sourceBytes: 10,
      sourceSha256: 'a'.repeat(64), library: 'other', sourceKey: 'public/catalog' } })).status, 400);
    assert.equal((await call('uploads/part', { body: { requestId: [requestId()], partNumber: 1 } })).status, 400);
    for (const variant of ['original', 'complete.json', '../../originals', 'https://attacker.test'])
      assert.equal((await call('photos/preview', { body: { photoId: 'a'.repeat(32), variant } })).status, 400);
    assert.equal((await call('photos/preview', { body: { photoId: 'a'.repeat(32), variant: '1280.jpg', library: 'other' } })).status, 400);
    assert.equal((await call('uploads/create', { body: {}, rawBody: '{' })).status, 400);
    assert.equal((await call('uploads/create', { body: { padding: 'x'.repeat(16_384) } })).status, 413);
    assert.equal((await call('uploads/create')).status, 405);
    assert.equal((await call('jobs/list', { method: 'HEAD' })).status, 405);
    assert.equal(coordinatorCalls, calls);
  });

  await t.test('owner image/video multipart upload, lost acceptance recovery and private draft metadata', async () => {
    const image = await sharp({ create: { width: 97, height: 61, channels: 3, background: '#b45220' } }).jpeg().toBuffer();
    const videoPath = join(work, 'input.mp4');
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24',
      '-t', '1', '-c:v', 'libx264', '-threads', '2', videoPath]);
    for (const [bytes, filename, dimensions] of [[image, 'camera.jpg', [97, 61]], [await readFile(videoPath), 'clip.mp4', [160, 90]]]) {
      const input = { requestId: requestId(), filename, sourceBytes: bytes.length, sourceSha256: sha(bytes) };
      const planned = await call('uploads/create', { body: input, headers: { Cookie: 'private=do-not-forward', 'X-Caller-Secret': 'do-not-forward' } });
      assert.equal(planned.status, 200, planned.text); const plan = planned.value;
      assert.deepEqual((await call('uploads/create', { body: input })).value, plan);
      assert.equal((await call('uploads/create', { body: { ...input, filename: 'changed.jpg' } })).status, 409);
      assert.equal((await call(`uploads/status?requestId=${input.requestId}`)).value.photoId, plan.photoId);
      assert.equal((await call(`photos/get?photoId=${plan.photoId}`)).status, 404);
      assert.equal((await call('photos/preview', { body: { photoId: plan.photoId, variant: '1280.jpg' } })).status, 404);
      const signed = await call('uploads/part', { body: { requestId: input.requestId, partNumber: 1 } });
      assert.equal(signed.status, 200, signed.text); assert.equal(signed.value.bytes, bytes.length);
      const uploaded = await fetch(signed.value.url, { method: 'PUT', body: bytes }); assert.equal(uploaded.status, 200);
      const parts = [{ partNumber: 1, etag: uploaded.headers.get('etag').replaceAll('"', '') }];
      loseAcceptance = true;
      assert.equal((await call('uploads/finalize', { body: { requestId: input.requestId, parts } })).status, 503);
      assert.equal((await call('uploads/finalize', { body: { requestId: input.requestId } })).status, 202);
      const done = await eventually(() => call(`jobs/status?requestId=${input.requestId}`), value => value.value.state === 'succeeded');
      assert.equal(done.value.photoId, plan.photoId); assert.doesNotMatch(done.text, /https?:|Signature|sourceUrl|outputs/);
      assert.equal((await call('jobs/retry', { body: { requestId: input.requestId } })).status, 409);
      const photo = await call(`photos/get?photoId=${plan.photoId}`);
      assert.equal(photo.status, 200); assert.deepEqual([photo.value.width, photo.value.height], dimensions);
      assert.equal(photo.value.sourceSha256, sha(bytes));
      assert.equal(photo.value.files.length, filename.endsWith('.mp4') ? 4 : 3);
      const bucket = await coordinator.getR2Bucket('PRIVATE_MEDIA');
      for (const file of photo.value.files)
        assert.equal(sha(Buffer.from(await new Response((await bucket.get(file.key)).body).arrayBuffer())), file.sha256);
      for (const variant of ['1280.jpg', ...(filename.endsWith('.mp4') ? ['video.mp4'] : [])]) {
        const preview = await call('photos/preview', { body: { photoId: plan.photoId, variant } });
        assert.equal(preview.status, 200, preview.text);
        assert.ok(preview.value.expiresAt > Date.now() && preview.value.expiresAt <= Date.now() + 60_000);
        const file = photo.value.files.find(file => file.name === variant), url = new URL(preview.value.url);
        assert.ok(url.pathname.endsWith('/' + file.key));
        assert.equal(url.searchParams.get('response-cache-control'), 'private, no-store');
        const delivered = await fetch(url);
        assert.equal(delivered.status, 200);
        assert.equal(delivered.headers.get('Content-Type'), file.type);
        assert.equal(delivered.headers.get('Cache-Control'), 'private, no-store');
        assert.equal(sha(Buffer.from(await delivered.arrayBuffer())), file.sha256);
        const partial = await fetch(url, { headers: { Range: 'bytes=1-9' } });
        assert.equal(partial.status, 206); assert.equal((await partial.arrayBuffer()).byteLength, 9);
        const tampered = new URL(url); tampered.pathname = tampered.pathname.replace(variant, '640.jpg');
        assert.equal((await fetch(tampered)).status, 403);
        const write = await fetch(url, { method: 'PUT', body: 'overwrite' });
        assert.equal(write.status, 403);
        assert.equal((await coordinator.dispatchFetch(`http://private/libraries/another-owner/photos/${plan.photoId}/preview`, {
          method: 'POST', body: JSON.stringify({ variant }) })).status, 404);
      }
      if (!filename.endsWith('.mp4'))
        assert.equal((await call('photos/preview', { body: { photoId: plan.photoId, variant: 'video.mp4' } })).status, 404);
    }
    const jobs = await call('jobs/list'); assert.equal(jobs.value.jobs.length, 2);
    assert.deepEqual((await call(`jobs/list?after=${jobs.value.nextCursor}`)).value.jobs, []);
    assert.equal((await coordinator.dispatchFetch('http://private/libraries/another-owner/jobs')).status, 200);
    assert.equal((await (await coordinator.dispatchFetch('http://private/libraries/another-owner/jobs')).json()).jobs.length, 0);
    console.log('PASS: owner-authenticated image/video uploads produced two private drafts; lost responses recovered without duplicate jobs.');
  });

  await t.test('native library routes preserve owner authorization and publish real processed media', async () => {
    for (const route of ['library/read', 'library/change', 'library/actions', 'library/control']) {
      const options = route === 'library/read' ? {} : { body: { revision: 0, action: 'publish', requestId: requestId() } };
      assert.equal((await call(route, { ...options, token: otherJwt })).status, 403);
      assert.equal((await call(route, { ...options, token: null })).status, 401);
      assert.equal((await call(route, { ...options, headers: { Origin: 'https://attacker.test' } })).status, 403);
    }
    const library = await call('library/read'); assert.equal(library.status, 200); assert.equal(library.value.photos.length, 2);
    const ids = library.value.photos.map(photo => photo.id);
    assert.equal((await call('library/change', { body: { revision: library.value.revision, action: 'add-to-stream', photoIds: ids } })).status, 200);
    const next = await call('library/read');
    const input = { revision: next.value.revision, requestId: requestId(), action: 'publish' };
    assert.equal((await call('library/actions', { body: input })).status, 202);
    await eventually(() => call('library/read'), result => result.value.actions.some(action => action.id === input.requestId && action.state === 'succeeded'));
    const bucket = await coordinator.getR2Bucket('PUBLIC_DELIVERY'), catalog = await (await bucket.get('index.json')).json();
    assert.deepEqual(catalog.photos.map(photo => photo.id).sort(), ids.sort());
    for (const photo of catalog.photos) {
      assert.equal(photo.blurhash.length, 28);
      assert.ok(await bucket.head(`photos/${photo.id}/${photo.kind === 'video' ? 'video.mp4' : '2560.jpg'}`));
    }
  });

  await t.test('explicit API retry durably accepts a rejected conversion without creating a draft', async () => {
    const bytes = Buffer.from('Not an image, despite the extension.');
    const input = { requestId: requestId(), filename: 'bad.jpg', sourceBytes: bytes.length, sourceSha256: sha(bytes) };
    const plan = await call('uploads/create', { body: input }); assert.equal(plan.status, 200);
    const signed = await call('uploads/part', { body: { requestId: input.requestId, partNumber: 1 } });
    const uploaded = await fetch(signed.value.url, { method: 'PUT', body: bytes }); assert.equal(uploaded.status, 200);
    assert.equal((await call('uploads/finalize', { body: { requestId: input.requestId,
      parts: [{ partNumber: 1, etag: uploaded.headers.get('etag').replaceAll('"', '') }] } })).status, 202);
    const rejected = await eventually(() => call(`jobs/status?requestId=${input.requestId}`), value => value.value.state === 'rejected');
    assert.equal((await call('jobs/retry', { body: { requestId: input.requestId } })).status, 202);
    const retried = await eventually(() => call(`jobs/status?requestId=${input.requestId}`), value => value.value.state === 'rejected'
      && value.value.attemptNumber > rejected.value.attemptNumber);
    assert.equal(retried.value.id, input.requestId);
    assert.equal((await call(`photos/get?photoId=${plan.value.photoId}`)).status, 404);
  });

  await t.test('preview signer rejects originals, staging, arbitrary paths and long expiry; actual URLs expire', async () => {
    const key = `photos/${'a'.repeat(64)}/${'b'.repeat(32)}/1280.jpg`;
    const sign = async body => signer.dispatchFetch('http://signer/previews', { method: 'POST', body: JSON.stringify(body) });
    for (const forbidden of [key.replace('photos/', 'originals/'), key.replace('photos/', 'attempts/'),
      key.replace('1280.jpg', 'complete.json'), `https://attacker.test/${key}`, key + '/../original'])
      assert.equal((await sign({ key: forbidden, expiresAt: Date.now() + 30_000 })).status, 400);
    assert.equal((await sign({ key, expiresAt: Date.now() + 120_000 })).status, 400);
    const signed = await (await sign({ key, expiresAt: Date.now() + 2500 })).json();
    await delay(3000);
    const expired = await fetch(signed.url); assert.equal(expired.status, 403);
  });

  await t.test('native EmDash sessions retain Photo Studio owner and CSRF restrictions without Access', async () => {
    const external = runtime.config.auth;
    delete runtime.config.auth;
    try {
      const owner = await runtime.db.selectFrom('users').select('id').where('email', '=', env.PHOTO_STUDIO_OWNER_EMAIL).executeTakeFirst();
      const other = await runtime.db.selectFrom('users').select('id').where('email', '=', 'other@example.test').executeTakeFirst();
      sessionValues.set('user', { id: owner.id });
      const library = await call('library/read', { token: null });
      assert.equal(library.status, 200); assert.equal(library.value.photos.length, 2);
      assert.equal((await call('library/read', { token: null, headers: { 'X-EmDash-Request': '' } })).status, 403);
      assert.equal((await call('library/read', { token: null, headers: { Origin: 'https://attacker.test' } })).status, 403);
      sessionValues.set('user', { id: other.id });
      assert.equal((await call('library/read', { token: null })).status, 403);
      sessionValues.clear();
      assert.equal((await call('library/read', { token: null })).status, 401);
    } finally { runtime.config.auth = external; sessionValues.clear(); }
  });
});
