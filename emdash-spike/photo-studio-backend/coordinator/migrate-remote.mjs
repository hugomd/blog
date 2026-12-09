// Operator-only R2 migration tools. No credentials or private catalog data are
// written to disk or logged. Call captureSnapshot only while the source is frozen.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { prepareLegacyCatalog } from './migrate.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const audiences = ['private', 'public', 'protected'];
// Visitor rate-limit counters are independent of the library writer and must
// remain in production rather than carrying its login budget into beta.
const excluded = [{ bucket: 'protected', prefix: 'auth-attempts/' }];
const validPrefix = prefix => assert.match(prefix, /^migration-snapshots\/[a-zA-Z0-9-]+$/);

async function inventory(buckets) {
  const objects = [];
  for (const bucket of audiences) {
    let cursor;
    do {
      const page = await buckets[bucket].list({ limit: 1000, include: ['httpMetadata', 'customMetadata'], ...(cursor ? { cursor } : {}) });
      for (const object of page.objects.filter(object => !excluded.some(rule => rule.bucket === bucket && object.key.startsWith(rule.prefix)))) objects.push({ bucket, key: object.key, bytes: object.size,
        etag: object.etag, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata });
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return objects;
}

async function bytesAt(bucket, key, expected) {
  const object = await bucket.get(key, expected.etag ? { onlyIf: { etagMatches: expected.etag } } : undefined);
  assert.ok(object && typeof object.arrayBuffer === 'function', 'Missing or changed migration object');
  assert.ok(object.size === expected.bytes, 'Migration object size differs');
  const bytes = Buffer.from(await object.arrayBuffer());
  if (expected.sha256) assert.ok(hash(bytes) === expected.sha256, 'Migration object checksum differs');
  return bytes;
}

async function putVerified(bucket, key, bytes, metadata, expectedEtag) {
  const sha256 = hash(bytes), existing = await bucket.head(key);
  if (existing && expectedEtag === undefined) {
    await bytesAt(bucket, key, { bytes: bytes.length, sha256 });
    return sha256;
  }
  assert.ok(!existing || existing.etag === expectedEtag, 'Destination changed during migration');
  const result = await bucket.put(key, bytes, { onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
    httpMetadata: metadata.httpMetadata, customMetadata: metadata.customMetadata });
  assert.ok(result, 'Destination changed during migration');
  await bytesAt(bucket, key, { bytes: bytes.length, sha256 });
  return sha256;
}

export async function captureSnapshot(sources, snapshotBucket, prefix, progress = () => {}) {
  validPrefix(prefix);
  assert.ok(!await snapshotBucket.head(`${prefix}/snapshot.json`), 'Snapshot already complete; use it rather than recapturing');
  const before = await inventory(sources), objects = [];
  for (const item of before) {
    const bytes = await bytesAt(sources[item.bucket], item.key, item);
    const sha256 = await putVerified(snapshotBucket, `${prefix}/${item.bucket}/${item.key}`, bytes, item);
    objects.push({ ...item, sha256 });
    progress({ copied: objects.length, total: before.length });
  }
  // Checking every key/ETag catches a changed, added or deleted source object.
  const signature = rows => JSON.stringify(rows.map(({ bucket, key, bytes, etag }) => [bucket, key, bytes, etag]).sort());
  assert.ok(signature(before) === signature(await inventory(sources)), 'Source changed during snapshot; do not import');
  const snapshot = { version: 1, quiescent: true, scope: 'library objects excluding transient login counters', excluded, objects };
  await putVerified(snapshotBucket, `${prefix}/snapshot.json`, Buffer.from(JSON.stringify(snapshot)),
    { httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } });
  return { objects: objects.length, bytes: objects.reduce((sum, item) => sum + item.bytes, 0) };
}

export async function readSnapshot(bucket, prefix) {
  validPrefix(prefix);
  const object = await bucket.get(`${prefix}/snapshot.json`);
  assert.ok(object, 'Snapshot is incomplete');
  const snapshot = await object.json();
  assert.ok(snapshot.version === 1 && snapshot.quiescent === true && Array.isArray(snapshot.objects), 'Invalid snapshot');
  const seen = new Set();
  for (const item of snapshot.objects) {
    assert.ok(audiences.includes(item.bucket) && typeof item.key === 'string'
      && !item.key.split('/').some(part => !part || part === '.' || part === '..')
      && Number.isSafeInteger(item.bytes) && item.bytes >= 0 && /^[a-f0-9]{64}$/.test(item.sha256), 'Invalid inventory');
    const key = `${item.bucket}/${item.key}`;
    assert.ok(!seen.has(key), 'Duplicate inventory object'); seen.add(key);
  }
  const read = async key => {
    const item = snapshot.objects.find(item => `${item.bucket}/${item.key}` === key);
    assert.ok(item, 'Object is missing from snapshot');
    // Destination ETags may differ from source multipart ETags; SHA-256 is authoritative.
    return bytesAt(bucket, `${prefix}/${key}`, { bytes: item.bytes, sha256: item.sha256 });
  };
  return { snapshot, read };
}

export async function prepareSnapshot(bucket, prefix) {
  const { snapshot, read } = await readSnapshot(bucket, prefix);
  // Validate the entire frozen copy, not only the current catalog's references.
  for (const item of snapshot.objects) await read(`${item.bucket}/${item.key}`);
  return prepareLegacyCatalog(JSON.parse(await read('private/catalog.json')), snapshot.objects, read);
}

export async function restoreSnapshot(snapshotBucket, prefix, destinations, progress = () => {}) {
  const { snapshot, read } = await readSnapshot(snapshotBucket, prefix);
  // Restore media and immutable releases first, then the public pointer/feed.
  const mutable = item => item.bucket === 'public' && ['index.json', 'index.xml'].includes(item.key);
  const items = [...snapshot.objects].sort((a, b) => Number(mutable(a)) - Number(mutable(b)));
  let copied = 0;
  for (const item of items) {
    const bytes = await read(`${item.bucket}/${item.key}`), target = destinations[item.bucket];
    let expectedEtag;
    if (mutable(item)) {
      const previous = await target.get(item.key);
      if (previous) {
        expectedEtag = previous.etag;
        const previousBytes = Buffer.from(await previous.arrayBuffer());
        if (hash(previousBytes) === item.sha256) { progress({ copied: ++copied, total: items.length }); continue; }
        await putVerified(snapshotBucket, `${prefix}/rollback/${item.bucket}/${item.key}`,
          previousBytes, previous);
      }
    }
    await putVerified(target, item.key, bytes, item, expectedEtag);
    progress({ copied: ++copied, total: items.length });
  }
  return { objects: copied };
}
