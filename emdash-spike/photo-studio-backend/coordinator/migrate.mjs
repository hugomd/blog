// Legacy catalog conversion and offline rehearsal. Cloudflare operations live
// in migrate-remote.mjs; the normal deployed Worker has no import route.
import assert from 'node:assert/strict';
import { readFile, mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { openAsBlob, createReadStream } from 'node:fs';
import { resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import sharp from 'sharp';
import { encode, isBlurhashValid } from 'blurhash';
import { editPhoto, editAlbum, changeCatalog } from './catalog.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const validID = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
async function digest(stream) {
  const hash = createHash('sha256');
  for await (const bytes of stream) hash.update(bytes);
  return hash.digest('hex');
}

export async function prepareLegacy(source) {
  const root = await realpath(source);
  const snapshot = JSON.parse(await readFile(resolve(root, 'snapshot.json'), 'utf8'));
  assert.ok(snapshot.version === 1 && snapshot.quiescent === true && Array.isArray(snapshot.objects), 'Export must attest a stopped, drained writer');
  const objects = new Map();
  for (const item of snapshot.objects) {
    assert.ok(['private', 'public', 'protected'].includes(item.bucket) && typeof item.key === 'string'
      && !item.key.split('/').some(part => !part || part === '.' || part === '..')
      && /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.bytes) && item.bytes >= 0, 'Invalid inventory');
    const path = await realpath(resolve(root, item.bucket, item.key));
    assert.ok(path.startsWith(resolve(root, item.bucket) + sep), 'Object escapes snapshot');
    assert.equal((await stat(path)).size, item.bytes, 'Object size differs');
    assert.equal(await digest(createReadStream(path)), item.sha256, 'Object checksum differs');
    const key = `${item.bucket}/${item.key}`;
    assert.ok(!objects.has(key), 'Duplicate object');
    objects.set(key, { ...item, path });
  }
  const catalog = objects.get('private/catalog.json');
  assert.ok(catalog, 'Snapshot is missing the private catalog');
  return prepareLegacyCatalog(JSON.parse(await readFile(catalog.path, 'utf8')), [...objects.values()],
    key => readFile(objects.get(key).path));
}

// Both local files and a verified private R2 snapshot use the same conversion.
// Callers verify inventory bytes and checksums before invoking this function.
export async function prepareLegacyCatalog(old, inventory, read) {
  const objects = new Map(inventory.map(object => [`${object.bucket}/${object.key}`, object]));
  const get = key => { const value = objects.get(key); assert.ok(value, 'Snapshot is missing a required object'); return value; };
  assert.ok(Number.isInteger(old.version) && old.version >= 1 && old.version <= 5 && Number.isSafeInteger(old.revision)
    && old.revision >= 0 && Array.isArray(old.photos) && Array.isArray(old.albums), 'Unsupported catalog');
  assert.equal(new Set(old.photos.map(photo => photo.id)).size, old.photos.length, 'Duplicate photo');
  assert.equal(new Set(old.albums.map(album => album.id)).size, old.albums.length, 'Duplicate album');
  const catalog = { version: 5, revision: old.revision, photos: [], albums: [], photostreamOrder: [] }, results = [];
  let backfilled = 0;
  for (const photo of old.photos) {
    assert.ok(validID(photo.id) && !photo.deleting && !photo.archiving && (!photo.kind || photo.kind === 'video')
      && Number.isFinite(Date.parse(photo.uploadedAt)) && Number.isInteger(photo.width) && photo.width > 0
      && Number.isInteger(photo.height) && photo.height > 0, 'Finish pending cleanup before export; photo metadata must be valid');
    if (photo.kind === 'video') assert.ok(Number.isFinite(photo.duration) && photo.duration > 0 && photo.duration <= 600);
    const originalKey = `originals/${photo.id}`; get(`private/${originalKey}`);
    const files = ['640.jpg', '1280.jpg', '2560.jpg', ...(photo.kind === 'video' ? ['video.mp4'] : [])].map(name => {
      const key = `photos/${photo.id}/${name}`, object = get(`private/${key}`);
      return { name, key, bytes: object.bytes, sha256: object.sha256, type: name === 'video.mp4' ? 'video/mp4' : 'image/jpeg' };
    });
    let blurhash = photo.blurhash;
    if (!blurhash) {
      const thumbnail = `private/${get(`private/photos/${photo.id}/640.jpg`).key}`;
      const { data, info } = await sharp(await read(thumbnail))
        .resize({ width: 32, height: 32, fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      blurhash = encode(new Uint8ClampedArray(data), info.width, info.height, 4, 3); backfilled++;
    }
    assert.ok(isBlurhashValid(blurhash).result, 'Invalid existing BlurHash');
    const next = { id: photo.id, filename: photo.filename || photo.id, uploadedAt: photo.uploadedAt,
      width: photo.width, height: photo.height, kind: photo.kind || 'image', blurhash,
      ...(photo.kind === 'video' ? { duration: photo.duration } : {}) };
    catalog.photos.push(next);
    editPhoto(catalog, { ...photo, photoId: photo.id, capturedDate: photo.capturedDate || '', location: photo.location || '',
      tags: photo.tags || [], exif: photo.exif || {}, albumIds: [] });
    // Validate through the editor, but retain legacy empty camera fields rather
    // than treating an import as an owner edit that removes them.
    next.exif = { ...(photo.exif || {}) };
    next.archived = !!photo.archived;
    results.push({ ...next, jobId: `legacy-${photo.id}`, originalKey, files });
  }
  for (const album of old.albums) {
    assert.ok(validID(album.id), 'Invalid album identity');
    const existing = { ...album, access: album.access || 'public' };
    if (existing.access !== 'public') assert.ok(validID(existing.accessVersion), 'Invalid access version');
    if (existing.access === 'password') assert.match(existing.passwordHash, /^scrypt\$16384\$8\$5\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
    if (existing.access === 'link') {
      assert.match(existing.linkToken, /^[a-f0-9]{64}$/);
      assert.equal(createHash('sha256').update(existing.linkToken).digest('hex'), existing.linkHash);
    }
    catalog.albums.push(existing);
    editAlbum(catalog, { ...existing, albumId: existing.id, password: '', regenerateLink: false });
  }
  changeCatalog(catalog, 'order', { photoIds: old.photostreamOrder || [] });
  // The current public pointer must resolve inside the same frozen export.
  if (objects.has('public/index.json')) {
    const live = JSON.parse(await read('public/index.json'));
    if (live.protectedRelease) get(`protected/releases/${live.protectedRelease}.json`);
  }
  return { catalog, results, objects: [...objects.values()], backfilled };
}

export async function rehearse(source, destination) {
  const prepared = await prepareLegacy(source);
  // Existing state is never overwritten, even following an interrupted import.
  await mkdir(destination, { mode: 0o700 });
  const script = (await build({ stdin: { resolveDir: directory, contents: `
    import worker, {PhotoLibrary as Base} from './worker.ts';
    export class PhotoLibrary extends Base {
      async fetch(request) {
        if(new URL(request.url).pathname !== '/bootstrap') return super.fetch(request);
        const data=await request.json();
        this.ctx.storage.transactionSync(()=>{
          if(this.ctx.storage.sql.exec('SELECT id FROM library').toArray().length) throw Error('Already initialized');
          this.ctx.storage.sql.exec('INSERT INTO library VALUES (1,?)',JSON.stringify(data.catalog));
          for(const photo of data.results) this.ctx.storage.sql.exec('INSERT INTO photos VALUES (?,?,?)',photo.id,photo.jobId,JSON.stringify(photo));
        });
        return new Response('OK');
      }
    }
    export default worker;
  ` }, bundle: true, write: false, platform: 'neutral', format: 'esm', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({ name: 'local-photo-library', script, modules: true, host: '127.0.0.1',
    compatibilityDate: '2026-12-07', compatibilityFlags: ['nodejs_compat'], resourcePersistencePath: resolve(destination, 'storage'),
    durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
    r2Buckets: { PRIVATE_MEDIA: 'photo-studio-local', PUBLIC_DELIVERY: 'photo-studio-public-local', PROTECTED_DELIVERY: 'photo-studio-protected-local' },
    bindings: { MEDIA_URL: 'http://localhost:4321/photos/media', GALLERY_URL: 'http://localhost:4321/photos', ALARM_INTERVAL_MS: '1000' } }));
  try {
    await mf.ready;
    const buckets = Object.fromEntries(await Promise.all(Object.entries({ private: 'PRIVATE_MEDIA', public: 'PUBLIC_DELIVERY', protected: 'PROTECTED_DELIVERY' })
      .map(async ([name, binding]) => [name, await mf.getR2Bucket(binding)])));
    for (const object of prepared.objects) {
      const type = object.key.endsWith('.jpg') ? 'image/jpeg' : object.key.endsWith('.mp4') ? 'video/mp4' : object.key.endsWith('.xml') ? 'application/rss+xml' : 'application/json';
      await buckets[object.bucket].put(object.key, await openAsBlob(object.path), { httpMetadata: { contentType: type } });
      assert.equal(await digest((await buckets[object.bucket].get(object.key)).body), object.sha256, 'Imported object differs');
    }
    const response = await mf.dispatchFetch('http://local/libraries/owner-local/bootstrap', { method: 'POST',
      body: JSON.stringify({ catalog: prepared.catalog, results: prepared.results }) });
    assert.equal(response.status, 200, 'Bootstrap failed');
    const current = await (await mf.dispatchFetch('http://local/libraries/owner-local/library')).json();
    assert.equal(current.total, prepared.catalog.photos.length);
    const report = { photos: prepared.catalog.photos.length, albums: prepared.catalog.albums.length, objects: prepared.objects.length,
      blurhashesBackfilled: prepared.backfilled, revision: prepared.catalog.revision };
    await writeFile(resolve(destination, 'import-report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
    return report;
  } finally { await mf.dispose(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [source, destination, ...extra] = process.argv.slice(2);
  if (!source || !destination || extra.length) throw Error('Usage: node migrate.mjs <frozen-export-directory> <new-local-state-directory>');
  console.log(JSON.stringify(await rehearse(resolve(source), resolve(destination))));
}
