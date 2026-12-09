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
import { LocalStorage } from 'emdash/storage/local';
import { getPlatformProxy } from 'wrangler';
import { postSeed, importLegacyPosts as importPosts } from '../scripts/import-posts.mjs';
import { imageReferences, importImage } from '../scripts/import-blog-media.mjs';
import { prepareMetadataD1, applyMetadataD1 } from '../scripts/metadata-d1.mjs';
import { metadataFields } from '../src/embeds/metadata.mjs';
import { migrateMetadata } from '../scripts/migrate-metadata.mjs';
import { migrateSite } from '../scripts/migrate-site.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const quote = name => `"${name.replaceAll('"', '""')}"`;

for (const finalize of [false, true]) test(`D1 metadata ${finalize ? 'cleanup' : 'expansion'} rejects races, rolls back failure and acknowledges retries`, async () => {
  const work = join(root, '.amp/in/orb-backup/d1-metadata-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'run-'));
  const baseline = join(directory, 'baseline.sqlite'), migrated = join(directory, 'migrated.sqlite');
  const db = new Kysely({ dialect: createDialect({ url: `file:${baseline}` }) });
  const mediaReport = { imported: [] };
  try {
    await runMigrations(db);
    const seed = await postSeed(root);
    seed.collections[0].fields = seed.collections[0].fields.filter(field => !metadataFields.some(native => native.slug === field.slug));
    await importPosts(db, seed);
    const storage = new LocalStorage({ directory: join(directory, 'objects'), baseUrl: '/media' });
    for (const post of seed.content.posts.filter(post => post.data.legacy_metadata.cover)) {
      const reference = imageReferences({ path: post.data.source_key, metadata: post.data.legacy_metadata }, '')[0];
      const relative = decodeURIComponent(new URL(reference.url).pathname.slice(1));
      const bytes = await readFile(join(root, 'content', relative)).catch(() => readFile(join(root, 'static', relative)));
      const { item } = await importImage(db, storage, reference, bytes);
      mediaReport.imported.push({ source: reference.url, contentHash: item.contentHash });
    }
    const target = await db.selectFrom('ec_posts').selectAll().where('slug', '=', 'the-fast-web').executeTakeFirst();
    await new ContentRepository(db).updateDraftAware('posts', target.id, { data: { title: 'Private changed title',
      legacy_metadata: { ...JSON.parse(target.legacy_metadata), sequence: 89 } } });
    await db.schema.createTable('unrelated_likes').addColumn('count', 'integer').execute();
    await db.insertInto('unrelated_likes').values({ count: 37 }).execute();
    if (finalize) {
      await migrateMetadata(db, { apply: true, mediaReport });
      await migrateSite(db, JSON.parse(await readFile(new URL('../generated/site-seed.json', import.meta.url))), { apply: true });
    }
  } finally { await db.destroy(); }

  const plan = JSON.parse(JSON.stringify(await prepareMetadataD1(baseline, migrated, mediaReport, { finalize })));
  assert.equal(plan.report.entries.filter(entry => entry.changed).length, 50);
  assert.ok(plan.statements.some(statement => statement.parameters.some(value => typeof value === 'string' && value.length > 100_000)), 'Exercise large revision snapshots as bound values');
  const source = new DatabaseSync(baseline, { readOnly: true });
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ name: 'metadata-test', compatibility_date: '2026-11-25', d1_databases: [{ binding: 'DB', database_name: 'test', database_id: '00000000-0000-0000-0000-000000000099', remote: false }] }));
  const proxy = await getPlatformProxy({ configPath, persist: false, remoteBindings: false, envFiles: [] });
  const d1 = proxy.env.DB;
  try {
    // Bootstrap disposable D1 only. This is test-fixture loading, not a remote
    // database restore utility; production receives just plan.statements.
    const schema = source.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const table of schema.filter(item => item.type === 'table')) await d1.prepare(table.sql).run();
    const inserts = [d1.prepare('PRAGMA defer_foreign_keys = ON')];
    for (const table of schema.filter(item => item.type === 'table')) {
      for (const row of source.prepare(`SELECT * FROM ${quote(table.name)}`).all()) {
        inserts.push(d1.prepare(`INSERT INTO ${quote(table.name)} (${Object.keys(row).map(quote).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).bind(...Object.values(row)));
      }
    }
    await d1.batch(inserts);
    for (const item of schema.filter(item => item.type !== 'table')) await d1.prepare(item.sql).run();
    assert.equal((await applyMetadataD1(d1, plan)).status, 'ready');
    const before = await d1.prepare('SELECT * FROM ec_posts ORDER BY id').all();

    // A mutation between the read-only preflight and batch must fail its in-batch
    // CHECK, not merely produce an UPDATE that silently matches zero rows.
    const race = { prepare: sql => d1.prepare(sql), batch: async statements => {
      await d1.prepare("UPDATE ec_posts SET title = 'Concurrent owner edit' WHERE slug = 'the-fast-web'").run();
      return d1.batch(statements);
    } };
    await assert.rejects(applyMetadataD1(race, plan, { apply: true }), /CHECK constraint/);
    assert.equal(await d1.prepare("SELECT name FROM sqlite_schema WHERE name = 'hugo_metadata_guard'").first(), null);
    await assert.rejects(applyMetadataD1(d1, plan), /Stale metadata plan/);
    const original = before.results.find(row => row.slug === 'the-fast-web');
    await d1.prepare('UPDATE ec_posts SET title = ? WHERE id = ?').bind(original.title, original.id).run();

    // A duplicate receipt fails at execution after all schema/data writes,
    // rather than failing to compile a statement before the batch begins.
    const fail = { prepare: sql => d1.prepare(sql), batch: statements => d1.batch([...statements,
      d1.prepare('INSERT INTO hugo_d1_metadata_runs (id) VALUES (?)').bind(plan.id)]) };
    await assert.rejects(applyMetadataD1(fail, plan, { apply: true }), /UNIQUE constraint/);
    assert.deepEqual((await d1.prepare('SELECT * FROM ec_posts ORDER BY id').all()).results, before.results);
    assert.equal(await d1.prepare("SELECT name FROM sqlite_schema WHERE name = 'hugo_d1_metadata_runs'").first(), null);
    assert.equal((await applyMetadataD1(d1, plan)).status, 'ready');

    const appliedAfter = Date.now() - 1000; // SQLite timestamps have second precision.
    assert.equal((await applyMetadataD1(d1, plan, { apply: true })).status, 'applied');
    const appliedBefore = Date.now();
    const expected = new DatabaseSync(migrated, { readOnly: true });
    try {
      for (const { name } of expected.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
        const order = expected.prepare(`PRAGMA table_info(${quote(name)})`).all().map(column => quote(column.name)).join(',');
        const query = `SELECT * FROM ${quote(name)} ORDER BY ${order}`;
        const actualRows = (await d1.prepare(query).all()).results.map(row => ({ ...row }));
        const expectedRows = expected.prepare(query).all().map(row => ({ ...row }));
        // New revisions and schema definitions use a database-clock default.
        // Existing dates stay byte-identical; new ones reflect the D1 apply.
        if (['revisions', '_emdash_fields', '_emdash_taxonomy_defs', '_emdash_taxonomy_def_groups', '_emdash_seo'].includes(name)) {
          const key = name === '_emdash_seo' ? 'content_id' : 'id';
          const oldIds = new Set(source.prepare(`SELECT ${key} FROM ${quote(name)}`).all().map(row => row[key]));
          for (const row of actualRows.filter(row => !oldIds.has(row[key]))) {
            for (const field of name === '_emdash_seo' ? ['created_at', 'updated_at'] : ['created_at']) {
              const timestamp = Date.parse(`${row[field].replace(' ', 'T')}Z`);
              assert.ok(timestamp >= appliedAfter && timestamp <= appliedBefore, `${name}: new ${field} uses apply time`);
              row[field] = expectedRows.find(expectedRow => expectedRow[key] === row[key])?.[field];
            }
          }
        }
        assert.deepEqual(actualRows, expectedRows, name);
      }
    } finally { expected.close(); }
    assert.deepEqual((await d1.prepare('PRAGMA foreign_key_check').all()).results, []);
    // Retry after a lost response must not replay a migration over later edits.
    await d1.prepare('UPDATE ec_posts SET toc = 0 WHERE id = ?').bind(original.id).run();
    assert.equal((await applyMetadataD1(d1, plan, { apply: true })).status, 'already-applied');
    assert.equal((await d1.prepare('SELECT toc FROM ec_posts WHERE id = ?').bind(original.id).first()).toc, 0);
    console.log(`D1: ${plan.statements.length} scoped statements in one atomic batch; all application data matches the SQLite rehearsal (new database-clock dates checked against apply time).`);
  } finally { source.close(); await proxy.dispose(); }
});
