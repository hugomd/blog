import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, cp } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import sharp from 'sharp';
import { rehearse, prepareLegacy } from './migrate.mjs';
import { captureSnapshot, readSnapshot, restoreSnapshot } from './migrate-remote.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('frozen legacy export retains identities, credentials, order and bytes; stopped-state backup restores deleted originals', async t => {
  const parent = resolve(directory, '../../../.amp/in/orb-backup/studio-migration');
  await mkdir(parent, { recursive: true });
  const work = await mkdtemp(resolve(parent, 'run-')), source = resolve(work, 'export'), destination = resolve(work, 'native');
  await mkdir(source);
  const ids = ['a'.repeat(32), 'b'.repeat(32)], albumId = 'c'.repeat(32), token = 'd'.repeat(64), version = 'e'.repeat(32);
  const photos = ids.map((id, index) => ({ id, filename: `original-${index}.jpg`, uploadedAt: `2025-01-0${index + 1}T01:02:03Z`,
    capturedDate: '', width: 17, height: 11, alt: `Caption ${index}`, caption: '', location: '', tags: [], exif: index ? {} : { Make: '', Camera: '', ISO: '400' },
    published: index === 0, ...(index === 1 ? { archived: true } : {}) }));
  const old = { version: 5, revision: 42, photos, photostreamOrder: [ids[1], ids[0]], albums: [{ id: albumId, title: 'Shared album', slug: 'shared-album',
    description: '', published: true, photoIds: [ids[1], ids[0]], coverId: ids[1], access: 'link', linkToken: token, linkHash: sha(token), accessVersion: version }] };
  const snapshot = { version: 1, quiescent: true, objects: [] };
  const put = async (bucket, key, bytes) => {
    bytes = Buffer.from(bytes);
    const path = resolve(source, bucket, key); await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes);
    snapshot.objects.push({ bucket, key, bytes: bytes.length, sha256: sha(bytes) });
  };
  const image = await sharp({ create: { width: 17, height: 11, channels: 3, background: '#337799' } }).jpeg().toBuffer();
  for (const id of ids) {
    await put('private', `originals/${id}`, image);
    for (const size of [640, 1280, 2560]) await put('private', `photos/${id}/${size}.jpg`, image);
  }
  await put('private', 'catalog.json', JSON.stringify(old));
  const liveBytes = JSON.stringify({ version: 1, revision: 40, photos: [], albums: [] });
  await put('public', 'index.json', liveBytes);
  await writeFile(resolve(source, 'snapshot.json'), JSON.stringify(snapshot));
  const prepared = await prepareLegacy(source);
  assert.deepEqual(prepared.catalog.photos.map(photo => photo.id), ids);
  assert.deepEqual(prepared.catalog.photostreamOrder, old.photostreamOrder);
  assert.deepEqual(prepared.catalog.albums, old.albums);
  assert.equal(prepared.catalog.photos[1].archived, true);
  assert.equal(prepared.catalog.photos[0].uploadedAt, photos[0].uploadedAt);
  assert.deepEqual(prepared.catalog.photos[0].exif, photos[0].exif);
  assert.equal(prepared.results[0].originalKey, `originals/${ids[0]}`);
  assert.equal(prepared.results[0].files[0].key, `photos/${ids[0]}/640.jpg`);
  assert.equal(prepared.catalog.photos[0].blurhash.length, 28);
  const report = await rehearse(source, destination);
  assert.deepEqual(report, { photos: 2, albums: 1, objects: 10, blurhashesBackfilled: 2, revision: 42 });
  await assert.rejects(rehearse(source, destination), { code: 'EEXIST' });
  const backup = resolve(work, 'backup'); await cp(destination, backup, { recursive: true });
  const script = (await build({ entryPoints: [resolve(directory, 'worker.ts')], bundle: true, write: false,
    platform: 'neutral', format: 'esm', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
  let mf;
  const start = async state => {
    mf = new Miniflare(convertV4MiniflareOptions({ name: 'local-photo-library', script, modules: true,
      compatibilityDate: '2026-12-07', compatibilityFlags: ['nodejs_compat'], resourcePersistencePath: resolve(state, 'storage'),
      durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
      r2Buckets: { PRIVATE_MEDIA: 'photo-studio-local', PUBLIC_DELIVERY: 'photo-studio-public-local', PROTECTED_DELIVERY: 'photo-studio-protected-local' },
      bindings: { MEDIA_URL: 'https://media.example.test', GALLERY_URL: 'https://gallery.example.test/photos', ALARM_INTERVAL_MS: '20' } }));
    await mf.ready;
  };
  await start(destination); t.after(() => mf.dispose());
  const read = async () => (await mf.dispatchFetch('http://local/libraries/owner-local/library')).json();
  let current = await read(); assert.equal(current.revision, 42); assert.equal(current.total, 2);
  assert.equal(current.albums[0].linkToken, token); assert.equal(current.albums[0].linkHash, undefined);
  assert.equal(await (await (await mf.getR2Bucket('PUBLIC_DELIVERY')).get('index.json')).text(), liveBytes);
  const receipt = `${Date.now()}-${randomBytes(16).toString('hex')}`;
  assert.equal((await mf.dispatchFetch('http://local/libraries/owner-local/library/actions', { method: 'POST',
    body: JSON.stringify({ requestId: receipt, revision: 42, action: 'delete', photoIds: [ids[1]] }) })).status, 202);
  for (let i = 0; i < 500; i++) {
    current = await read();
    if (current.actions[0].state === 'succeeded') break;
    assert.notEqual(current.actions[0].state, 'paused', current.actions[0].error);
    await delay(20);
  }
  assert.equal(current.total, 1);
  assert.equal(await (await mf.getR2Bucket('PRIVATE_MEDIA')).get(`originals/${ids[1]}`), null);
  await mf.dispose(); await start(backup);
  current = await read(); assert.equal(current.total, 2); assert.equal(current.revision, 42);
  assert.deepEqual(current.photostreamOrder, old.photostreamOrder);
  const restored = await (await mf.getR2Bucket('PRIVATE_MEDIA')).get(`originals/${ids[1]}`);
  assert.equal(sha(Buffer.from(await restored.arrayBuffer())), sha(image));
  await writeFile(resolve(source, 'private', 'originals', ids[0]), 'corrupted');
  await assert.rejects(prepareLegacy(source), /Object size differs|Object checksum differs/);
});

test('R2 snapshot detects source changes and corrupt copies, restores bytes without overwriting unrelated data, and resumes safely', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response("test") } }',
    compatibilityDate: '2026-12-08', r2Buckets: ['SP', 'SU', 'SX', 'SNAPSHOT', 'DP', 'DU', 'DX'] }));
  t.after(() => mf.dispose());
  const [sp, su, sx, snapshot, dp, du, dx] = await Promise.all(['SP', 'SU', 'SX', 'SNAPSHOT', 'DP', 'DU', 'DX'].map(name => mf.getR2Bucket(name)));
  const source = { private: sp, public: su, protected: sx }, destination = { private: dp, public: du, protected: dx };
  await sp.put('originals/a', 'original bytes', { httpMetadata: { contentType: 'image/jpeg' }, customMetadata: { source: 'test' } });
  await su.put('index.json', '{"photos":["a"]}');
  await sx.put('releases/a.json', '{"private":true}');
  await sx.put('auth-attempts/a/global.json', '{"count":4}');
  await du.put('index.json', '{"photos":[]}');
  const prefix = 'migration-snapshots/verified';
  assert.equal((await captureSnapshot(source, snapshot, prefix)).objects, 3);
  assert.deepEqual((await readSnapshot(snapshot, prefix)).snapshot.excluded, [{ bucket: 'protected', prefix: 'auth-attempts/' }]);
  assert.equal(await snapshot.head(`${prefix}/protected/auth-attempts/a/global.json`), null);
  await assert.rejects(captureSnapshot(source, snapshot, prefix), /already complete/);
  await restoreSnapshot(snapshot, prefix, destination);
  await restoreSnapshot(snapshot, prefix, destination);
  assert.equal(await (await dp.get('originals/a')).text(), 'original bytes');
  assert.equal((await dp.head('originals/a')).httpMetadata.contentType, 'image/jpeg');
  assert.equal((await dp.head('originals/a')).customMetadata.source, 'test');
  assert.equal(await (await du.get('index.json')).text(), '{"photos":["a"]}');
  assert.equal(await (await snapshot.get(`${prefix}/rollback/public/index.json`)).text(), '{"photos":[]}');
  assert.equal(await (await dx.get('releases/a.json')).text(), '{"private":true}');
  await dp.put('originals/a', 'unrelated content');
  await assert.rejects(restoreSnapshot(snapshot, prefix, destination), /size differs|checksum differs/);
  assert.equal(await (await dp.get('originals/a')).text(), 'unrelated content');
  await snapshot.put(`${prefix}/private/originals/a`, 'corrupt bytes!');
  await assert.rejects((await readSnapshot(snapshot, prefix)).read('private/originals/a'), /checksum differs/);
  let changed = false;
  // Change the source when its last object has been captured, before final inventory.
  const changing = { ...source, protected: { list: (...args) => sx.list(...args), get: async (...args) => {
    const object = await sx.get(...args);
    if (!changed) { changed = true; await sp.put('newly-added', 'new object'); }
    return object;
  } } };
  await assert.rejects(captureSnapshot(changing, snapshot, 'migration-snapshots/source-changed'), /Source changed/);
  assert.equal(await snapshot.head('migration-snapshots/source-changed/snapshot.json'), null);
});

test('private bootstrap requires verified media and empty revision, imports atomically and retries without replacing the library', async t => {
  const script = (await build({ entryPoints: [resolve(directory, 'migration-worker.mjs')], bundle: true, write: false,
    platform: 'neutral', format: 'esm', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({ script, modules: true,
    compatibilityDate: '2026-12-08', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
    r2Buckets: ['PRIVATE_MEDIA', 'PUBLIC_DELIVERY', 'PROTECTED_DELIVERY'],
    bindings: { MEDIA_URL: 'https://media.example.test', GALLERY_URL: 'https://gallery.example.test/photos' } }));
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket('PRIVATE_MEDIA');
  const prefix = 'migration-snapshots/bootstrap', id = '1'.repeat(32);
  const photo = { id, filename: 'retained.jpg', uploadedAt: '2025-01-02T03:04:05Z', width: 17, height: 11,
    kind: 'image', alt: 'Retained caption', caption: '', tags: [], exif: {}, capturedDate: '', location: '',
    published: false, archived: true, blurhash: 'L05#-aof00of~qof00of00of00of' };
  const data = { catalog: { version: 5, revision: 202, photos: [photo], albums: [], photostreamOrder: [id] },
    results: [{ ...photo, jobId: `legacy-${id}`, originalKey: `originals/${id}`,
      files: [{ name: '640.jpg', key: `photos/${id}/640.jpg`, bytes: 5, sha256: sha('image'), type: 'image/jpeg' }] }] };
  const payload = JSON.stringify(data), digest = sha(payload);
  await bucket.put(`${prefix}/prepared.json`, payload);
  const call = (path, body) => mf.dispatchFetch(`http://local/libraries/owner-beta/${path}`,
    body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
  const bootstrap = extra => call('_migration/bootstrap', { prefix, digest, expectedRevision: 0, ...extra });
  assert.equal((await call('library/change', { revision: 0 })).status, 503);
  assert.equal((await bootstrap({ digest: '0'.repeat(64) })).status, 409);
  assert.equal((await bootstrap()).status, 409);
  assert.equal((await (await call('library')).json()).total, 0);
  await bucket.put(`originals/${id}`, 'original');
  await bucket.put(`photos/${id}/640.jpg`, 'bad-size');
  assert.equal((await bootstrap()).status, 409);
  await bucket.put(`photos/${id}/640.jpg`, 'image');
  assert.equal((await bootstrap({ expectedRevision: 1 })).status, 409);
  assert.equal((await (await call('library')).json()).total, 0);
  assert.equal((await bootstrap()).status, 200);
  const current = await (await call('library')).json();
  assert.equal(current.total, 1); assert.equal(current.revision, 202);
  assert.deepEqual(current.photos, [photo]); assert.deepEqual(current.photostreamOrder, [id]);
  assert.deepEqual(await (await call(`photos/${id}`)).json(), data.results[0]);
  assert.equal((await bootstrap()).status, 200);
  const otherPrefix = 'migration-snapshots/other';
  await bucket.put(`${otherPrefix}/prepared.json`, payload);
  assert.equal((await bootstrap({ prefix: otherPrefix, expectedRevision: 202 })).status, 409);
  assert.deepEqual((await (await call('library')).json()).photos, [photo]);
});
