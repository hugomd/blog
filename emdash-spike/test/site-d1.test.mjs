import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Kysely } from 'kysely';
import { createDialect } from 'emdash/db/sqlite';
import { runMigrations } from 'emdash/db';
import { ContentRepository } from 'emdash';
import { applySeed } from 'emdash/seed';
import { getPlatformProxy } from 'wrangler';
import { postSeed, importLegacyPosts as importPosts } from '../scripts/import-posts.mjs';
import { prepareSiteD1, applySiteD1 } from '../scripts/site-d1.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const quote = name => `"${name.replaceAll('"', '""')}"`;

test('site D1 rollout preserves drafts and CMS choices, rejects races, rolls back and safely retries', async () => {
  const work = join(root, '.amp/in/orb-backup/d1-site-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'run-'));
  const baseline = join(directory, 'baseline.sqlite'), migrated = join(directory, 'migrated.sqlite');
  const seed = JSON.parse(await readFile(new URL('../generated/site-seed.json', import.meta.url), 'utf8'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${baseline}` }) });
  try {
    await runMigrations(db);
    await importPosts(db, await postSeed(root));
    const target = await db.selectFrom('ec_posts').selectAll().where('slug', '=', 'the-fast-web').executeTakeFirst();
    await new ContentRepository(db).updateDraftAware('posts', target.id, { data: { title: 'Private changed title', date: '1999-01-02T03:04:05Z' } });
    // A deliberately empty existing menu and a custom timezone must survive.
    await applySeed(db, { version: '1', settings: { timezone: 'Europe/Paris' }, menus: [{ ...seed.menus[0], items: [] }] }, { includeContent: false });
  } finally { await db.destroy(); }
  const plan = JSON.parse(JSON.stringify(await prepareSiteD1(baseline, migrated, seed)));
  assert.equal(plan.report.timestamps.length, 50);
  assert.ok(!plan.report.menus.includes('primary:en'));
  assert.ok(!Object.hasOwn(plan.report.settings, 'timezone'));
  const source = new DatabaseSync(baseline, { readOnly: true });
  const expected = new DatabaseSync(migrated, { readOnly: true });
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ name: 'site-test', compatibility_date: '2026-12-08', d1_databases: [{ binding: 'DB', database_name: 'test', database_id: '00000000-0000-0000-0000-000000000098', remote: false }] }));
  const proxy = await getPlatformProxy({ configPath, persist: false, remoteBindings: false, envFiles: [] });
  const d1 = proxy.env.DB;
  try {
    const schema = source.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const table of schema.filter(item => item.type === 'table')) await d1.prepare(table.sql).run();
    const inserts = [d1.prepare('PRAGMA defer_foreign_keys = ON')];
    for (const table of schema.filter(item => item.type === 'table')) for (const row of source.prepare(`SELECT * FROM ${quote(table.name)}`).all())
      inserts.push(d1.prepare(`INSERT INTO ${quote(table.name)} (${Object.keys(row).map(quote).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).bind(...Object.values(row)));
    await d1.batch(inserts);
    for (const item of schema.filter(item => item.type !== 'table')) await d1.prepare(item.sql).run();
    const before = (await d1.prepare('SELECT * FROM ec_posts ORDER BY id').all()).results;
    const target = before.find(row => row.slug === 'the-fast-web');
    const race = { prepare: sql => d1.prepare(sql), batch: async statements => {
      await d1.prepare("UPDATE ec_posts SET title = 'Concurrent edit' WHERE id = ?").bind(target.id).run();
      return d1.batch(statements);
    } };
    await assert.rejects(applySiteD1(race, plan, { apply: true }), /CHECK constraint/);
    await assert.rejects(applySiteD1(d1, plan), /Stale site plan/);
    await d1.prepare('UPDATE ec_posts SET title = ? WHERE id = ?').bind(target.title, target.id).run();
    const fail = { prepare: sql => d1.prepare(sql), batch: statements => d1.batch([...statements,
      d1.prepare('INSERT INTO hugo_d1_site_runs (id) VALUES (?)').bind(plan.id)]) };
    await assert.rejects(applySiteD1(fail, plan, { apply: true }), /UNIQUE constraint/);
    assert.deepEqual((await d1.prepare('SELECT * FROM ec_posts ORDER BY id').all()).results, before);
    assert.equal(await d1.prepare("SELECT name FROM sqlite_schema WHERE name = 'hugo_d1_site_runs'").first(), null);
    const started = Date.now() - 1000;
    assert.equal((await applySiteD1(d1, plan, { apply: true })).status, 'applied');
    const finished = Date.now();
    for (const { name } of expected.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
      const order = expected.prepare(`PRAGMA table_info(${quote(name)})`).all().map(c => quote(c.name)).join(',');
      const query = `SELECT * FROM ${quote(name)} ORDER BY ${order}`;
      const actual = (await d1.prepare(query).all()).results;
      const planned = expected.prepare(query).all().map(row => ({ ...row }));
      if (name === '_emdash_widget_areas') {
        const oldIds = new Set(source.prepare(`SELECT id FROM ${quote(name)}`).all().map(row => row.id));
        for (const row of actual.filter(row => !oldIds.has(row.id))) {
          const timestamp = Date.parse(`${row.created_at.replace(' ', 'T')}Z`);
          assert.ok(timestamp >= started && timestamp <= finished, 'New widget areas use D1 apply time');
          row.created_at = planned.find(p => p.id === row.id).created_at;
        }
      }
      assert.deepEqual(actual, planned, name);
    }
    for (const row of (await d1.prepare('SELECT * FROM ec_posts ORDER BY id').all()).results) {
      const previous = before.find(p => p.id === row.id);
      assert.equal(row.published_at, new Date(previous.date).toISOString());
      assert.equal(row.version, previous.version + 1);
      assert.deepEqual({ ...row, published_at: previous.published_at, version: previous.version }, previous);
    }
    assert.deepEqual((await d1.prepare('PRAGMA foreign_key_check').all()).results, []);
    await d1.prepare("UPDATE ec_posts SET published_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").bind(target.id).run();
    assert.equal((await applySiteD1(d1, plan, { apply: true })).status, 'already-applied');
    assert.equal((await d1.prepare('SELECT published_at FROM ec_posts WHERE id = ?').bind(target.id).first()).published_at, '2020-01-01T00:00:00.000Z');
  } finally { source.close(); expected.close(); await proxy.dispose(); }
});
