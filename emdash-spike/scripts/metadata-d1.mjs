import { readFile, writeFile, open } from 'node:fs/promises';
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Kysely } from 'kysely';
import { createDialect } from 'emdash/db/sqlite';
import { migrateMetadata } from './migrate-metadata.mjs';
import { finalizeMetadata } from './finalize-metadata.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote = name => `"${name.replaceAll('"', '""')}"`;
const tables = ['ec_posts', 'revisions', 'media', '_emdash_collections', '_emdash_fields',
  '_emdash_taxonomy_defs', '_emdash_taxonomy_def_groups', '_emdash_revision_prune_queue',
  'taxonomies', 'content_taxonomies', 'hugo_metadata_migrations',
  '_emdash_media_usage_activation', '_emdash_media_usage_index_status',
  'hugo_imports', 'hugo_publication_migrations', '_emdash_seo', '_emdash_redirects', '_emdash_redirect_state', '_emdash_redirect_write_lock',
  '_emdash_redirect_artifacts', '_emdash_redirect_generation_artifacts'];
const writable = new Set(tables.filter(name => !['media', '_emdash_media_usage_activation'].includes(name)));

// Read guards use SQLite's own canonical JSON, not JS numeric/string coercion.
// They run again inside the same D1 batch as the writes, closing the check/write
// race. The operator must still freeze all writers for backup and verification.
function checksFor(database) {
  const checks = [];
  for (const table of tables) {
    const schemaSQL = 'SELECT json_group_array(json_array(type,name,sql)) AS value FROM (SELECT type,name,sql FROM sqlite_schema WHERE tbl_name = ? ORDER BY type,name)';
    checks.push({ label: `${table} schema`, sql: schemaSQL, parameters: [table], value: database.prepare(schemaSQL).get(table).value });
    const columns = database.prepare(`PRAGMA table_info(${quote(table)})`).all().map(column => quote(column.name));
    if (!columns.length) continue;
    const sql = `SELECT json_group_array(json_array(${columns.join(',')})) AS value FROM (SELECT * FROM ${quote(table)} ORDER BY ${columns.join(',')})`;
    checks.push({ label: table, sql, parameters: [], value: database.prepare(sql).get().value });
  }
  return checks;
}

// Produce a reviewed, parameterized patch by executing the existing migrator on
// a NEW local copy. This keeps EmDash's schema/revision logic in one place.
export async function prepareMetadataD1(source, working, mediaReport, { finalize = false } = {}) {
  const handle = await open(working, 'wx', 0o600);
  await handle.close();
  const original = new DatabaseSync(source, { readOnly: true });
  try { await backup(original, working); } finally { original.close(); }
  const local = new DatabaseSync(working, { readOnly: true });
  let checks, postIndexes;
  try {
    checks = checksFor(local);
    postIndexes = new Set(local.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'ec_posts'").all().map(row => row.name));
  } finally { local.close(); }
  const statements = [];
  const unexpected = [];
  const db = new Kysely({ dialect: createDialect({ url: `file:${resolve(working)}` }), log(event) {
    if (event.level !== 'query') { unexpected.push('Failed local query'); return; }
    const { parameters } = event.query;
    const sql = event.query.sql.trim();
    if (event.query.query.kind === 'SelectQueryNode' || /^(select|pragma|begin|commit|savepoint|release)\b/i.test(sql)) return;
    const target = /^(?:insert into|update|delete from|create table(?: if not exists)?|alter table) "([^"]+)"/i.exec(sql)?.[1];
    const droppedIndex = /^drop index(?: if exists)? "([^"]+)"/i.exec(sql)?.[1];
    if (!writable.has(target) && !(finalize && postIndexes.has(droppedIndex))) unexpected.push(`Unapproved metadata write: ${sql.split('\n')[0].slice(0, 120)}`);
    statements.push({ sql, parameters: [...parameters] });
  } });
  let report;
  try { report = await (finalize ? finalizeMetadata : migrateMetadata)(db, { mediaReport, apply: true }); }
  finally { await db.destroy(); }
  if (unexpected.length) throw Error(unexpected.join('; '));
  const plan = { version: 1, ...(finalize ? { kind: 'finalize-metadata' } : {}), report, checks, statements };
  // Keep the small-site migration one atomic batch. Fail rather than silently
  // chunking a larger migration into partially committed writes.
  for (const item of [...checks, ...statements]) {
    if (Buffer.byteLength(item.sql) > 99_000 || item.parameters.length > 99) throw Error('D1 statement limit exceeded');
    for (const value of [...item.parameters, ...(item.value === undefined ? [] : [item.value])]) {
      if (!(value === null || typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value)))) throw Error('Unsupported D1 parameter type');
      if (typeof value === 'string' && Buffer.byteLength(value) > 1_900_000) throw Error('D1 value limit exceeded; stop and review migration size');
    }
  }
  return { ...plan, id: digest(plan) };
}

// Accepts a D1 binding (including Wrangler's local workerd proxy). No public
// migration endpoint, no transaction-control SQL, no fallback to separate writes.
export async function applyMetadataD1(db, plan, { apply = false } = {}) {
  const { id, ...payload } = plan;
  if (plan.version !== 1 || id !== digest(payload)) throw Error('Invalid metadata plan checksum');
  const receiptTable = await db.prepare("SELECT name FROM sqlite_schema WHERE name = 'hugo_d1_metadata_runs'").first();
  if (receiptTable && await db.prepare('SELECT id FROM hugo_d1_metadata_runs WHERE id = ?').bind(id).first()) {
    return { status: 'already-applied', id };
  }
  for (const check of plan.checks) {
    const row = await db.prepare(check.sql).bind(...check.parameters).first();
    if (row?.value !== check.value) throw Error(`Stale metadata plan: ${check.label}`);
  }
  if (!apply) return { status: 'ready', id, statements: plan.statements.length, changed: plan.report.entries.filter(entry => entry.changed).length };
  if (!plan.report.entries.some(entry => entry.changed) && !plan.report.schema.length) return { status: 'unchanged', id };
  const batch = [db.prepare('CREATE TABLE hugo_metadata_guard (ok INTEGER NOT NULL CHECK (ok = 1))')];
  for (const check of plan.checks) {
    batch.push(db.prepare(`INSERT INTO hugo_metadata_guard SELECT CASE WHEN (${check.sql}) IS ? THEN 1 ELSE 0 END`)
      .bind(...check.parameters, check.value));
  }
  for (const statement of plan.statements) batch.push(db.prepare(statement.sql).bind(...statement.parameters));
  batch.push(db.prepare('CREATE TABLE IF NOT EXISTS hugo_d1_metadata_runs (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'));
  batch.push(db.prepare('INSERT INTO hugo_d1_metadata_runs (id) VALUES (?)').bind(id));
  batch.push(db.prepare('DROP TABLE hugo_metadata_guard'));
  await db.batch(batch);
  return { status: 'applied', id, statements: plan.statements.length };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [command, ...args] = process.argv.slice(2);
  if (['prepare', 'prepare-finalize'].includes(command) && args.length === 4) {
    const [source, working, manifest, output] = args;
    const plan = await prepareMetadataD1(source, working, JSON.parse(await readFile(manifest, 'utf8')), { finalize: command === 'prepare-finalize' });
    await writeFile(output, JSON.stringify(plan), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ id: plan.id, changed: plan.report.entries.filter(entry => entry.changed).length, statements: plan.statements.length }));
  } else if (command === 'check' || command === 'apply') {
    if (args.length !== 2) throw Error('Usage: metadata-d1.mjs check|apply <plan.json> <migration-config.json>');
    const [filename, configPath] = args;
    // A dedicated binding-only config avoids loading the CMS, R2 or renderer.
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    if (config.account_id !== '70ad80d093fce03f33c77a4b3505107b' || config.d1_databases?.length !== 1
      || config.d1_databases[0].binding !== 'DB' || config.d1_databases[0].database_id !== 'b8279146-0799-48b3-ab5c-d468a7174b49'
      || config.d1_databases[0].remote !== true || config.main || config.r2_buckets || config.services) throw Error('Expected binding-only beta D1 migration config');
    const plan = JSON.parse(await readFile(filename, 'utf8'));
    const { getPlatformProxy } = await import('wrangler');
    const proxy = await getPlatformProxy({ configPath, persist: false, envFiles: [], remoteBindings: true });
    try { console.log(JSON.stringify(await applyMetadataD1(proxy.env.DB, plan, { apply: command === 'apply' }))); }
    finally { await proxy.dispose(); }
  } else {
    throw Error('Usage: metadata-d1.mjs prepare|prepare-finalize <baseline.sqlite> <new-working.sqlite> <media-report.json> <new-plan.json> | check|apply <plan.json> <migration-config.json>');
  }
}
