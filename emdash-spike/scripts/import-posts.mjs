import { readFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { applySeed, validateSeed } from 'emdash/seed';
import { ContentRepository, SchemaRegistry } from 'emdash';
import { catalog } from '../renderer/catalog.mjs';
import { createRenderer } from '../renderer/render.mjs';
import { tagTaxonomy } from '../src/embeds/metadata.mjs';
import { legacyFields, displayFields, ensureImportTable, nativePostData, socialImages, aliasRedirects } from './finalize-metadata.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function postSeed(repository = root) {
  const fixture = JSON.parse(await readFile(join(repository, 'emdash-spike/generated/seed.json'), 'utf8'));
  const collection = structuredClone(fixture.collections.find(c => c.slug === 'posts'));
  collection.fields = [...collection.fields.filter(f => !legacyFields.some(old => old.slug === f.slug) && !displayFields.some(d => d.slug === f.slug)), ...legacyFields];
  const pages = (await catalog(repository)).filter(page => page.path.startsWith('post/'));
  // Apply source-language entries before translations so EmDash can link groups.
  pages.sort((a, b) => Number(a.path.endsWith('.fr.md')) - Number(b.path.endsWith('.fr.md')) || a.path.localeCompare(b.path));
  const posts = [];
  for (const page of pages) {
    const { path, metadata, source } = page;
    const locale = path.endsWith('.fr.md') ? 'fr' : 'en';
    const slug = metadata.slug || path.slice('post/'.length).replace(/(?:\.fr)?\.md$/, '');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || metadata.url) throw Error(`Import needs an explicit URL mapping: ${path}`);
    const original = await readFile(join(repository, 'content', path), 'utf8');
    const translationOf = locale === 'fr' && pages.some(p => p.path === path.replace('.fr.md', '.md'))
      ? `hugo:${path.replace('.fr.md', '.md')}` : undefined;
    posts.push({ id: `hugo:${path}`, slug, locale, status: 'published', ...(translationOf ? { translationOf } : {}), data: {
      title: metadata.title, date: String(metadata.date), description: metadata.description || '',
      source_key: path, legacy_metadata: metadata, legacy_source: original,
      content: [{ _type: 'hugoMarkdown', _key: 'source', source }],
    } });
  }
  const seed = { version: '1', defaultLocale: 'en', meta: { name: 'Hugo published-post import' },
    collections: [collection], content: { posts } };
  const validation = validateSeed(seed);
  if (!validation.valid) throw Error(validation.errors.join('\n'));
  return seed;
}

// A seed alone identifies entries by slug. Match the immutable repository path
// first, so rerunning after a CMS rename/edit/unpublication cannot duplicate or
// republish the post. Include trashed entries; trash is not permission to recreate.
export async function importLegacyPosts(db, seed) {
  await applySeed(db, { ...seed, content: {} }, { includeContent: false, onConflict: 'skip' });
  await db.schema.createIndex('hugo_import_source_key').ifNotExists().unique()
    .on('ec_posts').column('source_key').execute();
  const existing = await db.selectFrom('ec_posts').select(['source_key', 'slug', 'locale']).execute();
  const posts = seed.content.posts.map(post => {
    const previous = existing.find(row => row.source_key === post.data.source_key);
    if (previous) {
      if (!previous.slug || previous.locale !== post.locale) throw Error(`Import identity changed locale or lost its slug: ${post.data.source_key}`);
      return { ...post, slug: previous.slug };
    }
    if (existing.some(row => row.slug === post.slug && row.locale === post.locale)) {
      throw Error(`Refusing to overwrite an unrelated post: ${post.locale}/${post.slug}`);
    }
    return post;
  });
  return applySeed(db, { ...seed, content: { posts } }, { includeContent: true, onConflict: 'skip' });
}

// Import source documents directly into the final schema. The old importer is
// retained only for rehearsing the historical migrations in regression tests.
export async function importPosts(db, seed, { mediaReport } = {}) {
  const renderer = await createRenderer();
  const labels = [...new Set(seed.content.posts.flatMap(p => p.data.legacy_metadata?.tags || p.data.tag_order || []))];
  const { tags } = await renderer.render({ source: '', slug: 'import-tags', metadata: { tags: labels } });
  return db.transaction().execute(async trx => {
    const collection = structuredClone(seed.collections.find(c => c.slug === 'posts'));
    collection.hasSeo = true; collection.dateField = 'publishedAt';
    collection.fields = [...collection.fields.filter(f => !legacyFields.some(old => old.slug === f.slug) && !displayFields.some(d => d.slug === f.slug)), ...displayFields];
    const oldFields = await trx.selectFrom('_emdash_fields').innerJoin('_emdash_collections', '_emdash_collections.id', '_emdash_fields.collection_id')
      .where('_emdash_collections.slug', '=', 'posts').select('_emdash_fields.slug').execute();
    if (oldFields.some(f => legacyFields.some(old => old.slug === f.slug))) throw Error('Finalize the existing metadata schema before importing new posts');
    await applySeed(trx, { version: '1', collections: [collection] }, { includeContent: false, onConflict: 'skip' });
    // EmDash 1.7's collection seed does not apply these registry properties.
    const schema = new SchemaRegistry(trx);
    const installed = await schema.getCollection('posts');
    if (!installed.hasSeo || installed.dateField !== 'publishedAt') await schema.updateCollection('posts', { hasSeo: true, dateField: 'publishedAt' });
    await ensureImportTable(trx);
    const imports = await trx.selectFrom('hugo_imports').selectAll().execute();
    const existing = await trx.selectFrom('ec_posts').select(['id', 'slug', 'locale', 'translation_group']).execute();
    const media = await trx.selectFrom('media').selectAll().where('status', '=', 'ready').execute();
    const repo = new ContentRepository(trx);
    const result = { content: { created: 0, skipped: 0, updated: 0 } };
    for (const post of seed.content.posts) {
      const key = post.data.source_key;
      if (!key) throw Error('Import source identity is required');
      const previous = imports.find(row => row.source_key === key);
      if (previous) {
        const entry = existing.find(row => row.id === previous.entry_id);
        if (!entry?.slug || entry.locale !== (post.locale || 'en')) throw Error(`Import identity changed locale or lost its entry: ${key}`);
        result.content.skipped++; continue;
      }
      if (existing.some(row => row.slug === post.slug && row.locale === (post.locale || 'en'))) throw Error(`Refusing to overwrite an unrelated post: ${post.slug}`);
      const original = post.data.legacy_metadata?.date || post.data.date;
      if (!original || !/(Z|[+-]\d{2}:\d{2})$/.test(original) || !Number.isFinite(Date.parse(original))) throw Error(`Invalid import publication date: ${key}`);
      const translationKey = post.translationOf && seed.content.posts.find(p => p.id === post.translationOf)?.data.source_key;
      const translation = translationKey && imports.find(row => row.source_key === translationKey)?.entry_id;
      if (post.translationOf && !translation) throw Error(`Missing source translation: ${key}`);
      const data = nativePostData(post.data, { media, mediaReport });
      const entry = await repo.create({ type: 'posts', slug: post.slug, locale: post.locale || 'en', status: post.status,
        ...(translation ? { translationOf: translation } : {}), publishedAt: new Date(original).toISOString(), data });
      const identity = { entry_id: entry.id, source_key: key, original_published_at: original };
      await trx.insertInto('hugo_imports').values(identity).execute();
      imports.push(identity); existing.push({ id: entry.id, slug: entry.slug, locale: entry.locale });
      const terms = tags.filter(tag => data.tag_order.includes(tag.label));
      await applySeed(trx, { version: '1', taxonomies: [{ ...tagTaxonomy, terms }],
        redirects: aliasRedirects(post.data, post.slug, post.locale) }, { includeContent: true, onConflict: 'skip' });
      for (const tag of terms) {
        const term = await trx.selectFrom('taxonomies').select('translation_group').where('name', '=', 'tag').where('slug', '=', tag.slug).where('locale', '=', 'en').executeTakeFirstOrThrow();
        await trx.insertInto('content_taxonomies').values({ collection: 'posts', entry_id: entry.translationGroup,
          taxonomy_id: term.translation_group }).onConflict(oc => oc.doNothing()).execute();
      }
      const image = socialImages(post.data.legacy_metadata || {})[0];
      if (image) await trx.insertInto('_emdash_seo').values({ collection: 'posts', content_id: entry.id, seo_image: image,
        seo_title: null, seo_description: null, seo_canonical: null, seo_no_index: 0 }).execute();
      result.content.created++;
    }
    return result;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { fixtures: { type: 'boolean' }, 'media-report': { type: 'string' } } });
  const [filename] = positionals;
  if (!filename || positionals.length !== 1) throw Error('Usage: node scripts/import-posts.mjs <local-sqlite-file> [--fixtures] [--media-report report.json]');
  const { Kysely } = await import('kysely');
  const { createDialect } = await import('emdash/db/sqlite');
  const { runMigrations } = await import('emdash/db');
  await mkdir(dirname(resolve(filename)), { recursive: true });
  const db = new Kysely({ dialect: createDialect({ url: `file:${resolve(filename)}` }) });
  try {
    await runMigrations(db);
    const seed = values.fixtures ? JSON.parse(await readFile(new URL('../generated/fixture-import.json', import.meta.url))) : await postSeed();
    const mediaReport = values['media-report'] && JSON.parse(await readFile(values['media-report']));
    const result = await importPosts(db, seed, { mediaReport });
    const { migrateSite } = await import('./migrate-site.mjs');
    await migrateSite(db, JSON.parse(await readFile(new URL('../generated/site-seed.json', import.meta.url))), { apply: true });
    console.log(JSON.stringify({ localDatabase: resolve(filename), content: result.content }));
  } finally { await db.destroy(); }
}
