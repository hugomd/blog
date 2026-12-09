// Application backups, not Cloudflare account/configuration or session backups.
// Snapshots contain private drafts, credentials and originals: never publish them.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, open, realpath, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve, sep } from 'node:path';

const quote = value => `"${value.replaceAll('"', '""')}"`;
const schemaSQL = `SELECT type,name,tbl_name,sql FROM sqlite_schema
  WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__cf_*'
  ORDER BY type,name`;
const hash = value => createHash('sha256').update(value).digest('hex');
const sorted = rows => rows.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
const textLiteral = value => `CAST(X'${Buffer.from(value).toString('hex').toUpperCase()}' AS TEXT)`;
// quote(text) truncates at NUL; hex text preserves every byte, including NUL.
const select = table => `SELECT ${table.columns.map((column, i) =>
  `CASE typeof(${quote(column)}) WHEN 'text' THEN 'CAST(X''' || hex(${quote(column)}) || ''' AS TEXT)' WHEN 'real' THEN printf('%!.26g',${quote(column)}) ELSE quote(${quote(column)}) END AS c${i}`
).join(',')} FROM ${quote(table.name)}`;
const rows = (values, table) => sorted(values.map(row => table.columns.map((_, i) => row[`c${i}`])));
function tableList(schema) {
  assert.ok(!schema.some(item => /CREATE VIRTUAL TABLE/i.test(item.sql)), 'Virtual tables need a dedicated backup format');
  return schema.filter(item => item.type === 'table').map(item => ({ name: item.name }));
}

// SQL literals preserve blobs and 64-bit integers without JSON number coercion.
export function snapshotSQLite(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    const schema = db.prepare(schemaSQL).all().map(row => ({ ...row })), tables = tableList(schema);
    if (db.prepare("SELECT name FROM sqlite_schema WHERE name='sqlite_sequence'").get()) tables.push({ name: 'sqlite_sequence' });
    for (const table of tables) {
      table.columns = db.prepare(`PRAGMA table_info(${quote(table.name)})`).all().map(c => c.name);
      table.rows = rows(db.prepare(select(table)).all(), table);
    }
    return { schema, tables };
  } finally { db.close(); }
}

export async function snapshotD1(db) {
  const schema = (await db.prepare(schemaSQL).all()).results;
  const tables = tableList(schema);
  if (await db.prepare("SELECT name FROM sqlite_schema WHERE name='sqlite_sequence'").first()) tables.push({ name: 'sqlite_sequence' });
  for (const table of tables) table.columns = (await db.prepare(`PRAGMA table_info(${quote(table.name)})`).all()).results.map(c => c.name);
  // One read-only batch is one SQLite transaction. No D1 export outage or writes.
  const result = await db.batch([db.prepare(schemaSQL), ...tables.map(table => db.prepare(select(table)))]);
  assert.deepEqual(result[0].results, schema, 'D1 schema changed during capture');
  tables.forEach((table, i) => { table.rows = rows(result[i + 1].results, table); });
  return { schema, tables };
}

export function restoreStatements(snapshot) {
  const statements = snapshot.schema.filter(s => s.type === 'table').map(s => s.sql);
  for (const table of [...snapshot.tables].sort((a, b) => Number(a.name === 'sqlite_sequence') - Number(b.name === 'sqlite_sequence'))) {
    if (table.name === 'sqlite_sequence') statements.push('DELETE FROM sqlite_sequence');
    for (const row of table.rows)
      statements.push(`INSERT INTO ${quote(table.name)} (${table.columns.map(quote).join(',')}) VALUES (${row.join(',')})`);
  }
  statements.push(...snapshot.schema.filter(s => s.type !== 'table').map(s => s.sql));
  return statements;
}

export async function restoreSQLite(snapshot, filename) {
  // Refuse existing paths, even if an earlier attempt was interrupted.
  await (await open(filename, 'wx', 0o600)).close();
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA foreign_keys=OFF; BEGIN');
    for (const sql of restoreStatements(snapshot)) db.exec(sql);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'Restored foreign keys differ');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    db.exec('COMMIT');
  } finally { db.close(); }
  assert.deepEqual(snapshotSQLite(filename), snapshot, 'Restored database differs');
}

export function assertIdle(studio) {
  for (const [name, states] of [['jobs', ['queued', 'running', 'committing', 'paused']], ['library_actions', ['queued', 'running', 'paused']]]) {
    const table = studio.tables.find(t => t.name === name);
    assert.ok(table, `Missing ${name}`);
    const state = table.columns.indexOf('state');
    assert.ok(!table.rows.some(row => states.map(textLiteral).includes(row[state])), 'Finish Studio jobs/actions before backing up');
  }
  const uploads = studio.tables.find(t => t.name === 'uploads'), jobs = studio.tables.find(t => t.name === 'jobs');
  assert.ok(uploads, 'Missing uploads');
  const completed = new Set(jobs.rows.map(row => row[jobs.columns.indexOf('id')]));
  assert.ok(!uploads.rows.some(row => Number(row[uploads.columns.indexOf('expires_at')]) > Date.now()
    && !completed.has(row[uploads.columns.indexOf('id')])), 'Finish or expire multipart uploads before backing up');
}

export const exclusions = { private: ['migration-snapshots/'], protected: ['auth-attempts/'] };
export async function inventory(buckets) {
  const result = [];
  for (const [bucket, binding] of Object.entries(buckets)) {
    let cursor;
    do {
      const page = await binding.list({ limit: 1000, include: ['httpMetadata', 'customMetadata'], ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) {
        if (exclusions[bucket]?.some(prefix => object.key.startsWith(prefix))) continue;
        result.push({ bucket, key: object.key, size: object.size, etag: object.etag,
          uploaded: object.uploaded?.toISOString(), httpMetadata: JSON.parse(JSON.stringify(object.httpMetadata)), customMetadata: object.customMetadata });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return result.sort((a, b) => `${a.bucket}/${a.key}`.localeCompare(`${b.bucket}/${b.key}`, 'en'));
}

export async function streamFile(body, filename) {
  const sha = createHash('sha256'); let size = 0;
  await pipeline(body, new Transform({ transform(chunk, encoding, done) {
    sha.update(chunk); size += chunk.length; done(null, chunk);
  } }), createWriteStream(filename, { flags: 'wx', mode: 0o600 }));
  return { sha256: sha.digest('hex'), size };
}
async function fileHash(filename) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(filename)) sha.update(chunk);
  return sha.digest('hex');
}

// This never writes to source bindings. A changing source produces no manifest.
export async function capture(directory, { databases, buckets, source, progress = () => {} }) {
  await mkdir(directory, { mode: 0o700 });
  await mkdir(resolve(directory, 'objects'), { mode: 0o700 });
  const before = await databases(); assertIdle(before.studio);
  const objects = await inventory(buckets);
  for (const [index, item] of objects.entries()) {
    const object = await buckets[item.bucket].get(item.key, { onlyIf: { etagMatches: item.etag } });
    assert.ok(object?.body, 'An object changed during capture');
    item.file = `objects/${hash(`${item.bucket}\0${item.key}`)}`;
    const bytes = await streamFile(object.body, resolve(directory, item.file));
    assert.equal(bytes.size, item.size, 'Object size changed');
    item.sha256 = bytes.sha256;
    progress(index + 1, objects.length);
  }
  const after = await databases(); assertIdle(after.studio);
  assert.deepEqual(after, before, 'Database changed during capture; retry into a new directory');
  const initial = objects.map(({ file, sha256, ...item }) => item);
  assert.deepEqual(await inventory(buckets), initial, 'Objects changed during capture; retry into a new directory');
  const databaseFiles = {};
  for (const [name, snapshot] of Object.entries(before)) {
    const text = JSON.stringify(snapshot);
    await writeFile(resolve(directory, `${name}.json`), text, { flag: 'wx', mode: 0o600 });
    databaseFiles[name] = { file: `${name}.json`, sha256: hash(text) };
  }
  const manifest = { version: 1, completedAt: new Date().toISOString(), source,
    consistency: 'unchanged application databases and object versions around capture; Studio idle',
    exclusions, databases: databaseFiles, objects };
  await writeFile(resolve(directory, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  return { objects: objects.length, bytes: objects.reduce((n, item) => n + item.size, 0) };
}

export async function verify(directory) {
  const root = await realpath(directory), manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 1);
  // Native EmDash + Time Travel cover the CMS in recurring gap backups.
  assert.deepEqual(Object.keys(manifest.databases).filter(name => name !== 'cms'), ['studio']);
  const paths = new Set();
  for (const item of [...Object.values(manifest.databases), ...manifest.objects]) {
    const path = await realpath(resolve(root, item.file));
    assert.ok(path.startsWith(root + sep) && !paths.has(path), 'Invalid backup file'); paths.add(path);
    assert.equal(await fileHash(path), item.sha256, 'Backup checksum differs');
    if (item.size !== undefined) assert.equal((await stat(path)).size, item.size, 'Backup size differs');
  }
  return manifest;
}

// Restore only to a new local directory, never to Cloudflare or the source.
export async function rehearse(directory, destination) {
  const manifest = await verify(directory);
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  await mkdir(destination, { mode: 0o700 });
  const snapshots = {};
  for (const [name, item] of Object.entries(manifest.databases)) {
    snapshots[name] = JSON.parse(await readFile(resolve(directory, item.file), 'utf8'));
    await restoreSQLite(snapshots[name], resolve(destination, `${name}.sqlite`));
  }
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true,
    script: 'export default {fetch(){return new Response(null,{status:404})}}',
    compatibilityDate: '2026-12-08', host: '127.0.0.1',
    resourcePersistencePath: resolve(destination, 'storage'), r2Buckets: ['cms', 'private', 'public', 'protected'] }));
  try {
    for (const item of manifest.objects) {
      assert.ok(['cms', 'private', 'public', 'protected'].includes(item.bucket));
      const bucket = await mf.getR2Bucket(item.bucket);
      await bucket.put(item.key, await openAsBlob(resolve(directory, item.file)), {
        httpMetadata: { ...item.httpMetadata, ...(item.httpMetadata.cacheExpiry ? { cacheExpiry: new Date(item.httpMetadata.cacheExpiry) } : {}) },
        customMetadata: item.customMetadata });
      const restored = await bucket.get(item.key), sha = createHash('sha256');
      for await (const bytes of restored.body) sha.update(bytes);
      assert.equal(sha.digest('hex'), item.sha256, 'Restored object differs');
      assert.equal(restored.size, item.size);
      assert.deepEqual(JSON.parse(JSON.stringify(restored.httpMetadata)), item.httpMetadata);
      assert.deepEqual(restored.customMetadata, item.customMetadata);
    }
    const report = { objects: manifest.objects.length, bytes: manifest.objects.reduce((n, o) => n + o.size, 0),
      cmsTables: snapshots.cms?.tables.length ?? 0, studioTables: snapshots.studio.tables.length,
      result: 'All application schemas, rows, media bytes and object metadata restored locally' };
    await writeFile(resolve(destination, 'rehearsal.json'), JSON.stringify(report), { mode: 0o600 });
    return report;
  } finally { await mf.dispose(); }
}
