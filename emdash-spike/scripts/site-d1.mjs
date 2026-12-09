import { readFile, writeFile, open } from 'node:fs/promises';
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Kysely } from 'kysely';
import { createDialect } from 'emdash/db/sqlite';
import { migrateSite } from './migrate-site.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote = name => `"${name.replaceAll('"', '""')}"`;
const tables = ['ec_posts', '_emdash_collections', '_emdash_fields', 'options',
  '_emdash_menus', '_emdash_menu_items', '_emdash_widget_areas', '_emdash_widgets', 'hugo_publication_migrations',
  '_emdash_media_usage_index_status'];

// Rehearse the existing local migrator on a new copy and capture only its site
// writes. Remote D1 receives one guarded batch, never a SQLite file or reimport.
export async function prepareSiteD1(source, working, seed) {
  await (await open(working, 'wx', 0o600)).close();
  const original = new DatabaseSync(source, { readOnly: true });
  const checks = [];
  try {
    await backup(original, working);
    for (const table of tables) {
      const schema = 'SELECT json_group_array(json_array(type,name,sql)) AS value FROM (SELECT type,name,sql FROM sqlite_schema WHERE tbl_name = ? ORDER BY type,name)';
      checks.push({ label: `${table} schema`, sql: schema, parameters: [table], value: original.prepare(schema).get(table).value });
      const columns = original.prepare(`PRAGMA table_info(${quote(table)})`).all().map(c => quote(c.name));
      if (!columns.length) continue;
      const sql = `SELECT json_group_array(json_array(${columns.join(',')})) AS value FROM (SELECT * FROM ${quote(table)} ORDER BY ${columns.join(',')})`;
      checks.push({ label: table, sql, parameters: [], value: original.prepare(sql).get().value });
    }
  } finally { original.close(); }
  const statements = [], unexpected = [];
  const db = new Kysely({ dialect: createDialect({ url: `file:${resolve(working)}` }), log(event) {
    if (event.level !== 'query') { unexpected.push('Failed local query'); return; }
    const sql = event.query.sql.trim();
    if (event.query.query.kind === 'SelectQueryNode' || /^(select|pragma|begin|commit|savepoint|release)\b/i.test(sql)) return;
    const target = /^(?:insert into|update|create table(?: if not exists)?|delete from) "([^"]+)"/i.exec(sql)?.[1];
    if (!tables.includes(target)) unexpected.push(`Unapproved site write: ${sql.slice(0, 120)}`);
    statements.push({ sql, parameters: [...event.query.parameters] });
  } });
  let report;
  try { report = await migrateSite(db, seed, { apply: true }); } finally { await db.destroy(); }
  if (unexpected.length) throw Error(unexpected.join('; '));
  const plan = { version: 1, report, checks, statements };
  for (const item of [...checks, ...statements]) {
    if (Buffer.byteLength(item.sql) > 99_000 || item.parameters.length > 99) throw Error('D1 statement limit exceeded');
    for (const value of [...item.parameters, ...(item.value === undefined ? [] : [item.value])]) {
      if (!(value === null || typeof value === 'string' || typeof value === 'number' && Number.isSafeInteger(value))) throw Error('Unsupported D1 parameter');
      if (typeof value === 'string' && Buffer.byteLength(value) > 1_900_000) throw Error('D1 value limit exceeded');
    }
  }
  return { ...plan, id: digest(plan) };
}

export async function applySiteD1(db, plan, { apply = false } = {}) {
  const { id, ...payload } = plan;
  if (plan.version !== 1 || id !== digest(payload)) throw Error('Invalid site plan checksum');
  const receipt = await db.prepare("SELECT name FROM sqlite_schema WHERE name = 'hugo_d1_site_runs'").first();
  if (receipt && await db.prepare('SELECT id FROM hugo_d1_site_runs WHERE id = ?').bind(id).first()) return { status: 'already-applied', id };
  for (const check of plan.checks) {
    if ((await db.prepare(check.sql).bind(...check.parameters).first())?.value !== check.value) throw Error(`Stale site plan: ${check.label}`);
  }
  if (!apply) return { status: 'ready', id, statements: plan.statements.length, timestamps: plan.report.timestamps.length };
  const batch = [db.prepare('CREATE TABLE hugo_site_guard (ok INTEGER NOT NULL CHECK (ok = 1))')];
  for (const check of plan.checks) batch.push(db.prepare(`INSERT INTO hugo_site_guard SELECT CASE WHEN (${check.sql}) IS ? THEN 1 ELSE 0 END`).bind(...check.parameters, check.value));
  for (const statement of plan.statements) batch.push(db.prepare(statement.sql).bind(...statement.parameters));
  batch.push(db.prepare('CREATE TABLE IF NOT EXISTS hugo_d1_site_runs (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'));
  batch.push(db.prepare('INSERT INTO hugo_d1_site_runs (id) VALUES (?)').bind(id));
  batch.push(db.prepare('DROP TABLE hugo_site_guard'));
  await db.batch(batch);
  return { status: 'applied', id, statements: plan.statements.length };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'prepare' && args.length === 3) {
    const seed = JSON.parse(await readFile(new URL('../generated/site-seed.json', import.meta.url), 'utf8'));
    const plan = await prepareSiteD1(args[0], args[1], seed);
    await writeFile(args[2], JSON.stringify(plan), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ id: plan.id, timestamps: plan.report.timestamps.length, statements: plan.statements.length }));
  } else if (['check', 'apply'].includes(command) && args.length === 2) {
    const [filename, configPath] = args;
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    if (config.account_id !== '70ad80d093fce03f33c77a4b3505107b' || config.d1_databases?.length !== 1
      || config.d1_databases[0].binding !== 'DB' || config.d1_databases[0].database_id !== 'b8279146-0799-48b3-ab5c-d468a7174b49'
      || config.d1_databases[0].remote !== true || config.main || config.r2_buckets || config.services) throw Error('Expected binding-only beta D1 migration config');
    const { getPlatformProxy } = await import('wrangler');
    const proxy = await getPlatformProxy({ configPath, persist: false, envFiles: [], remoteBindings: true });
    try { console.log(JSON.stringify(await applySiteD1(proxy.env.DB, JSON.parse(await readFile(filename, 'utf8')), { apply: command === 'apply' }))); }
    finally { await proxy.dispose(); }
  } else throw Error('Usage: site-d1.mjs prepare <baseline.sqlite> <new-working.sqlite> <new-plan.json> | check|apply <plan.json> <migration-config.json>');
}
