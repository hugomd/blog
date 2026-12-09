import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare, Response as MFResponse, convertV4MiniflareOptions } from 'miniflare';
import sharp from 'sharp';

const directory = dirname(fileURLToPath(import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const id = () => randomBytes(16).toString('hex');
const requestId = () => `${Date.now()}-${id()}`;
const bytesOf = async object => Buffer.from(await new Response((await object).body).arrayBuffer());
async function eventually(read, predicate) {
  const end = Date.now() + 30_000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await delay(40);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for private draft');
}

test('multipart uploads and real SigV4 capabilities through local R2 and the processor', { timeout: 150_000 }, async t => {
  const scratch = resolve(directory, '../../../.amp/in/orb-backup/photo-upload-proof');
  await mkdir(scratch, { recursive: true });
  const work = await mkdtemp(join(scratch, 'run-'));
  const bundle = async entry => (await build({ entryPoints: [join(directory, entry)], bundle: true, write: false,
    format: 'esm', platform: 'neutral', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
  const signerScript = await bundle('signer.ts');
  // Test-only clock control around the unchanged production handler. No test route ships in worker.ts.
  const coordinatorScript = (await build({ stdin: { resolveDir: directory, contents: `
    import worker from './worker.ts'; export {PhotoLibrary} from './worker.ts';
    const realNow = Date.now; let offset = 0; Date.now = () => realNow() + offset;
    export default { async fetch(request, env) {
      if (new URL(request.url).pathname === '/__proof_clock') {
        offset = Number(await request.text()); return new Response('OK');
      }
      return worker.fetch(request, env);
    } };
  ` }, bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
  const credentials = { accessKeyId: 'local-proof-access', secretAccessKey: 'local-proof-secret-not-a-cloud-credential' };
  let mf, signer, bucket, namespace, processor, processorOrigin, blockProcessor = false;
  // Real HTTP to the S3 listener: dispatchFetch rewrites Host, invalidating SigV4.
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const storagePort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const origin = `http://127.0.0.1:${storagePort}`;
  const endpoint = `${origin}/cdn-cgi/local/r2/s3`;
  signer = new Miniflare(convertV4MiniflareOptions({ name: 'signer', modules: true, script: signerScript,
    compatibilityDate: '2026-12-07', bindings: { STORAGE_ENDPOINT: endpoint, STORAGE_BUCKET: 'photo-studio-local',
      R2_ACCESS_KEY_ID: credentials.accessKeyId, R2_SECRET_ACCESS_KEY: credentials.secretAccessKey } }));
  await signer.ready;
  async function start() {
    mf = new Miniflare(convertV4MiniflareOptions({ name: 'coordinator', host: '127.0.0.1', port: storagePort, modules: true, script: coordinatorScript,
      compatibilityDate: '2026-12-07', resourcePersistencePath: join(work, 'state'),
      compatibilityFlags: ['nodejs_compat'],
      durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
      r2Buckets: { PRIVATE_MEDIA: { id: 'photo-studio-local', s3Credentials: credentials } },
      bindings: { STORAGE_ENDPOINT: endpoint, STORAGE_BUCKET: 'photo-studio-local', ALARM_INTERVAL_MS: '40', ATTEMPT_TIMEOUT_MS: '60000' },
      serviceBindings: {
        SIGNER: async request => {
          const result = await signer.dispatchFetch(request.url, { method: request.method, body: await request.text() });
          return new MFResponse(await result.arrayBuffer(), { status: result.status });
        },
        PROCESSOR: async request => {
          if (blockProcessor) return new MFResponse(null, { status: request.method === 'GET' ? 404 : 503 });
          const result = await fetch(processorOrigin + new URL(request.url).pathname, { method: request.method,
            body: request.method === 'POST' ? await request.text() : undefined });
          return new MFResponse(await result.arrayBuffer(), { status: result.status });
        },
      } }));
    await mf.ready;
    bucket = await mf.getR2Bucket('PRIVATE_MEDIA');
    namespace = await mf.getDurableObjectNamespace('LIBRARIES');
  }
  async function restart() { await mf.dispose(); await start(); }
  t.after(async () => {
    await mf?.dispose(); await signer?.dispose();
    if (processor && processor.exitCode === null) { const exit = once(processor, 'exit'); processor.kill('SIGKILL'); await exit; }
  });
  await start();
  const processorWork = join(work, 'processor');
  await mkdir(processorWork);
  processor = spawn(process.execPath, ['server.mjs'], { cwd: resolve(directory, '../processor'),
    env: { ...process.env, PORT: '0', STORAGE_ORIGIN: origin, PROCESSOR_WORK: processorWork }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  processor.stdout.on('data', chunk => { stdout += chunk; });
  processor.stderr.on('data', chunk => { stderr += chunk; });
  const port = await eventually(() => {
    if (processor.exitCode !== null) throw new Error(`Processor startup failed: ${stderr}`);
    return stdout.match(/"port":(\d+)/)?.[1];
  }, Boolean);
  processorOrigin = `http://127.0.0.1:${port}`;
  const call = async (library, path, body) => {
    const result = await mf.dispatchFetch(`http://coordinator/libraries/${library}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
    return { status: result.status, value: await result.json() };
  };
  const sign = async (path, body) => {
    const result = await signer.dispatchFetch(`http://signer${path}`, { method: 'POST', body: JSON.stringify(body) });
    return { status: result.status, value: await result.json() };
  };
  const key = (library, plan) => `originals/${namespace.idFromName(library)}/${plan.photoId}`;
  const planInput = (bytes, filename = 'test.jpg') => ({ requestId: requestId(), filename, sourceBytes: bytes.length, sourceSha256: sha(bytes) });
  const plan = async (library, input) => {
    const result = await call(library, '/uploads', input);
    assert.equal(result.status, 200, JSON.stringify(result.value)); return result.value;
  };
  const part = async (library, p, number, bytes) => {
    const signed = await call(library, `/uploads/${p.requestId}/parts/${number}`, {});
    assert.equal(signed.status, 200, JSON.stringify(signed.value));
    assert.equal(signed.value.bytes, bytes.length);
    const result = await fetch(signed.value.url, { method: 'PUT', body: bytes });
    assert.equal(result.status, 200, `Signed UploadPart: ${result.status} ${await result.text()}`);
    return { partNumber: number, etag: result.headers.get('etag').replaceAll('"', '') };
  };
  const wait = async (library, p, state = 'succeeded') => eventually(
    () => call(library, `/jobs/${p.requestId}`), result => result.value.state === state);
  const finalize = (library, p, parts) => call(library, `/uploads/${p.requestId}/finalize`, { parts });
  const image = await sharp({ create: { width: 97, height: 61, channels: 3, background: '#b45220' } }).jpeg().toBuffer();
  const videoPath = join(work, 'input.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1', '-c:v', 'libx264', '-threads', '2', '-c:a', 'aac', videoPath]);
  const video = await readFile(videoPath);

  await t.test('image/video direct signed uploads produce private drafts; finalization retries deduplicate', async () => {
    for (const [bytes, filename, width, height] of [[image, 'camera.jpg', 97, 61], [video, 'clip.mp4', 160, 90]]) {
      const library = filename.replace('.', '-'), input = planInput(bytes, filename);
      const plans = await Promise.all(Array.from({ length: 6 }, () => plan(library, input)));
      const p = plans[0];
      assert.ok(plans.every(other => other.photoId === p.photoId));
      assert.equal((await call(library, `/photos/${p.photoId}`)).status, 404);
      assert.equal((await call(library, '/uploads', { ...input, filename: 'changed.jpg' })).status, 409);
      const parts = [await part(library, p, 1, bytes)];
      const oldCapability = (await call(library, `/uploads/${p.requestId}/parts/1`, {})).value.url;
      assert.equal((await call(library, '/jobs')).value.jobs.length, 0);
      const accepted = await Promise.all(Array.from({ length: 6 }, () => finalize(library, p, parts)));
      assert.ok(accepted.every(result => result.status === 202), JSON.stringify(accepted));
      await wait(library, p);
      assert.equal((await finalize(library, p, [])).value.state, 'succeeded');
      assert.equal((await call(library, '/jobs')).value.jobs.length, 1);
      const photo = (await call(library, `/photos/${p.photoId}`)).value;
      assert.deepEqual([photo.width, photo.height], [width, height]);
      assert.equal(photo.sourceSha256, sha(bytes));
      assert.equal(sha(await bytesOf(bucket.get(key(library, p)))), sha(bytes));
      for (const file of photo.files) assert.equal(sha(await bytesOf(bucket.get(file.key))), file.sha256);
      assert.equal((await call(library, `/uploads/${p.requestId}/parts/1`, {})).status, 409);
      const overwrite = await fetch(oldCapability, { method: 'PUT', body: Buffer.alloc(bytes.length) });
      assert.equal(overwrite.status, 404); await overwrite.body.cancel();
      assert.equal(sha(await bytesOf(bucket.get(key(library, p)))), sha(bytes));
      assert.equal((await call('different-library', `/uploads/${p.requestId}`)).status, 404);
    }
  });

  await t.test('interrupted two-part transfer resumes after runtime restart; missing/bad parts cannot enqueue', async () => {
    // Valid JPEG followed by padding exercises an 8 MiB boundary without huge decoded dimensions.
    const bytes = Buffer.concat([image, Buffer.alloc(8 * 1024 * 1024 + 139 - image.length)]);
    const input = planInput(bytes), p = await plan('resume', input);
    assert.equal(p.partCount, 2);
    const first = await part('resume', p, 1, bytes.subarray(0, p.partSize));
    assert.equal((await finalize('resume', p, [first])).status, 400);
    assert.equal((await finalize('resume', p, [first, { partNumber: 2, etag: 'not-uploaded' }])).status, 409);
    assert.equal((await call('resume', '/jobs')).value.jobs.length, 0);
    await restart();
    assert.equal((await plan('resume', input)).photoId, p.photoId);
    const second = await part('resume', p, 2, bytes.subarray(p.partSize));
    assert.equal((await finalize('resume', p, [second, first])).status, 400);
    assert.equal((await finalize('resume', p, [first, second])).status, 202);
    await wait('resume', p);
    assert.equal(sha(await bytesOf(bucket.get(key('resume', p)))), sha(bytes));
  });

  await t.test('completed original without a receipt recovers; lost acceptance response survives restart', async () => {
    const p = await plan('completion-gap', planInput(image));
    const signed = await call('completion-gap', `/uploads/${p.requestId}/parts/1`, {});
    const result = await fetch(signed.value.url, { method: 'PUT', body: image });
    const uploadId = new URL(signed.value.url).searchParams.get('uploadId');
    // Reproduce the durable state after R2 commits but the coordinator dies before accepting.
    await bucket.resumeMultipartUpload(key('completion-gap', p), uploadId).complete([
      { partNumber: 1, etag: result.headers.get('etag').replaceAll('"', '') }]);
    await restart();
    assert.equal((await call('completion-gap', '/jobs')).value.jobs.length, 0);
    blockProcessor = true;
    await finalize('completion-gap', p, []); // Deliberately discard the acceptance response.
    await restart();
    assert.equal((await finalize('completion-gap', p, [])).status, 202);
    assert.equal((await call('completion-gap', '/jobs')).value.jobs.length, 1);
    blockProcessor = false;
    await wait('completion-gap', p);
  });

  await t.test('size/hash mismatch never creates a draft; invalid requests and part bounds fail closed', async () => {
    const badSize = await plan('bad-size', { ...planInput(image), sourceBytes: image.length + 1 });
    const signed = await call('bad-size', `/uploads/${badSize.requestId}/parts/1`, {});
    const response = await fetch(signed.value.url, { method: 'PUT', body: image });
    assert.equal(response.status, 403); await response.body.cancel();
    // Even a privileged/internal wrong-size object cannot bypass finalization's HEAD check.
    await bucket.put(key('bad-size', badSize), image);
    assert.equal((await finalize('bad-size', badSize, [])).value.error, 'original_size_mismatch');
    assert.equal((await call('bad-size', '/jobs')).value.jobs.length, 0);
    const p = await plan('bad-digest', { ...planInput(image), sourceSha256: '0'.repeat(64) });
    assert.equal((await finalize('bad-digest', p, [await part('bad-digest', p, 1, image)])).status, 202);
    await wait('bad-digest', p, 'rejected');
    assert.equal((await call('bad-digest', `/photos/${p.photoId}`)).status, 404);
    for (const changes of [{ filename: '../test.jpg' }, { filename: 'test.exe' }, { sourceBytes: 30 * 1024 * 1024 + 1 },
      { sourceSha256: 'bad' }, { requestId: `${Date.now() - 86_400_001}-${id()}` }]) {
      assert.ok((await call('validation', '/uploads', { ...planInput(image), ...changes })).status >= 400);
    }
    const pending = await plan('validation', planInput(image));
    assert.equal((await call('validation', `/uploads/${pending.requestId}/parts/2`, {})).status, 400);
  });

  await t.test('signer rejects scope escalation and signed requests reject method/key/query/expiry tampering', async () => {
    const p = await plan('scope', planInput(image));
    const signed = (await call('scope', `/uploads/${p.requestId}/parts/1`, {})).value;
    assert.equal(new URL(signed.url).searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    const changePart = new URL(signed.url); changePart.searchParams.set('partNumber', '2');
    const changeId = new URL(signed.url); changeId.searchParams.set('uploadId', 'other');
    const changeExpiry = new URL(signed.url); changeExpiry.searchParams.set('X-Amz-Expires', '604800');
    const changeKey = new URL(signed.url); changeKey.pathname = changeKey.pathname.replace(p.photoId, id());
    for (const [url, method] of [[signed.url, 'GET'], [signed.url, 'POST'], [signed.url, 'DELETE'],
      [changePart, 'PUT'], [changeId, 'PUT'], [changeExpiry, 'PUT'], [changeKey, 'PUT']]) {
      const response = await fetch(url, { method, body: method === 'PUT' ? image : undefined });
      assert.equal(response.status, 403); await response.body?.cancel();
    }
    const spec = { sourceKey: key('scope', p), uploadId: new URL(signed.url).searchParams.get('uploadId'), partNumber: 1,
      partBytes: image.length, expiresAt: Date.now() + 60_000 };
    for (const changes of [{ sourceKey: 'catalog.json' }, { sourceKey: `originals/../${p.photoId}` },
      { partNumber: 65 }, { partNumber: 0 }, { partBytes: 0 }, { partBytes: 8 * 1024 * 1024 + 1 },
      { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 3_700_000 }]) {
      assert.equal((await sign('/upload-parts', { ...spec, ...changes })).status, 400);
    }
    const attemptId = randomUUID(), names = ['640.jpg', '1280.jpg', '2560.jpg', 'complete.json'];
    const outputs = Object.fromEntries(names.map(name => [name, `attempts/${attemptId}/${name}`]));
    assert.equal((await sign('/attempts', { ...spec, attemptId, outputs: { ...outputs, '640.jpg': 'catalog.json' } })).status, 400);
    const capabilities = (await sign('/attempts', { ...spec, attemptId, outputs })).value;
    assert.equal((await fetch(capabilities.sourceUrl, { method: 'PUT', body: image })).status, 403);
    assert.equal((await fetch(capabilities.outputs['640.jpg'])).status, 403);
    const short = await sign('/upload-parts', { ...spec, expiresAt: Date.now() + 2200 });
    assert.equal(short.status, 200);
    await delay(Math.max(0, short.value.expiresAt - Date.now()) + 1100);
    assert.equal((await fetch(short.value.url, { method: 'PUT', body: image })).status, 403);
    const serialized = JSON.stringify((await call('scope', `/uploads/${p.requestId}`)).value);
    assert.ok(!serialized.includes('X-Amz-') && !serialized.includes(credentials.secretAccessKey));
  });

  await t.test('queue saturation keeps a completed original retryable until capacity returns', async () => {
    blockProcessor = true;
    const bad = Buffer.from('not-an-image'), library = 'capacity', jobs = [];
    for (let i = 0; i < 100; i++) {
      const photoId = id(), object = await bucket.put(key(library, { photoId }), bad);
      const input = { requestId: requestId(), photoId, kind: 'image', sourceSha256: sha(bad), sourceBytes: bad.length, sourceEtag: object.etag };
      assert.equal((await call(library, '/jobs', input)).status, 202); jobs.push(input);
    }
    const p = await plan(library, planInput(image)), parts = [await part(library, p, 1, image)];
    assert.equal((await finalize(library, p, parts)).status, 429);
    assert.equal(sha(await bytesOf(bucket.get(key(library, p)))), sha(image));
    await restart();
    assert.equal((await finalize(library, p, [])).status, 429);
    blockProcessor = false;
    await wait(library, jobs[0], 'rejected');
    blockProcessor = true;
    assert.equal((await finalize(library, p, [])).status, 202);
    assert.equal((await finalize(library, p, [])).value.id, p.requestId);
  });

  await t.test('expired incomplete transfers fail; completed originals still finalize after transfer expiry', async () => {
    blockProcessor = true;
    const incomplete = await plan('expiry-missing', planInput(image));
    const complete = await plan('expiry-complete', planInput(image));
    const signed = (await call('expiry-complete', `/uploads/${complete.requestId}/parts/1`, {})).value;
    const uploaded = await fetch(signed.url, { method: 'PUT', body: image });
    await bucket.resumeMultipartUpload(key('expiry-complete', complete), new URL(signed.url).searchParams.get('uploadId'))
      .complete([{ partNumber: 1, etag: uploaded.headers.get('etag').replaceAll('"', '') }]);
    await mf.dispatchFetch('http://coordinator/__proof_clock', { method: 'POST', body: '3600001' });
    assert.equal((await call('expiry-missing', `/uploads/${incomplete.requestId}/parts/1`, {})).status, 410);
    assert.equal((await finalize('expiry-missing', incomplete, [])).status, 410);
    assert.equal((await finalize('expiry-complete', complete, [])).status, 202);
    assert.equal((await finalize('expiry-complete', complete, [])).value.id, complete.requestId);
    assert.equal((await call('expiry-complete', `/uploads/${complete.requestId}/parts/1`, {})).status, 410);
    await mf.dispatchFetch('http://coordinator/__proof_clock', { method: 'POST', body: String(26 * 3_600_000) });
    await plan('expiry-complete', { ...planInput(image), requestId: `${Date.now() + 26 * 3_600_000}-${id()}` });
    assert.equal((await call('expiry-complete', `/uploads/${complete.requestId}`)).status, 404);
    assert.equal((await finalize('expiry-complete', complete, [])).value.id, complete.requestId);
  });
});
