import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, writeFile, readdir, rm, mkdtemp } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import exifr from 'exifr';
import { isBlurhashValid } from 'blurhash';

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, '../../..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const deferred = () => Promise.withResolvers();
const probe = path => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path]));

async function eventually(read, predicate, description) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${description}`);
}

test('private processor: image/video contracts and crash recovery over HTTP', { timeout: 180_000 }, async t => {
  const workBase = resolve(root, '.amp/in/orb-backup/photo-processor-proof');
  await mkdir(workBase, { recursive: true });
  const work = await mkdtemp(join(workBase, 'run-'));
  const objects = new Map(), capabilities = new Map(), writes = [];
  const children = new Map();
  let held, denied, dropAck, downloaded = 0, processorSerial = 0, passed = 0;
  const store = createServer(async (request, response) => {
    try {
      const capability = capabilities.get(request.url);
      if (!capability || capability.method !== request.method || capability.expires < Date.now()) {
        response.writeHead(403); response.end(); return;
      }
      if (capability.key === denied) { response.writeHead(503); response.end(); return; }
      if (request.method === 'GET') {
        downloaded++;
        const body = objects.get(capability.key);
        response.writeHead(body ? 200 : 404, { 'Content-Length': body?.length || 0 });
        response.end(body); return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (held?.key === capability.key) {
        held.reached.resolve();
        await held.release.promise;
      }
      if (response.destroyed) return;
      // Each attempt has its own write-once object keys. No catalog/release capability exists.
      if (objects.has(capability.key)) { response.writeHead(412); response.end(); return; }
      if (capability.key.endsWith('/complete.json')) {
        const marker = JSON.parse(Buffer.concat(chunks));
        for (const file of marker.files) assert.equal(sha(objects.get(`${marker.attemptId}/${file.name}`)), file.sha256);
      }
      objects.set(capability.key, Buffer.concat(chunks));
      writes.push(capability.key);
      if (capability.key === dropAck) { response.destroy(); return; }
      response.writeHead(200); response.end();
    } catch { response.writeHead(500); response.end(); }
  });
  store.listen(0, '127.0.0.1');
  await once(store, 'listening');
  const origin = `http://127.0.0.1:${store.address().port}`;
  const capability = (method, key, expires = Date.now() + 120_000) => {
    const path = `/${randomBytes(24).toString('hex')}`;
    capabilities.set(path, { method, key, expires });
    return origin + path;
  };
  const descriptor = (attemptId, kind = 'image', key = 'original-image') => ({
    attemptId, kind, sourceUrl: capability('GET', key), sourceSha256: sha(objects.get(key)),
    outputs: Object.fromEntries(['640.jpg', '1280.jpg', '2560.jpg', ...(kind === 'video' ? ['video.mp4'] : []), 'complete.json']
      .map(name => [name, capability('PUT', `${attemptId}/${name}`)])),
  });
  async function stop(child, containerName) {
    const exited = once(child, 'exit');
    child.expectedStop = true;
    if (containerName) execFileSync('docker', ['kill', containerName]);
    else child.kill('SIGKILL');
    await exited;
  }
  t.after(async () => {
    held?.release.resolve();
    for (const [child, containerName] of children) await stop(child, containerName);
    store.closeAllConnections();
    await new Promise(resolve => store.close(resolve));
  });
  async function start() {
    const scratch = join(work, `processor-${++processorSerial}`);
    await mkdir(scratch);
    const image = process.env.PROCESSOR_DOCKER_IMAGE;
    const containerName = image ? `photo-proof-${process.pid}-${processorSerial}` : undefined;
    const child = image
      ? spawn('docker', ['run', '--rm', '--name', containerName, '--network=host', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--memory=1g', '--cpus=2', '--tmpfs', '/work:rw,noexec,nosuid,size=768m,uid=1000,gid=1000',
        '-e', 'PORT=0', '-e', 'PROCESSOR_HOST=127.0.0.1', '-e', `STORAGE_ORIGIN=${origin}`, image], { stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(process.execPath, ['server.mjs'], { cwd: directory, env: { ...process.env,
        PORT: '0', STORAGE_ORIGIN: origin, PROCESSOR_WORK: scratch }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.set(child, containerName);
    child.once('exit', () => children.delete(child));
    let logs = '', stderr = '';
    child.stdout.on('data', chunk => { logs += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('exit', (code, signal) => {
      if (!child.expectedStop && code !== null && code !== 0) t.diagnostic(`processor exit ${code}: ${stderr}`);
      if (!child.expectedStop && signal) t.diagnostic(`processor signal ${signal}: ${stderr}`);
    });
    const port = await eventually(() => {
      if (child.exitCode !== null) throw new Error(`Processor exited: ${stderr}`);
      return logs.match(/"port":(\d+)/)?.[1];
    }, Boolean, 'processor startup');
    const url = `http://127.0.0.1:${port}`;
    return { child, scratch, url, logs: () => logs + stderr,
      submit: job => fetch(url + '/jobs', { method: 'POST', body: JSON.stringify(job) }),
      status: async job => (await fetch(url + `/jobs/${job.attemptId}`)).json(),
      kill: () => stop(child, containerName) };
  }
  async function finish(server, job, expected = 'succeeded') {
    const status = await eventually(() => server.status(job), result => result.state !== 'running', `job ${job.attemptId}`);
    assert.equal(status.state, expected, JSON.stringify(status));
    if (expected !== 'succeeded') assert.equal(objects.has(`${job.attemptId}/complete.json`), false);
    return status;
  }
  const dimensions = [];
  async function verifyImages(id, expected) {
    for (let i = 0; i < 3; i++) {
      const name = `${[640, 1280, 2560][i]}.jpg`;
      const body = objects.get(`${id}/${name}`);
      const metadata = await sharp(body).metadata();
      assert.deepEqual([metadata.width, metadata.height], expected[i]);
      assert.equal(metadata.exif, undefined);
      assert.equal(metadata.xmp, undefined);
      assert.equal(metadata.icc, undefined);
      assert.equal(metadata.format, 'jpeg');
      dimensions.push({ attemptId: id, name, width: metadata.width, height: metadata.height, bytes: body.length });
    }
    const result = JSON.parse(objects.get(`${id}/complete.json`));
    assert.equal(isBlurhashValid(result.blurhash).result, true);
    assert.equal(result.blurhash.length, 28); // 4x3 components, independently from the BlurHash wire format.
    return result;
  }

  // Deliberately asymmetric pixels and EXIF orientation; GPS/owner markers must not escape.
  const svg = '<svg width="1536" height="1024"><rect width="1536" height="512" fill="red"/><rect y="512" width="1536" height="512" fill="blue"/></svg>';
  const original = await sharp(Buffer.from(svg)).jpeg().withExif({
    IFD0: { Make: 'ProofCam', Model: 'Synthetic', Artist: 'PRIVATE OWNER', Orientation: '6' },
    IFD2: { DateTimeOriginal: '2024:03:14 10:20:30', LensModel: 'Proof lens', FNumber: '28/10', ExposureTime: '1/125', ISOSpeedRatings: '200' },
    IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '0/1 7/1 0/1' },
  }).withMetadata({ orientation: 6 }).toBuffer();
  const privateExif = await exifr.parse(original);
  assert.equal(privateExif.Artist, 'PRIVATE OWNER');
  assert.equal(privateExif.latitude, 51.5);
  assert.equal((await sharp(original).metadata()).orientation, 6);
  objects.set('original-image', original);
  objects.set('original-png', await sharp({ create: { width: 83, height: 47, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer());
  const inputVideo = join(work, 'original.mp4');
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=48',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '2', '-c:v', 'libx264', '-threads', '2',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-metadata', 'artist=PRIVATE VIDEO OWNER', '-metadata', 'location=+51.5000-000.1167/', inputVideo]);
  objects.set('original-video', await readFile(inputVideo));
  assert.equal(probe(inputVideo).format.tags.artist, 'PRIVATE VIDEO OWNER');
  const ledgerPath = join(work, 'jobs.sqlite');
  let ledger = new DatabaseSync(ledgerPath);
  ledger.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE jobs (id TEXT PRIMARY KEY, attempt TEXT, state TEXT)');
  const crashed = descriptor('interrupted');
  ledger.prepare('INSERT INTO jobs VALUES (?, ?, ?)').run('image', crashed.attemptId, 'accepted');
  let server = await start();
  const started = performance.now();

  await t.test('accepts asynchronously, deduplicates, bounds concurrency, and recovers from process death', async () => {
    held = { key: 'interrupted/1280.jpg', reached: deferred(), release: deferred() };
    const response = await server.submit(crashed);
    assert.equal(response.status, 202);
    assert.equal((await server.status(crashed)).state, 'running');
    assert.equal(objects.has('interrupted/complete.json'), false);
    assert.equal((await server.submit(crashed)).status, 202);
    assert.equal((await server.submit({ ...crashed, sourceSha256: '0'.repeat(64) })).status, 409);
    assert.equal((await server.submit(descriptor('too-busy'))).status, 503);
    await held.reached.promise;
    await server.kill();
    held.release.resolve(); held = undefined;
    assert.equal(objects.has('interrupted/640.jpg'), true);
    assert.equal(objects.has('interrupted/complete.json'), false);
    ledger.close();
    ledger = new DatabaseSync(ledgerPath);
    assert.equal(ledger.prepare('SELECT state FROM jobs WHERE id = ?').get('image').state, 'accepted');
    await rm(server.scratch, { recursive: true }); // Discard all processor-local state, as container loss would.
    server = await start();
    const recovered = descriptor('recovered');
    ledger.prepare('UPDATE jobs SET attempt = ? WHERE id = ?').run(recovered.attemptId, 'image');
    assert.equal((await server.submit(recovered)).status, 202);
    await finish(server, recovered);
    const result = await verifyImages('recovered', [[427, 640], [853, 1280], [1024, 1536]]);
    assert.deepEqual([result.width, result.height], [1024, 1536]);
    assert.equal(result.exif.Make, 'ProofCam');
    assert.equal(result.exif.Camera, 'Synthetic');
    assert.equal(result.capturedDate, '2024-03-14');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE OWNER|GPS|latitude|longitude|Artist/);
    const { data, info } = await sharp(objects.get('recovered/640.jpg')).raw().toBuffer({ resolveWithObject: true });
    const pixel = x => [...data.subarray((100 * info.width + x) * 3, (100 * info.width + x) * 3 + 3)];
    assert.ok(pixel(40)[2] > 240 && pixel(40)[0] < 15, 'rotated left side must be blue');
    assert.ok(pixel(380)[0] > 240 && pixel(380)[2] < 15, 'rotated right side must be red');
    ledger.prepare('UPDATE jobs SET state = ? WHERE id = ?').run('succeeded', 'image');
    assert.equal(ledger.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
    assert.equal((await server.submit(recovered)).status, 202);
    assert.equal(writes.filter(key => key === 'recovered/complete.json').length, 1);
    assert.equal(sha(objects.get('original-image')), sha(original));
    passed++;
  });

  await t.test('flattens transparent PNG on white without upscaling', async () => {
    const job = descriptor('png', 'image', 'original-png');
    assert.equal((await server.submit(job)).status, 202);
    await finish(server, job);
    await verifyImages('png', [[83, 47], [83, 47], [83, 47]]);
    const { data } = await sharp(objects.get('png/640.jpg')).raw().toBuffer({ resolveWithObject: true });
    assert.ok([...data].every(value => value >= 254));
    passed++;
  });

  await t.test('encodes video/audio, strips metadata, writes faststart MP4 and posters', async () => {
    const job = descriptor('video', 'video', 'original-video');
    assert.equal((await server.submit(job)).status, 202);
    await finish(server, job);
    const result = await verifyImages('video', [[640, 360], [960, 540], [960, 540]]);
    const path = join(work, 'processed.mp4'), body = objects.get('video/video.mp4');
    await writeFile(path, body);
    const output = probe(path), stream = output.streams.find(item => item.codec_type === 'video');
    assert.equal(stream.codec_name, 'h264');
    assert.equal(output.streams.find(item => item.codec_type === 'audio').codec_name, 'aac');
    assert.deepEqual([stream.width, stream.height], [960, 540]);
    assert.equal(stream.sample_aspect_ratio, '1:1');
    assert.equal(stream.avg_frame_rate, '30/1');
    assert.ok(Math.abs(Number(output.format.duration) - 2) < 0.1);
    assert.doesNotMatch(JSON.stringify([output.format.tags, ...output.streams.map(item => item.tags)]),
      /PRIVATE VIDEO OWNER|location|51\.5000/);
    const atoms = [];
    for (let offset = 0; offset + 8 <= body.length;) {
      const size = body.readUInt32BE(offset);
      assert.ok(size >= 8);
      atoms.push(body.toString('ascii', offset + 4, offset + 8));
      offset += size;
    }
    assert.ok(atoms.indexOf('moov') > -1 && atoms.indexOf('moov') < atoms.indexOf('mdat'));
    // Container FFprobe 5 and host FFprobe 7 round this AAC duration to adjacent milliseconds.
    assert.ok(Math.abs(result.duration - Number(output.format.duration)) < 0.002);
    assert.equal(sha(objects.get('original-video')), sha(await readFile(inputVideo)));
    passed++;
  });

  await t.test('converts rotated HEVC MOV without audio into upright H264', async () => {
    const raw = join(work, 'hevc.mp4'), rotated = join(work, 'rotated.mov');
    execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
      '-i', 'testsrc2=size=320x192:rate=12', '-t', '0.5', '-c:v', 'libx265', '-threads', '1',
      '-x265-params', 'pools=none:frame-threads=1:log-level=error', '-tag:v', 'hvc1', raw]);
    execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-display_rotation:v:0', '90',
      '-i', raw, '-c', 'copy', rotated]);
    const input = probe(rotated);
    assert.equal(input.streams[0].codec_name, 'hevc');
    assert.equal(input.streams[0].side_data_list[0].rotation, 90);
    objects.set('original-hevc', await readFile(rotated));
    const job = descriptor('hevc', 'video', 'original-hevc');
    assert.equal((await server.submit(job)).status, 202);
    await finish(server, job);
    const result = await verifyImages('hevc', [[192, 320], [192, 320], [192, 320]]);
    assert.deepEqual([result.width, result.height], [192, 320]);
    const outputPath = join(work, 'upright.mp4');
    await writeFile(outputPath, objects.get('hevc/video.mp4'));
    const output = probe(outputPath);
    assert.equal(output.streams.length, 1);
    assert.equal(output.streams[0].codec_name, 'h264');
    assert.deepEqual([output.streams[0].width, output.streams[0].height], [192, 320]);
    assert.ok(!output.streams[0].side_data_list?.some(item => item.rotation));
    passed++;
  });

  await t.test('reconciles a successful completion marker whose acknowledgement was lost', async () => {
    const job = descriptor('lost-ack');
    dropAck = 'lost-ack/complete.json';
    assert.equal((await server.submit(job)).status, 202);
    const status = await eventually(() => server.status(job), result => result.state !== 'running', 'lost completion acknowledgement');
    assert.equal(status.state, 'failed');
    dropAck = undefined;
    const marker = JSON.parse(objects.get('lost-ack/complete.json'));
    assert.equal(marker.attemptId, 'lost-ack');
    for (const file of marker.files) assert.equal(sha(objects.get(`lost-ack/${file.name}`)), file.sha256);
    assert.equal(writes.filter(key => key === 'lost-ack/complete.json').length, 1);
    // A real coordinator must inspect the marker before starting a new attempt on unknown outcomes.
    passed++;
  });

  await t.test('rejects invalid inputs and does not commit partial/unauthorized storage writes', async () => {
    const outside = descriptor('outside');
    outside.sourceUrl = 'http://169.254.169.254/latest/meta-data/';
    assert.equal((await server.submit(outside)).status, 400);
    assert.equal((await fetch(server.url + '/jobs', { method: 'POST', body: 'x'.repeat(16 * 1024 + 1) })).status, 413);
    assert.equal((await fetch(capability('PUT', 'unwritable'), { method: 'GET' })).status, 403);
    objects.set('corrupt', Buffer.from('not an image'));
    for (const [id, kind, key, state] of [['corrupt', 'image', 'corrupt', 'rejected'],
      ['wrong-type', 'image', 'original-video', 'rejected'], ['expired', 'image', 'original-image', 'failed'],
      ['checksum', 'image', 'original-image', 'rejected'], ['store-failed', 'image', 'original-image', 'failed']]) {
      const job = descriptor(id, kind, key);
      if (id === 'expired') job.sourceUrl = capability('GET', key, Date.now() - 1);
      if (id === 'checksum') job.sourceSha256 = '0'.repeat(64);
      if (id === 'store-failed') denied = 'store-failed/1280.jpg';
      assert.equal((await server.submit(job)).status, 202);
      await finish(server, job, state);
      denied = undefined;
    }
    assert.equal(objects.has('store-failed/640.jpg'), true);
    assert.equal(objects.has('store-failed/complete.json'), false);
    assert.deepEqual(await readdir(server.scratch), []);
    assert.doesNotMatch(server.logs(), new RegExp(origin.replaceAll('.', '\\.')));
    assert.ok(writes.every(key => /^[a-z-]+\/(640.jpg|1280.jpg|2560.jpg|video.mp4|complete.json)$/.test(key)));
    passed++;
  });

  assert.equal(passed, 6, 'Do not export proof evidence from a failing run');
  const summary = { implementation: 'local HTTP processor; real Sharp/FFmpeg; capability store substitutes for R2',
    packaged: Boolean(process.env.PROCESSOR_DOCKER_IMAGE), elapsedMs: Math.round(performance.now() - started),
    dimensions, originalDownloads: downloaded, committedAttempts: writes.filter(key => key.endsWith('complete.json')),
    ledger: ledger.prepare('SELECT * FROM jobs').all(), codecs: JSON.parse(objects.get('video/complete.json')).codecs,
    checks: ['EXIF orientation and color placement', 'GPS/owner stripping', 'private originals unchanged', 'PNG white flatten/no upscale',
      'video H264/AAC + faststart + posters + 48-to-30fps', 'rotated HEVC MOV without audio', 'lost completion acknowledgement',
      'dedup/conflict/busy', 'kill + fresh-process recovery', 'invalid/expired/partial-write failures'] };
  ledger.close();
  await writeFile(join(work, 'summary.json'), JSON.stringify(summary, null, 2));
  if (process.env.PROOF_OUTPUT_DIR) {
    await mkdir(process.env.PROOF_OUTPUT_DIR, { recursive: true });
    for (const [name, key] of [['oriented-image.jpg', 'recovered/1280.jpg'], ['video.mp4', 'video/video.mp4'], ['video-poster.jpg', 'video/640.jpg']]) {
      await writeFile(join(process.env.PROOF_OUTPUT_DIR, name), objects.get(key));
    }
    await writeFile(join(process.env.PROOF_OUTPUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  }
  console.log(JSON.stringify(summary));
});
