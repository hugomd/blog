import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
const reached = promise => Promise.race([promise, delay(15_000, undefined, { ref: false }).then(() => { throw new Error('Storage gate was not reached'); })]);
async function eventually(read, predicate, description, timeout = 25_000) {
  const end = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (predicate(last)) return last;
    await delay(30);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${description}; last: ${JSON.stringify(last)}`);
}

test('SQLite Durable Object + local R2 + real image/video processor', { timeout: 180_000 }, async t => {
  const scratch = resolve(directory, '../../../.amp/in/orb-backup/photo-coordinator-proof');
  await mkdir(scratch, { recursive: true });
  const work = await mkdtemp(join(scratch, 'run-'));
  const bundled = await build({ entryPoints: [join(directory, 'worker.ts')], bundle: true, write: false,
    format: 'esm', platform: 'neutral', external: ['cloudflare:workers', 'node:*'] });
  const config = JSON.parse(await readFile(join(directory, 'wrangler.jsonc'), 'utf8'));
  const capabilities = new Map();
  let mf, bucket, namespace, processor, processorOrigin, processorSerial = 0;
  let hold, dropCompletionAck = false, dropStartAck = false, onSign, offline = false, busy = false;
  const children = new Set();
  const store = createServer(async (request, response) => {
    try {
      const cap = capabilities.get(request.url);
      if (!cap || cap.method !== request.method || cap.expiresAt < Date.now()) { response.writeHead(403).end(); return; }
      if (request.method === 'GET') {
        const object = await bucket.get(cap.key, { onlyIf: { etagMatches: cap.etag } });
        if (!object || !('body' in object)) { response.writeHead(412).end(); return; }
        const bytes = await bytesOf(object);
        response.writeHead(200, { 'Content-Length': object.size });
        response.end(bytes);
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (hold && cap.key.endsWith(hold.suffix) && !cap.key.includes(hold.excludeAttempt || 'no-excluded-attempt')) {
        const held = hold;
        held.reached.resolve(cap.key);
        await held.release.promise;
      }
      if (response.destroyed) return;
      const object = await bucket.put(cap.key, Buffer.concat(chunks), { onlyIf: { etagDoesNotMatch: '*' } });
      if (!object) { response.writeHead(412).end(); return; }
      if (dropCompletionAck && cap.key.endsWith('/complete.json')) {
        dropCompletionAck = false;
        response.destroy();
        return;
      }
      response.writeHead(200).end();
    } catch (error) {
      t.diagnostic(`local storage fixture: ${error.message.replace(/\?token=[a-f0-9]+/g, '?token=REDACTED')}`);
      if (!response.destroyed) {
        if (response.headersSent) response.destroy();
        else response.writeHead(503).end();
      }
    }
  });
  store.listen(0, '127.0.0.1');
  await once(store, 'listening');
  const storageOrigin = `http://127.0.0.1:${store.address().port}`;
  const sign = (method, key, expiresAt, etag) => {
    const path = `/photo-studio-local/${key}?token=${randomBytes(24).toString('hex')}`;
    capabilities.set(path, { method, key, expiresAt, etag });
    return storageOrigin + path;
  };
  async function startCoordinator() {
    mf = new Miniflare(convertV4MiniflareOptions({ name: 'photo-studio-local-coordinator', modules: true, script: bundled.outputFiles[0].text,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
      resourcePersistencePath: join(work, 'storage'), r2Buckets: ['PRIVATE_MEDIA'],
      bindings: { ...config.vars, STORAGE_ENDPOINT: storageOrigin, ALARM_INTERVAL_MS: '75', ATTEMPT_TIMEOUT_MS: '4000' },
      serviceBindings: {
        SIGNER: async request => {
          if (offline) return new MFResponse(null, { status: 503 });
          const spec = await request.json();
          await onSign?.(spec);
          return MFResponse.json({ sourceUrl: sign('GET', spec.sourceKey, spec.expiresAt, spec.sourceEtag),
            outputs: Object.fromEntries(Object.entries(spec.outputs).map(([name, key]) => [name, sign('PUT', key, spec.expiresAt)])),
            expiresAt: spec.expiresAt });
        },
        PROCESSOR: async request => {
          if (offline) return new MFResponse(null, { status: 503 });
          if (busy) return new MFResponse(null, { status: request.method === 'GET' ? 404 : 503 });
          const url = new URL(request.url), body = request.method === 'POST' ? await request.text() : undefined;
          const response = await fetch(processorOrigin + url.pathname, { method: request.method, body });
          const bytes = await response.arrayBuffer();
          if (dropStartAck && request.method === 'POST' && response.status === 202) {
            dropStartAck = false;
            return new MFResponse(null, { status: 502 });
          }
          return new MFResponse(bytes, { status: response.status, headers: { 'Content-Type': 'application/json' } });
        },
      } }));
    await mf.ready;
    bucket = await mf.getR2Bucket('PRIVATE_MEDIA');
    namespace = await mf.getDurableObjectNamespace('LIBRARIES');
  }
  async function restartCoordinator() { await mf.dispose(); await startCoordinator(); }
  async function startProcessor() {
    const path = join(work, `processor-${++processorSerial}`);
    await mkdir(path);
    const child = spawn(process.execPath, ['server.mjs'], { cwd: resolve(directory, '../processor'),
      env: { ...process.env, PORT: '0', STORAGE_ORIGIN: storageOrigin, PROCESSOR_WORK: path }, stdio: ['ignore', 'pipe', 'pipe'] });
    processor = child;
    children.add(child);
    child.once('exit', () => children.delete(child));
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const port = await eventually(() => {
      if (child.exitCode !== null) throw new Error(`Processor startup failed: ${stderr}`);
      return stdout.match(/"port":(\d+)/)?.[1];
    }, Boolean, 'processor startup');
    processorOrigin = `http://127.0.0.1:${port}`;
  }
  async function stopProcessor() {
    const exited = once(processor, 'exit');
    processor.kill('SIGKILL');
    await exited;
  }
  t.after(async () => {
    hold?.release.resolve();
    await mf?.dispose();
    for (const child of children) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
    store.closeAllConnections();
    await new Promise(resolve => store.close(resolve));
  });
  t.afterEach(() => {
    hold?.release.resolve(); hold = undefined;
    offline = false; busy = false; onSign = undefined; dropStartAck = false; dropCompletionAck = false;
  });
  const key = (library, prefix, photoId) => `${prefix}/${namespace.idFromName(library)}/${photoId}`;
  const call = async (library, path, body) => {
    const response = await mf.dispatchFetch(`http://coordinator/libraries/${library}${path}`,
      body === undefined ? {} : { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
  };
  const submit = (library, submission) => call(library, '/jobs', submission);
  const status = async (library, submission) => (await call(library, `/jobs/${submission.requestId}`)).value;
  const wait = (library, submission, state) => eventually(() => status(library, submission), j => j.state === state, `job becomes ${state}`);
  async function seed(library, bytes, kind = 'image', photoId = id()) {
    const original = await bucket.put(key(library, 'originals', photoId), bytes);
    return { requestId: requestId(), photoId, kind, sourceSha256: sha(bytes), sourceBytes: bytes.length, sourceEtag: original.etag };
  }
  async function verify(library, submission) {
    const job = await wait(library, submission, 'succeeded');
    const response = await call(library, `/photos/${submission.photoId}`);
    assert.equal(response.status, 200);
    const photo = response.value;
    assert.equal(photo.jobId, submission.requestId);
    assert.equal(photo.attemptId, job.attemptId);
    assert.equal(photo.sourceSha256, submission.sourceSha256);
    assert.equal(sha(await bytesOf(bucket.get(key(library, 'originals', submission.photoId)))), submission.sourceSha256);
    for (const file of photo.files) {
      const object = await bucket.get(file.key);
      const bytes = await bytesOf(object);
      assert.equal(file.key, `${key(library, 'photos', submission.photoId)}/${file.name}`);
      assert.equal(bytes.length, file.bytes);
      assert.equal(sha(bytes), file.sha256);
      assert.equal(object.httpMetadata.contentType, file.type);
      if (file.name.endsWith('.jpg')) {
        const metadata = await sharp(bytes).metadata();
        assert.deepEqual([metadata.width, metadata.height], submission.kind === 'image' ? [97, 61] : [160, 90]);
        assert.equal(metadata.exif, undefined);
      } else {
        const path = join(work, 'verified-video.mp4');
        await writeFile(path, bytes);
        const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path]));
        assert.equal(probe.streams.find(s => s.codec_type === 'video').codec_name, 'h264');
        assert.equal(probe.streams.find(s => s.codec_type === 'audio').codec_name, 'aac');
      }
    }
    const repeated = await submit(library, submission);
    assert.equal(repeated.status, 202);
    assert.equal(repeated.value.state, 'succeeded');
    return photo;
  }
  await startCoordinator();
  await startProcessor();
  const image = await sharp({ create: { width: 97, height: 61, channels: 3, background: '#b45220' } }).jpeg().toBuffer();
  const videoPath = join(work, 'input.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=48',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1', '-c:v', 'libx264', '-threads', '2', '-c:a', 'aac', videoPath]);
  const video = await readFile(videoPath);
  let goodImage;

  await t.test('real image/video, simultaneous idempotency and isolated library keys', async () => {
    const a = await seed('basic', image), b = await seed('basic', video, 'video');
    const responses = await Promise.all(Array.from({ length: 8 }, () => submit('basic', a)));
    assert.ok(responses.every(r => r.status === 202));
    assert.equal((await submit('basic', { ...a, sourceSha256: '0'.repeat(64) })).status, 409);
    assert.equal((await submit('basic', { ...a, requestId: requestId() })).status, 409);
    assert.equal((await submit('basic', b)).status, 202);
    goodImage = await verify('basic', a);
    await verify('basic', b);
    const jobs = (await call('basic', '/jobs')).value.jobs;
    assert.deepEqual(jobs.map(j => j.id), [a.requestId, b.requestId]);
    assert.ok(jobs.every(j => j.attemptNumber === 1));
    const other = await seed('another-library', image, 'image', a.photoId);
    assert.equal((await submit('another-library', other)).status, 202);
    const isolated = await verify('another-library', other);
    assert.notEqual(isolated.files[0].key, goodImage.files[0].key);
    assert.equal((await call('unrelated-library', `/photos/${a.photoId}`)).status, 404);
  });

  await t.test('acceptance and alarms survive a full runtime restart before dispatch', async () => {
    offline = true;
    const a = await seed('restart', image);
    assert.equal((await submit('restart', a)).status, 202);
    await restartCoordinator();
    assert.equal((await submit('restart', a)).status, 202);
    assert.equal((await call('restart', '/jobs')).value.jobs.length, 1);
    offline = false;
    await verify('restart', a);
  });

  await t.test('a running video survives coordinator restart and lost start/completion acknowledgements', async () => {
    const a = await seed('unknown-outcome', video, 'video');
    hold = { suffix: '/1280.jpg', reached: Promise.withResolvers(), release: Promise.withResolvers() };
    dropStartAck = true;
    dropCompletionAck = true;
    await submit('unknown-outcome', a);
    await reached(hold.reached.promise);
    const before = await status('unknown-outcome', a);
    await restartCoordinator();
    assert.equal((await status('unknown-outcome', a)).attemptId, before.attemptId);
    hold.release.resolve(); hold = undefined;
    const photo = await verify('unknown-outcome', a);
    assert.equal(photo.attemptId, before.attemptId);
    assert.equal((await status('unknown-outcome', a)).attemptNumber, 1);
    assert.equal(dropStartAck, false);
    assert.equal(dropCompletionAck, false);
  });

  await t.test('processor death fences partial attempts; a late old completion cannot win', async () => {
    const a = await seed('processor-death', image);
    hold = { suffix: '/1280.jpg', reached: Promise.withResolvers(), release: Promise.withResolvers() };
    await submit('processor-death', a);
    await reached(hold.reached.promise);
    const old = await status('processor-death', a);
    await stopProcessor();
    hold.release.resolve(); hold = undefined;
    await startProcessor();
    // Hold the new attempt too, so a valid-looking old completion arrives first.
    hold = { suffix: '/640.jpg', excludeAttempt: old.attemptId, reached: Promise.withResolvers(), release: Promise.withResolvers() };
    const newKey = await reached(hold.reached.promise);
    assert.ok(!newKey.includes(old.attemptId));
    const late = { ...goodImage, attemptId: old.attemptId, width: 73 };
    for (const file of late.files) {
      const body = await bytesOf(bucket.get(file.key));
      await bucket.put(`attempts/${old.attemptId}/${file.name}`, body);
    }
    await bucket.put(`attempts/${old.attemptId}/complete.json`, JSON.stringify(late));
    hold.release.resolve(); hold = undefined;
    const photo = await verify('processor-death', a);
    assert.notEqual(photo.attemptId, old.attemptId);
    assert.equal(photo.width, 97);
    assert.equal((await status('processor-death', a)).attemptNumber, 2);
  });

  await t.test('prepared commit pauses on conflicting bytes, survives restart and resumes without encoding', async () => {
    const a = await seed('prepared', image), b = await seed('prepared', image);
    const collision = `${key('prepared', 'photos', a.photoId)}/1280.jpg`;
    await bucket.put(collision, Buffer.from('unrelated existing derivative'));
    await submit('prepared', a); await submit('prepared', b);
    const paused = await wait('prepared', a, 'paused');
    assert.equal(paused.error, 'conflicting_derivative');
    assert.equal(paused.promoted, 1);
    assert.equal((await status('prepared', b)).state, 'queued');
    assert.equal((await call('prepared', `/photos/${a.photoId}`)).status, 404);
    assert.equal((await bytesOf(bucket.get(collision))).toString(), 'unrelated existing derivative');
    await restartCoordinator();
    assert.equal((await status('prepared', a)).state, 'paused');
    const staged = await bucket.get(`attempts/${paused.attemptId}/1280.jpg`);
    const expected = await bytesOf(staged), corrupt = Buffer.from(expected);
    corrupt[corrupt.length - 1] ^= 1; // Same length: a size-only check would publish corrupt bytes.
    await bucket.delete(collision);
    await bucket.put(`attempts/${paused.attemptId}/1280.jpg`, corrupt);
    await bucket.delete(`attempts/${paused.attemptId}/complete.json`);
    assert.equal((await call('prepared', `/jobs/${a.requestId}/retry`, {})).status, 202);
    assert.equal((await wait('prepared', a, 'paused')).error, 'temporary_failure');
    assert.equal(await bucket.head(collision), null); // Checksum failure must not leave a canonical object.
    await bucket.put(`attempts/${paused.attemptId}/1280.jpg`, expected);
    // Simulate a correct write with an unknown acknowledgement: reconcile it without overwriting.
    await bucket.put(collision, expected, { httpMetadata: { contentType: 'image/jpeg' } });
    assert.equal((await call('prepared', `/jobs/${a.requestId}/retry`, {})).status, 202);
    const photo = await verify('prepared', a);
    assert.equal(photo.attemptId, paused.attemptId);
    assert.equal((await status('prepared', a)).attemptNumber, 1);
    await verify('prepared', b);
  });

  await t.test('untrusted completion cannot bypass source identity, file hashes or metadata allowlist', async () => {
    for (const mode of ['source', 'hash', 'private-metadata', 'missing-file', 'duplicate-name']) {
      const library = `invalid-${mode}`, a = await seed(library, image);
      onSign = async spec => {
        const manifest = structuredClone(goodImage);
        manifest.attemptId = spec.attemptId;
        for (const file of manifest.files) {
          const bytes = await bytesOf(bucket.get(file.key));
          await bucket.put(spec.outputs[file.name], bytes);
        }
        if (mode === 'source') manifest.sourceSha256 = 'f'.repeat(64);
        if (mode === 'hash') manifest.files[1].sha256 = 'f'.repeat(64);
        if (mode === 'private-metadata') manifest.exif.GPSLatitude = 'PRIVATE';
        if (mode === 'missing-file') await bucket.delete(spec.outputs['1280.jpg']);
        if (mode === 'duplicate-name') manifest.files[1].name = manifest.files[0].name;
        await bucket.put(spec.outputs['complete.json'], JSON.stringify(manifest));
      };
      await submit(library, a);
      const paused = await wait(library, a, 'paused');
      assert.equal(paused.error, 'invalid_completion', mode);
      assert.equal((await call(library, `/photos/${a.photoId}`)).status, 404);
      assert.equal((await bucket.list({ prefix: key(library, 'photos', a.photoId) })).objects.length, 0);
      assert.ok(!JSON.stringify(paused).includes('token='));
    }
    onSign = undefined;
  });

  await t.test('invalid media is terminal, does not block the next upload and retries under a new attempt', async () => {
    const a = await seed('rejection', Buffer.from('not an image')), b = await seed('rejection', image);
    await submit('rejection', a); await submit('rejection', b);
    const first = await wait('rejection', a, 'rejected');
    assert.equal(first.error, 'invalid_media');
    assert.equal(first.attemptNumber, 1);
    await verify('rejection', b);
    assert.equal((await call('rejection', `/photos/${a.photoId}`)).status, 404);
    assert.equal((await call('rejection', `/jobs/${a.requestId}/retry`, {})).status, 202);
    const second = await wait('rejection', a, 'rejected');
    assert.notEqual(second.attemptId, first.attemptId);
    assert.equal(second.attemptNumber, 2);
    assert.equal(sha(await bytesOf(bucket.get(key('rejection', 'originals', a.photoId)))), a.sourceSha256);
  });

  await t.test('unavailable capacity has a bounded attempt budget and requires an explicit retry', async () => {
    busy = true;
    const a = await seed('retry-budget', image);
    await submit('retry-budget', a);
    const exhausted = await wait('retry-budget', a, 'paused');
    assert.equal(exhausted.error, 'attempts_exhausted');
    assert.equal(exhausted.attemptNumber, 3);
    assert.equal((await call('retry-budget', `/photos/${a.photoId}`)).status, 404);
    busy = false;
    assert.equal((await call('retry-budget', `/jobs/${a.requestId}/retry`, {})).status, 202);
    await verify('retry-budget', a);
    assert.equal((await status('retry-budget', a)).attemptNumber, 4);
  });

  await t.test('rejects invalid inputs and queue overflow without losing accepted work', async () => {
    offline = true;
    const a = await seed('capacity', image);
    assert.equal((await submit('capacity', { ...a, photoId: '../escape' })).status, 400);
    assert.equal((await submit('capacity', { ...a, sourceBytes: image.length + 1 })).status, 409);
    assert.equal((await submit('capacity', { ...a, requestId: `${Date.now() - 2 * 86_400_000}-${id()}` })).status, 409);
    assert.equal((await submit('capacity', ' '.repeat(16_385))).status, 413);
    assert.equal((await submit('capacity', a)).status, 202);
    // Pause the head on a controlled signer outage so queued work remains intact.
    await wait('capacity', a, 'paused');
    for (let n = 1; n < 100; n++) assert.equal((await submit('capacity', await seed('capacity', image))).status, 202);
    const overflow = await seed('capacity', image);
    assert.equal((await submit('capacity', overflow)).status, 429);
    await restartCoordinator();
    let cursor = 0, jobs = [];
    do {
      const page = (await call('capacity', `/jobs?after=${cursor}`)).value;
      if (!page.jobs.length) break;
      jobs.push(...page.jobs); cursor = page.nextCursor;
    } while (true);
    assert.equal(jobs.length, 100);
    assert.equal(jobs[0].id, a.requestId);
    assert.equal(jobs[0].state, 'paused');
    assert.ok(jobs.slice(1).every(j => j.state === 'queued'));
    assert.equal((await submit('capacity', a)).status, 202); // Duplicate still works when full.
    assert.equal((await call('capacity', `/jobs/${overflow.requestId}`)).status, 404);
  });
});
