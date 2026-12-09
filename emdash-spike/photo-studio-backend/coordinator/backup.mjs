import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const quote = value => `"${value.replaceAll('"', '""')}"`;
const hash = value => createHash('sha256').update(value).digest('hex');
const normalize = value => JSON.parse(JSON.stringify(value));

// Synchronous SQL reads cannot interleave with edits in this Durable Object.
// Keep the logical format compatible with the existing local restore rehearsal.
export function snapshotStudio(sql) {
  assert.equal(sql.exec("SELECT count(*) n FROM jobs WHERE state IN ('queued','running','committing','paused')").one().n, 0, 'Studio is busy');
  assert.equal(sql.exec("SELECT count(*) n FROM library_actions WHERE state IN ('queued','running','paused')").one().n, 0, 'Studio is busy');
  assert.equal(sql.exec('SELECT count(*) n FROM uploads WHERE expires_at > ? AND id NOT IN (SELECT id FROM jobs)', Date.now()).one().n, 0, 'Studio has unfinished uploads');
  const schema = sql.exec(`SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL
    AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__cf_*' ORDER BY type,name`).toArray();
  assert.ok(!schema.some(s => /CREATE VIRTUAL TABLE/i.test(s.sql)), 'Virtual tables need a dedicated export');
  const tables = schema.filter(s => s.type === 'table').map(s => ({ name: s.name }));
  if (sql.exec("SELECT name FROM sqlite_schema WHERE name='sqlite_sequence'").toArray().length) tables.push({ name: 'sqlite_sequence' });
  for (const table of tables) {
    table.columns = sql.exec(`PRAGMA table_info(${quote(table.name)})`).toArray().map(c => c.name);
    const expressions = table.columns.map(c => `CASE typeof(${quote(c)})
      WHEN 'text' THEN 'CAST(X''' || hex(${quote(c)}) || ''' AS TEXT)'
      WHEN 'real' THEN printf('%!.26g',${quote(c)}) ELSE quote(${quote(c)}) END`);
    table.rows = [...sql.exec(`SELECT ${expressions.join(',')} FROM ${quote(table.name)}`).raw()]
      .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  }
  return { schema, tables };
}

async function inventory(buckets) {
  const objects = [];
  for (const [bucket, binding] of Object.entries(buckets)) {
    let cursor;
    do {
      const page = await binding.list({ limit: 1000, include: ['httpMetadata', 'customMetadata'], ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) {
        if (bucket === 'private' && object.key.startsWith('migration-snapshots/')) continue;
        if (bucket === 'protected' && object.key.startsWith('auth-attempts/')) continue;
        objects.push(normalize({ bucket, key: object.key, size: object.size, etag: object.etag,
          uploaded: object.uploaded, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata }));
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return objects.sort((a, b) => `${a.bucket}/${a.key}`.localeCompare(`${b.bucket}/${b.key}`, 'en'));
}

// Only backup storage is written. Source objects, jobs, and publication state stay untouched.
// Versioned copies retain replaced/deleted media; no automatic pruning is configured.
export async function backupGaps(env) {
  assert.ok(env.BACKUPS && env.CMS_MEDIA && env.BACKUP_LIBRARY, 'Backup bindings are missing');
  const library = env.LIBRARIES.getByName(env.BACKUP_LIBRARY);
  const startedAt = new Date().toISOString();
  const studio = await library.backupSnapshot();
  const buckets = { cms: env.CMS_MEDIA, private: env.PRIVATE_MEDIA, public: env.PUBLIC_DELIVERY, protected: env.PROTECTED_DELIVERY };
  const objects = await inventory(buckets);
  const previous = await env.BACKUPS.get('beta/latest.json');
  const cached = new Map((previous ? (await previous.json()).objects : []).map(o => [o.file, o]));
  const copies = [];
  let copied = 0;
  for (const item of objects) {
    const file = `beta/objects/${hash(JSON.stringify(item))}`;
    const old = cached.get(file);
    const existing = old && await env.BACKUPS.head(file);
    if (existing && existing.size === item.size && existing.etag === old.backupEtag) {
      copies.push(old);
      continue;
    }
    const object = await buckets[item.bucket].get(item.key, { onlyIf: { etagMatches: item.etag } });
    assert.ok(object?.body, 'Source object changed');
    const digest = createHash('sha256');
    // FixedLengthStream lets R2 accept the hashing stream without buffering media.
    const fixed = new FixedLengthStream(item.size);
    const transfer = object.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
      digest.update(chunk); controller.enqueue(chunk);
    } })).pipeTo(fixed.writable);
    const [stored] = await Promise.all([env.BACKUPS.put(file, fixed.readable), transfer]);
    copies.push({ ...item, file, sha256: digest.digest('hex'), backupEtag: stored.etag });
    copied++;
  }
  // Do not log assertion diffs: these snapshots contain private records.
  assert.ok(JSON.stringify(await library.backupSnapshot()) === JSON.stringify(studio), 'Studio changed during backup');
  assert.ok(JSON.stringify(await inventory(buckets)) === JSON.stringify(objects), 'Media changed during backup');
  const completedAt = new Date().toISOString();
  const manifest = { version: 1, startedAt, completedAt, library: env.BACKUP_LIBRARY, studio, objects: copies };
  const key = `beta/snapshots/${completedAt.replaceAll(':', '-')}-${crypto.randomUUID()}.json`;
  const body = JSON.stringify(manifest);
  await env.BACKUPS.put(key, body, { httpMetadata: { contentType: 'application/json' } });
  await env.BACKUPS.put('beta/latest.json', body, { httpMetadata: { contentType: 'application/json' } });
  return { key, objects: copies.length, copied, bytes: copies.reduce((n, o) => n + o.size, 0) };
}
