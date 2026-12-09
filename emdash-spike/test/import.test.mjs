import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { Kysely, sql } from 'kysely';
import { createDialect } from 'emdash/db/sqlite';
import { runMigrations } from 'emdash/db';
import { ContentRepository, MediaRepository, RevisionRepository, handleRevisionRestore } from 'emdash';
import { LocalStorage } from 'emdash/storage/local';
import sharp from 'sharp';
import { postSeed, importLegacyPosts as importPosts, importPosts as importNativePosts } from '../scripts/import-posts.mjs';
import { imageReferences, importImage } from '../scripts/import-blog-media.mjs';
import { migrateMetadata } from '../scripts/migrate-metadata.mjs';
import { metadataFields, projectMetadata, receiptKey } from '../src/embeds/metadata.mjs';
import { migrateSite } from '../scripts/migrate-site.mjs';
import { publication } from '../src/publication.mjs';
import { finalizeMetadata, legacyFields } from '../scripts/finalize-metadata.mjs';
import { postImports } from '../src/imports.mjs';
import { importPages } from '../scripts/import-pages.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('public pages retain source and nested URLs; retries preserve edits, renames and unpublication', async () => {
  const work = join(root, '.amp/in/orb-backup/emdash-import-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'pages-'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${join(directory, 'pages.sqlite')}` }) });
  try {
    await runMigrations(db);
    assert.deepEqual(await importPages(db), { created: 6, skipped: 0 });
    const repo = new ContentRepository(db);
    const rows = await db.selectFrom('ec_pages').selectAll().execute();
    assert.deepEqual(rows.map(row => row.slug).sort(), ['about', 'friends', 'now', 'previously/april-2020', 'previously/may-2021', 'reading']);
    for (const row of rows) {
      const source = await readFile(join(root, `content/${row.slug}.md`), 'utf8');
      assert.equal(JSON.parse(row.content)[0].source, source.replace(/^---\r?\n[^]*?\r?\n---\r?\n/, ''));
    }
    const about = rows.find(row => row.slug === 'about');
    await repo.updateDraftAware('pages', about.id, { data: { title: 'Unpublished title', content: [{ _type: 'hugoMarkdown', source: 'Private edit' }] } });
    await repo.update('pages', about.id, { slug: 'about-hugo' });
    await repo.unpublish('pages', rows.find(row => row.slug === 'friends').id);
    await repo.delete('pages', rows.find(row => row.slug === 'reading').id);
    const before = await db.selectFrom('ec_pages').selectAll().execute();
    const revisions = await db.selectFrom('revisions').selectAll().execute();
    assert.deepEqual(await importPages(db), { created: 0, skipped: 6 });
    assert.deepEqual(await db.selectFrom('ec_pages').selectAll().execute(), before);
    assert.deepEqual(await db.selectFrom('revisions').selectAll().execute(), revisions);
    assert.equal(before.find(row => row.id === about.id).title, 'About me');
  } finally { await db.destroy(); }
});

test('publication dates preserve original offset days, then follow native edits and site timezone', () => {
  const original = '2022-01-01T23:30:00-05:00';
  const data = { publishedAt: new Date('2022-01-02T04:30:00Z'), date: '1999-01-01T00:00:00Z', legacy_metadata: { date: original } };
  assert.deepEqual(publication(data), { iso: '2022-01-02T04:30:00.000Z', label: 'Sat Jan 1 2022' });
  assert.equal(publication({ publishedAt: '2021-12-31T13:30:00Z', legacy_metadata: { date: '2022-01-01T00:30:00+11:00' } }).label, 'Sat Jan 1 2022');
  const edited = { ...data, publishedAt: '2022-01-02T14:30:00Z' };
  assert.equal(publication(edited).label, 'Mon Jan 3 2022');
  assert.equal(publication(edited, 'en', 'UTC').label, 'Sun Jan 2 2022');
  assert.equal(publication(edited, 'fr').label, 'lun. 3 janv. 2022');
});

test('site migration backdates without publishing drafts, rolls back, and preserves CMS edits on retry', async () => {
  const work = join(root, '.amp/in/orb-backup/emdash-import-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'site-'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${join(directory, 'source.sqlite')}` }) });
  try {
    await runMigrations(db);
    await importPosts(db, await postSeed(root));
    const seed = JSON.parse(await readFile(join(root, 'emdash-spike/generated/site-seed.json'), 'utf8'));
    const content = new ContentRepository(db);
    const initial = await db.selectFrom('ec_posts').selectAll().execute();
    const target = initial.find(row => row.slug === 'the-fast-web');
    await content.updateDraftAware('posts', target.id, { data: { title: 'PRIVATE TITLE', content: [{ _type: 'hugoMarkdown', source: 'PRIVATE PROSE' }] } });
    const edited = initial.find(row => row.slug === 'emails');
    await content.update('posts', edited.id, { data: { date: '2001-02-03T04:05:06+11:00' } });
    await content.unpublish('posts', initial.find(row => row.slug === 'no-posts-in-2023').id);
    await content.delete('posts', initial.find(row => row.slug === 'blocking').id);
    const before = await db.selectFrom('ec_posts').selectAll().execute();
    const history = await db.selectFrom('revisions').selectAll().execute();
    const dry = await migrateSite(db, seed);
    assert.equal(dry.timestamps.length, 50);
    assert.equal(dry.timestamps.find(row => row.id === edited.id).after, '2001-02-02T17:05:06.000Z');
    assert.deepEqual(await db.selectFrom('ec_posts').selectAll().execute(), before);
    assert.equal((await db.introspection.getTables()).some(t => t.name === 'hugo_publication_migrations'), false);
    await sql`CREATE TRIGGER site_failure BEFORE INSERT ON _emdash_widget_areas BEGIN SELECT RAISE(ABORT, 'site interruption'); END`.execute(db);
    await assert.rejects(migrateSite(db, seed, { apply: true }), /site interruption/);
    assert.deepEqual(await db.selectFrom('ec_posts').selectAll().execute(), before);
    assert.deepEqual(await db.selectFrom('_emdash_menus').selectAll().execute(), []);
    assert.equal((await db.introspection.getTables()).some(t => t.name === 'hugo_publication_migrations'), false);
    await sql`DROP TRIGGER site_failure`.execute(db);
    await migrateSite(db, seed, { apply: true });
    const after = await db.selectFrom('ec_posts').selectAll().execute();
    for (const previous of before) {
      const current = after.find(row => row.id === previous.id);
      assert.deepEqual({ ...current }, { ...previous, published_at: new Date(previous.date).toISOString(), version: previous.version + 1 });
      if (previous.id !== edited.id) {
        const day = JSON.parse(previous.legacy_metadata).date.slice(0, 10);
        const expected = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).replaceAll(',', '');
        assert.equal(publication({ publishedAt: current.published_at, legacy_metadata: JSON.parse(current.legacy_metadata) }).label, expected, previous.slug);
      }
    }
    assert.deepEqual(await db.selectFrom('revisions').selectAll().execute(), history);
    // Deliberate native edits and intentional empty menus/areas must survive.
    await content.update('posts', target.id, { publishedAt: '2009-08-07T06:05:04.000Z' });
    await db.deleteFrom('_emdash_menu_items').execute();
    await db.insertInto('_emdash_widgets').values({ id: 'owner-widget', area_id: (await db.selectFrom('_emdash_widget_areas').select('id').executeTakeFirst()).id,
      type: 'content', title: 'Owner widget', content: '[]', sort_order: 0 }).execute();
    const retried = await migrateSite(db, seed, { apply: true });
    assert.deepEqual(retried.timestamps, []);
    assert.deepEqual(retried.menus, []);
    assert.deepEqual(retried.widgetAreas, []);
    assert.equal((await content.findById('posts', target.id)).publishedAt, '2009-08-07T06:05:04.000Z');
    assert.deepEqual(await db.selectFrom('_emdash_menu_items').selectAll().execute(), []);
    assert.equal((await db.selectFrom('_emdash_widgets').selectAll().execute()).length, 1);
  } finally { await db.destroy(); }
});

async function assignedTags(db, entryId) {
  const terms = await db.selectFrom('ec_posts')
    .innerJoin('content_taxonomies', 'content_taxonomies.entry_id', 'ec_posts.translation_group')
    .innerJoin('taxonomies', 'taxonomies.translation_group', 'content_taxonomies.taxonomy_id')
    .where('ec_posts.id', '=', entryId).where('content_taxonomies.collection', '=', 'posts')
    .where('taxonomies.name', '=', 'tag').where('taxonomies.locale', '=', 'en')
    .select('taxonomies.label').execute();
  return terms.map(term => term.label).sort();
}

test('native metadata backfill preserves both heads, history, clears and restore compatibility, and rolls back atomically', async () => {
  const work = join(root, '.amp/in/orb-backup/emdash-import-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'metadata-'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${join(directory, 'source.sqlite')}` }) });
  const storage = new LocalStorage({ directory: join(directory, 'objects'), baseUrl: '/media' });
  try {
    await runMigrations(db);
    const seed = await postSeed(root);
    seed.collections[0].fields = seed.collections[0].fields.filter(field => !metadataFields.some(native => native.slug === field.slug));
    await importPosts(db, seed);
    const mediaReport = { imported: [] };
    for (const post of seed.content.posts.filter(post => post.data.legacy_metadata.cover)) {
      const reference = imageReferences({ path: post.data.source_key, metadata: post.data.legacy_metadata }, '')[0];
      const relative = decodeURIComponent(new URL(reference.url).pathname.slice(1));
      const bytes = await readFile(join(root, 'content', relative)).catch(() => readFile(join(root, 'static', relative)));
      const { item } = await importImage(db, storage, reference, bytes);
      mediaReport.imported.push({ source: reference.url, contentHash: item.contentHash });
    }
    const content = new ContentRepository(db), revisions = new RevisionRepository(db);
    const initial = await db.selectFrom('ec_posts').selectAll().execute();
    const target = initial.find(row => row.slug === 'the-fast-web');
    const oldRevision = await revisions.findById(target.live_revision_id);
    await content.updateDraftAware('posts', target.id, { data: { title: 'Unpublished title', content: [{ _type: 'hugoMarkdown', source: 'UNPUBLISHED PROSE' }],
      legacy_metadata: { ...JSON.parse(target.legacy_metadata), sequence: 97, coverCaption: '*Private caption*' } } });
    const renamed = initial.find(row => row.slug === 'no-posts-in-2023');
    await content.update('posts', renamed.id, { slug: 'owner-renamed-cover', data: { description: 'Owner description' } });
    const unpublished = initial.find(row => row.slug === 'emails');
    await content.unpublish('posts', unpublished.id);
    const trashed = initial.find(row => row.slug === 'blocking');
    await content.delete('posts', trashed.id);
    const before = await db.selectFrom('ec_posts').selectAll().execute();
    const history = await db.selectFrom('revisions').selectAll().execute();
    const dry = await migrateMetadata(db, { mediaReport });
    assert.deepEqual(dry.schema, metadataFields.map(field => field.slug));
    assert.deepEqual(dry.conflicts, []);
    assert.equal(dry.entries.length, 50);
    assert.equal(dry.entries.flatMap(entry => entry.tags).length, 57);
    assert.deepEqual(await db.selectFrom('ec_posts').selectAll().execute(), before);
    await assert.rejects(migrateMetadata(db, { apply: true, mediaReport: { imported: [] } }), /Missing ready cover media/);

    // Abort after schema/term creation and some head writes: everything rolls
    // back, including ALTER TABLE and inserted revisions. No partial recovery.
    await sql`CREATE TRIGGER metadata_failure BEFORE UPDATE ON ec_posts WHEN NEW.id = ${sql.lit(target.id)} BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END`.execute(db);
    await assert.rejects(migrateMetadata(db, { mediaReport, apply: true }), /simulated interruption/);
    assert.deepEqual(await db.selectFrom('ec_posts').selectAll().execute(), before);
    assert.deepEqual(await db.selectFrom('revisions').selectAll().execute(), history);
    await sql`DROP TRIGGER metadata_failure`.execute(db);
    await migrateMetadata(db, { mediaReport, apply: true });
    const after = await db.selectFrom('ec_posts').selectAll().execute();
    for (const previous of before) {
      const current = after.find(row => row.id === previous.id);
      for (const field of ['id', 'slug', 'status', 'title', 'date', 'description', 'content', 'legacy_source', 'source_key', 'locale', 'translation_group', 'published_at', 'scheduled_at', 'deleted_at']) {
        assert.equal(current[field], previous[field], `${previous.slug}: ${field}`);
      }
      const archived = JSON.parse(current.legacy_metadata);
      assert.equal(archived[receiptKey], 1);
      delete archived[receiptKey];
      assert.deepEqual(archived, JSON.parse(previous.legacy_metadata));
    }
    for (const previous of history) assert.deepEqual(await db.selectFrom('revisions').selectAll().where('id', '=', previous.id).executeTakeFirst(), previous);
    const live = await content.findById('posts', target.id);
    const draft = await revisions.findById(live.draftRevisionId);
    assert.equal(live.data.title, target.title);
    assert.equal(live.data.sequence, JSON.parse(target.legacy_metadata).sequence);
    assert.equal(draft.data.title, 'Unpublished title');
    assert.equal(draft.data.sequence, 97);
    assert.equal(draft.data.content[0].source, 'UNPUBLISHED PROSE');
    assert.equal(draft.data.cover_caption, '*Private caption*');
    assert.equal(after.filter(row => row.featured_image).length, 5);
    assert.equal((await db.selectFrom('taxonomies').selectAll().where('name', '=', 'tag').execute()).length, 33);
    const bref = await db.selectFrom('taxonomies').selectAll().where('label', '=', 'bréf').executeTakeFirst();
    assert.equal(bref.slug, 'br%C3%A9f');
    assert.equal((await db.selectFrom('content_taxonomies').selectAll().execute()).length, 57);
    assert.ok(JSON.parse(after.find(row => row.id === renamed.id).featured_image).meta.storageKey.startsWith('hugo-blog/'));
    for (const locale of ['en', 'fr']) {
      const translated = after.find(row => row.slug === 'this-blog-is-decentralised' && row.locale === locale);
      assert.deepEqual(await assignedTags(db, translated.id), ['100DaysToOffload']);
    }

    // Publishing an intentional removal must not fall back to archived values,
    // including after a retry whose previous acknowledgement was lost.
    await content.updateDraftAware('posts', target.id, { data: { featured_image: null, cover_caption: '', toc: false, sequence: null } });
    await content.publish('posts', target.id);
    await db.deleteFrom('content_taxonomies').where('entry_id', '=', target.translation_group).execute();
    const cleared = await content.findById('posts', target.id);
    const projected = projectMetadata({ ...cleared.data, terms: { tag: [] } });
    assert.equal(projected.image, null);
    assert.equal(projected.caption, '');
    assert.equal(projected.toc, false);
    assert.equal(projected.metadata.sequence, null);
    assert.deepEqual(projected.tags, []);
    await db.updateTable('taxonomies').set({ label: 'Owner label', slug: 'owner-development' }).where('slug', '=', 'development').execute();
    const stable = await db.selectFrom('ec_posts').selectAll().execute();
    const stableHistory = await db.selectFrom('revisions').selectAll().execute();
    const stableTerms = await db.selectFrom('taxonomies').selectAll().execute();
    for (let i = 0; i < 2; i++) assert.equal((await migrateMetadata(db, { mediaReport, apply: true })).entries.filter(entry => entry.changed).length, 0);
    assert.deepEqual(await db.selectFrom('ec_posts').selectAll().execute(), stable);
    assert.deepEqual(await db.selectFrom('revisions').selectAll().execute(), stableHistory);
    assert.deepEqual(await db.selectFrom('taxonomies').selectAll().execute(), stableTerms);
    const restored = await handleRevisionRestore(db, oldRevision.id, null);
    assert.equal(restored.success, true, JSON.stringify(restored));
    const compatibility = projectMetadata({ ...restored.data.item.data, terms: { tag: [] } });
    assert.equal(compatibility.metadata.sequence, JSON.parse(target.legacy_metadata).sequence);
    assert.equal(compatibility.image, 'https://hugo.md/post/the-fast-web/cover.png');
    assert.deepEqual(compatibility.tags, []);
    assert.equal((await db.selectFrom('content_taxonomies').selectAll().where('entry_id', '=', target.translation_group).execute()).length, 0);
    await migrateMetadata(db, { mediaReport, apply: true });
    assert.equal((await content.findById('posts', target.id)).data.sequence, JSON.parse(target.legacy_metadata).sequence);
    console.log('50 posts: 33 tags, 57 shared assignments, 5 covers; translation union, draft isolation, removals, rollback, retries and old restore verified.');

    await assert.rejects(finalizeMetadata(db, { mediaReport, apply: true }), /publication date migration first/);
    await migrateSite(db, JSON.parse(await readFile(new URL('../generated/site-seed.json', import.meta.url))), { apply: true });
    await content.updateDraftAware('posts', target.id, { data: { sequence: null, featured_image: null, toc: false, cover_caption: '' } });
    const beforeCleanup = await db.selectFrom('ec_posts').selectAll().execute();
    const oldHistory = await db.selectFrom('revisions').selectAll().execute();
    const cleanup = await finalizeMetadata(db, { mediaReport, apply: true });
    assert.equal(cleanup.entries.length, 50);
    assert.equal(cleanup.revisions, oldHistory.length);
    const columns = (await db.introspection.getTables()).find(t => t.name === 'ec_posts').columns.map(c => c.name);
    for (const field of legacyFields) assert.ok(!columns.includes(field.slug), `${field.slug} is dropped, not hidden`);
    const cleaned = await db.selectFrom('ec_posts').selectAll().execute();
    for (const row of cleaned) {
      const previous = beforeCleanup.find(p => p.id === row.id);
      for (const field of ['title', 'description', 'content', 'published_at', 'slug', 'status', 'deleted_at', 'translation_group', 'live_revision_id', 'draft_revision_id']) {
        assert.equal(row[field], previous[field], `${previous.slug}: cleanup retains ${field}`);
      }
      const imports = await postImports(db, [{ id: row.slug, data: { id: row.id } }]);
      assert.equal(imports.get(row.id).source_key, previous.source_key);
      assert.equal(publication({ publishedAt: row.published_at }, 'en', 'Australia/Melbourne', imports.get(row.id).original_published_at).label,
        publication({ publishedAt: previous.published_at, legacy_metadata: JSON.parse(previous.legacy_metadata) }).label);
    }
    for (const revision of await db.selectFrom('revisions').selectAll().execute()) {
      const previous = oldHistory.find(r => r.id === revision.id);
      assert.deepEqual({ ...revision, data: null }, { ...previous, data: null }, 'History identity and metadata survive');
      const data = JSON.parse(revision.data);
      for (const field of legacyFields) assert.ok(!Object.hasOwn(data, field.slug));
      for (const field of metadataFields) assert.ok(Object.hasOwn(data, field.slug), `Restore explicitly replaces ${field.slug}`);
      assert.equal(data.title, JSON.parse(previous.data).title);
      assert.deepEqual(data.content, JSON.parse(previous.data).content);
    }
    const pending = await revisions.findById((await content.findById('posts', target.id)).draftRevisionId);
    assert.equal(pending.data.sequence, null);
    assert.equal(pending.data.featured_image, null);
    assert.equal(pending.data.cover_caption, '');
    assert.equal(pending.data.toc, false);
    const oldRestored = await handleRevisionRestore(db, oldRevision.id, null);
    assert.equal(oldRestored.success, true, JSON.stringify(oldRestored));
    assert.equal(oldRestored.data.item.data.sequence, JSON.parse(target.legacy_metadata).sequence);
    assert.ok(oldRestored.data.item.data.featured_image.meta.storageKey.startsWith('hugo-blog/'));
    assert.deepEqual(await assignedTags(db, target.id), [], 'Body restore never resurrects removed live tags');
    await content.updateDraftAware('posts', target.id, { data: { sequence: 83 } });
    await content.publish('posts', target.id);
    assert.equal((await content.findById('posts', target.id)).data.sequence, 83);
    assert.equal((await finalizeMetadata(db, { apply: true, mediaReport })).entries.length, 0);
    const preserved = await db.selectFrom('ec_posts').selectAll().execute();
    assert.equal((await importNativePosts(db, seed, { mediaReport })).content.skipped, 50);
    assert.deepEqual(await db.selectFrom('ec_posts').selectAll().execute(), preserved, 'Reimport preserves renamed, unpublished, trashed and edited entries');
    const seo = await db.selectFrom('_emdash_seo').selectAll().where('collection', '=', 'posts').execute();
    const switzerland = cleaned.find(row => row.slug === 'switzerland-2022');
    assert.equal(seo.find(s => s.content_id === switzerland.id).seo_image, 'https://hugo.md/post/switzerland-2022/madrisa.jpg');
    assert.equal(JSON.parse(switzerland.social_images).length, 3);
    const alias = await db.selectFrom('_emdash_redirects').selectAll().where('source', '=', '/post/moji/').executeTakeFirst();
    assert.equal(alias.destination, '/post/moji-cool/');
    console.log('Cleanup drops all four columns, converts all revisions, preserves native clears and lifecycle metadata, and keeps restores/reimports working.');
  } finally { await db.destroy(); }
});

test('metadata migration unions overlapping translation tags and preserves later shared removals', async () => {
  const work = join(root, '.amp/in/orb-backup/emdash-import-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'translation-tags-'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${join(directory, 'source.sqlite')}` }) });
  try {
    await runMigrations(db);
    const seed = await postSeed(root);
    seed.content.posts = seed.content.posts.filter(post => post.slug === 'this-blog-is-decentralised');
    for (const post of seed.content.posts) {
      post.data.legacy_metadata.tags = post.locale === 'fr' ? ['Français', 'Shared'] : ['English only', 'Shared'];
    }
    await importPosts(db, seed);
    const rows = await db.selectFrom('ec_posts').selectAll().execute();
    await migrateMetadata(db, { apply: true });
    for (const row of rows) {
      assert.deepEqual(await assignedTags(db, row.id), ['English only', 'Français', 'Shared']);
    }
    const french = rows.find(row => row.locale === 'fr');
    await db.deleteFrom('content_taxonomies').where('entry_id', '=', french.translation_group).execute();
    await migrateMetadata(db, { apply: true });
    for (const row of rows) {
      assert.deepEqual(await assignedTags(db, row.id), []);
    }
  } finally { await db.destroy(); }
});

test('published posts import losslessly; reimports preserve renamed, edited and unpublished posts; backups restore', async () => {
  const work = join(root, '.amp/in/orb-backup/emdash-import-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'run-'));
  const path = join(directory, 'source.sqlite');
  const db = new Kysely({ dialect: createDialect({ url: `file:${path}` }) });
  try {
    await runMigrations(db);
    const seed = await postSeed(root);
    const first = await importPosts(db, seed);
    assert.equal(first.content.created, seed.content.posts.length);
    const rows = await db.selectFrom('ec_posts').selectAll().execute();
    for (const row of rows) {
      const original = await readFile(join(root, 'content', row.source_key), 'utf8');
      assert.equal(row.legacy_source, original, row.source_key);
      const [, frontmatter, source] = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)([^]*)$/.exec(original);
      assert.equal(JSON.parse(row.content)[0].source, source, row.source_key);
      assert.equal(row.status, 'published');
      assert.doesNotMatch(frontmatter, /^draft:\s*true\s*$/m);
      assert.ok(row.live_revision_id);
    }
    const english = rows.find(r => r.source_key === 'post/this-blog-is-decentralised.md');
    const french = rows.find(r => r.source_key === 'post/this-blog-is-decentralised.fr.md');
    assert.equal(french.translation_group, english.translation_group);
    const repository = new ContentRepository(db);
    const changed = rows.find(r => r.source_key === 'post/no-posts-in-2023.md');
    await repository.update('posts', changed.id, { slug: 'renamed-in-emdash', data: { title: 'An owner edit' } });
    await repository.unpublish('posts', changed.id);
    const second = await importPosts(db, seed);
    assert.equal(second.content.created, 0);
    const preserved = await repository.findById('posts', changed.id);
    assert.equal(preserved.slug, 'renamed-in-emdash');
    assert.equal(preserved.data.title, 'An owner edit');
    assert.equal(preserved.status, 'draft');
    assert.equal((await db.selectFrom('ec_posts').select('id').execute()).length, rows.length);

    // Restore the database, including unpublished content and live revisions,
    // rather than reconstructing a backup from the published-only import seed.
    const sourceDb = new DatabaseSync(path, { readOnly: true });
    const restoredPath = join(directory, 'restored.sqlite');
    try { await backup(sourceDb, restoredPath); } finally { sourceDb.close(); }
    const restored = new DatabaseSync(restoredPath, { readOnly: true });
    const originalDb = new DatabaseSync(path, { readOnly: true });
    try {
      for (const { name } of originalDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
        const query = `SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`;
        assert.deepEqual(restored.prepare(query).all(), originalDb.prepare(query).all(), name);
      }
      assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { restored.close(); originalDb.close(); }
    console.log(`Imported ${rows.length} published posts losslessly; reimport and full SQLite restore verified.`);
  } finally { await db.destroy(); }
});

test('fresh imports use native publication, translations, terms and metadata without legacy columns', async () => {
  const work = join(root, '.amp/in/orb-backup/emdash-import-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'native-'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${join(directory, 'source.sqlite')}` }) });
  try {
    await runMigrations(db);
    const seed = await postSeed(root);
    assert.equal((await importNativePosts(db, seed)).content.created, 50);
    const collection = await db.selectFrom('_emdash_collections').selectAll().where('slug', '=', 'posts').executeTakeFirstOrThrow();
    assert.equal(collection.has_seo, 1, 'Native SEO panel is enabled');
    assert.equal(collection.date_field, 'publishedAt');
    const rows = await db.selectFrom('ec_posts').innerJoin('hugo_imports', 'hugo_imports.entry_id', 'ec_posts.id').selectAll().execute();
    for (const row of rows) {
      const source = seed.content.posts.find(p => p.data.source_key === row.source_key);
      assert.equal(Date.parse(row.published_at), Date.parse(source.data.date));
      assert.deepEqual(JSON.parse(row.content), source.data.content);
      assert.equal(row.title, source.data.title);
      assert.equal(row.description, source.data.description);
      assert.equal(row.toc, Number(Boolean(source.data.legacy_metadata.toc)));
      assert.equal(row.sequence, source.data.legacy_metadata.sequence ?? null);
      assert.deepEqual(JSON.parse(row.tag_order), source.data.legacy_metadata.tags || []);
    }
    const translated = rows.filter(r => r.slug === 'this-blog-is-decentralised');
    assert.equal(translated.length, 2);
    assert.equal(translated[0].translation_group, translated[1].translation_group);
    assert.equal((await db.selectFrom('content_taxonomies').selectAll().execute()).length, 57);
    const repo = new ContentRepository(db);
    await repo.update('posts', rows[0].id, { slug: 'renamed-native', data: { title: 'Edited title' } });
    await repo.unpublish('posts', rows[0].id);
    assert.equal((await importNativePosts(db, seed)).content.skipped, 50);
    assert.equal((await repo.findById('posts', rows[0].id)).data.title, 'Edited title');
    const columns = (await db.introspection.getTables()).find(t => t.name === 'ec_posts').columns.map(c => c.name);
    for (const field of legacyFields) assert.ok(!columns.includes(field.slug));
  } finally { await db.destroy(); }
});

test('blog media imports only published post images and preserves bytes, metadata edits and identity on retries', async () => {
  const page = { path: 'post/example.md', metadata: { title: 'Example', cover: 'cover.png', useRelativeCover: true } };
  const html = '<figure><img src="chart.png" alt="A chart"><figcaption>Chart <em>caption</em></figcaption></figure><blockquote class="functional twitter-quote"><img src="https://external.example/tweet.jpg"></blockquote><pre>&lt;img src="not-an-image.png"&gt;</pre>';
  const refs = imageReferences(page, html);
  assert.deepEqual(refs.map(r => [r.url, r.alt, r.caption]), [
    ['https://hugo.md/post/example/chart.png', 'A chart', 'Chart caption'],
    ['https://hugo.md/post/example/cover.png', 'Example', ''],
  ]);
  assert.deepEqual(imageReferences({ ...page, metadata: { draft: true } }, html), []);
  assert.deepEqual(imageReferences({ ...page, path: 'photos/index.md' }, html), []);
  assert.equal(imageReferences({ ...page, metadata: { cover: './post/shared/cover.jpg' } }, '')[0].url, 'https://hugo.md/post/shared/cover.jpg');
  const work = join(root, '.amp/in/orb-backup/emdash-import-tests');
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'media-'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${join(directory, 'media.sqlite')}` }) });
  const storage = new LocalStorage({ directory: join(directory, 'objects'), baseUrl: '/media' });
  try {
    await runMigrations(db);
    const bytes = await sharp({ create: { width: 37, height: 19, channels: 3, background: '#123456' } }).png().toBuffer();
    await assert.rejects(importImage(db, { upload: async () => { throw Error('Storage unavailable'); } }, refs[0], bytes), /Storage unavailable/);
    assert.equal((await db.selectFrom('media').selectAll().execute()).length, 0);
    const first = await importImage(db, storage, refs[0], bytes);
    assert.equal(first.created, true);
    assert.deepEqual([first.item.width, first.item.height, first.item.alt, first.item.caption, first.item.status], [37, 19, 'A chart', 'Chart caption', 'ready']);
    assert.deepEqual(await readFile(join(directory, 'objects', first.item.storageKey)), bytes);
    const media = new MediaRepository(db);
    await media.update(first.item.id, { alt: 'Owner edit' });
    const repeated = await importImage(db, storage, refs[1], bytes);
    assert.equal(repeated.created, false);
    assert.equal(repeated.item.id, first.item.id);
    assert.equal(repeated.item.alt, 'Owner edit');
    const gif = await readFile(join(root, 'content/post/json-resume-curl/screen-capture.gif'));
    const animated = await importImage(db, storage, { ...refs[0], url: 'https://hugo.md/post/example/demo.gif' }, gif);
    assert.equal(animated.item.mimeType, 'image/gif');
    assert.deepEqual(await readFile(join(directory, 'objects', animated.item.storageKey)), gif);
    await assert.rejects(importImage(db, storage, refs[0], Buffer.from('<html>Not an image</html>')));
    assert.equal((await media.findMany({ status: 'ready' })).items.length, 2);
  } finally { await db.destroy(); }
});
