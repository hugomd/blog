import { SchemaRegistry } from 'emdash';
import { applySeed } from 'emdash/seed';
import { sql } from 'kysely';
import { metadataFields, isNativeMetadata, legacyCover, receiptKey } from '../src/embeds/metadata.mjs';

export const legacyFields = [
  { slug: 'date', label: 'Archived date (use publication date)', type: 'datetime' },
  { slug: 'legacy_metadata', label: 'Original Hugo metadata', type: 'json' },
  { slug: 'source_key', label: 'Import identity (do not edit)', type: 'string', indexed: true },
  { slug: 'legacy_source', label: 'Original import (Markdown and front matter)', type: 'text' },
];
export const displayFields = [
  { slug: 'tag_order', label: 'Tag display order', type: 'json' },
  { slug: 'social_images', label: 'Additional social images', type: 'json' },
];
const mapped = new Set(['title', 'slug', 'date', 'description', 'draft', 'tags', 'cover', 'coverAlt',
  'coverCaption', 'useRelativeCover', 'toc', 'sequence', 'aliases', 'image', 'images', receiptKey]);
const encode = value => value != null && typeof value === 'object' ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : value;

export async function ensureImportTable(db) {
  await db.schema.createTable('hugo_imports').ifNotExists()
    .addColumn('entry_id', 'text', c => c.primaryKey())
    .addColumn('source_key', 'text', c => c.notNull().unique())
    .addColumn('original_published_at', 'text').execute();
}

export function socialImages(legacy) {
  const values = [legacy.image, ...(legacy.images || [])].filter(Boolean);
  return [...new Set(values.map(value => {
    const url = new URL(value, 'https://hugo.md/');
    if (!['https:', 'http:'].includes(url.protocol)) throw Error(`Invalid social image: ${value}`);
    return url.href;
  }))];
}

// Convert each snapshot on its own. Old restores can retain stale native
// columns, so an unmarked snapshot's archive owns the promoted values.
export function nativePostData(data, { media = [], mediaReport } = {}) {
  const legacy = data.legacy_metadata || {};
  const unknown = Object.keys(legacy).filter(key => !mapped.has(key));
  if (unknown.length) throw Error(`Unmapped Hugo metadata: ${unknown.join(', ')}`);
  const result = { ...data };
  if (!isNativeMetadata(data)) {
    const url = legacyCover(data);
    const imported = mediaReport?.imported?.find(item => item.source === url);
    const record = imported && media.find(item => item.content_hash === imported.contentHash);
    result.featured_image = url ? record ? { provider: 'local', id: record.id, filename: record.filename,
      mimeType: record.mime_type, width: record.width, height: record.height,
      alt: legacy.coverAlt || data.title, meta: { storageKey: record.storage_key } }
      : { id: '', src: url, alt: legacy.coverAlt || data.title } : null;
    result.cover_caption = legacy.coverCaption || '';
    result.toc = Boolean(legacy.toc);
    result.sequence = legacy.sequence ?? null;
  }
  for (const [key, fallback] of Object.entries({ featured_image: null, cover_caption: '', toc: false, sequence: null })) {
    result[key] ??= fallback;
  }
  if (result.sequence !== null && !Number.isInteger(result.sequence)) throw Error('Invalid post sequence');
  result.tag_order ??= legacy.tags || [];
  result.social_images ??= socialImages(legacy).slice(1);
  for (const { slug } of legacyFields) delete result[slug];
  return result;
}

export function aliasRedirects(data, slug, locale = 'en') {
  const prefix = locale === 'en' ? '' : `/${locale}`;
  const destination = `${prefix}/post/${slug}/`;
  return (data.legacy_metadata?.aliases || []).flatMap(alias => {
    const source = new URL(alias, `https://hugo.md${prefix}/post/`);
    if (source.origin !== 'https://hugo.md' || source.search || source.hash) throw Error(`Invalid alias: ${alias}`);
    const path = source.pathname.replace(/\/$/, '') + '/';
    return path === destination ? [] : [{ source: path, destination, type: 301, groupName: 'Hugo imports' }];
  });
}

// Run against a disposable copy first. The caller keeps the original database
// as the lossless archive/rollback, including pre-conversion revision JSON.
export async function finalizeMetadata(db, { apply = false, mediaReport } = {}) {
  return db.transaction().execute(async trx => {
    const schema = new SchemaRegistry(trx);
    const collection = await schema.getCollectionWithFields('posts');
    if (!collection) throw Error('Import posts before finalizing metadata');
    const obsolete = collection.fields.filter(f => legacyFields.some(old => old.slug === f.slug));
    const report = { entries: [], schema: obsolete.map(f => `drop:${f.slug}`), revisions: 0, redirects: 0, seo: 0 };
    if (!obsolete.length) return report;
    const rows = await trx.selectFrom('ec_posts').selectAll().execute();
    const revisions = await trx.selectFrom('revisions').selectAll().where('collection', '=', 'posts').execute();
    const media = await trx.selectFrom('media').selectAll().where('status', '=', 'ready').execute();
    const existingSEO = await trx.selectFrom('_emdash_seo').selectAll().where('collection', '=', 'posts').execute();
    const existingRedirects = await trx.selectFrom('_emdash_redirects').selectAll().execute();
    const hasDates = (await trx.introspection.getTables()).some(t => t.name === 'hugo_publication_migrations');
    const dates = hasDates ? await trx.selectFrom('hugo_publication_migrations').select('entry_id').execute() : [];
    if (revisions.some(r => !rows.some(row => row.id === r.entry_id))) throw Error('Orphaned post revisions require review before removing legacy fields');
    const plan = rows.map(row => {
      const data = Object.fromEntries(collection.fields.map(field => [field.slug,
        row[field.slug] != null && ['json', 'image', 'portableText'].includes(field.type) ? JSON.parse(row[field.slug]) : row[field.slug]]));
      if (data.legacy_metadata && !isNativeMetadata(data)) throw Error(`Run the metadata backfill first: ${row.id}`);
      const original = data.legacy_metadata?.date || data.date || null;
      if (original && (!/(Z|[+-]\d{2}:\d{2})$/.test(original) || !Number.isFinite(Date.parse(original)))) throw Error(`Invalid original timestamp: ${row.id}`);
      if (data.source_key && original && !dates.some(d => d.entry_id === row.id)
        && Date.parse(row.published_at) !== Date.parse(data.date)) throw Error(`Run the publication date migration first: ${row.id}`);
      const native = nativePostData(data, { media, mediaReport });
      const history = revisions.filter(r => r.entry_id === row.id).map(r => ({ ...r, native: nativePostData(JSON.parse(r.data), { media, mediaReport }) }));
      for (const head of [row.live_revision_id, row.draft_revision_id].filter(Boolean)) {
        if (!history.some(r => r.id === head)) throw Error(`Missing revision: ${head}`);
      }
      const redirects = aliasRedirects(data, row.slug, row.locale || 'en');
      for (const redirect of redirects) {
        const existing = existingRedirects.find(r => r.source.replace(/\/$/, '') === redirect.source.replace(/\/$/, ''));
        if (existing && (existing.destination !== redirect.destination || !existing.enabled || existing.type !== 301)) throw Error(`Alias conflicts with CMS redirect: ${redirect.source}`);
        if (!existing) existingRedirects.push({ ...redirect, enabled: 1 });
      }
      report.entries.push({ id: row.id, changed: true });
      report.revisions += history.length;
      const image = socialImages(data.legacy_metadata || {})[0];
      // Any existing SEO record is owner-managed, including deliberate clears.
      const seo = !existingSEO.some(s => s.content_id === row.id) && image;
      if (seo) report.seo++;
      report.redirects += redirects.length;
      return { row, data, native, history, original, redirects, seo };
    });
    if (!apply) return report;
    await ensureImportTable(trx);
    await schema.updateCollection('posts', { hasSeo: true, dateField: 'publishedAt' });
    for (const field of [...metadataFields, ...displayFields]) {
      const existing = await schema.getField('posts', field.slug);
      if (!existing) await schema.createField('posts', field);
      else if (existing.type !== field.type) throw Error(`Incompatible field: ${field.slug}`);
    }
    for (const { row, data, native, history, original, redirects, seo } of plan) {
      if (data.source_key) await trx.insertInto('hugo_imports').values({ entry_id: row.id,
        source_key: data.source_key, original_published_at: original }).execute();
      await trx.updateTable('ec_posts').set({ ...Object.fromEntries([...metadataFields, ...displayFields].map(f => [f.slug, encode(native[f.slug])])),
        version: sql`version + 1` }).where('id', '=', row.id).execute();
      for (const revision of history) await trx.updateTable('revisions').set({ data: JSON.stringify(revision.native) }).where('id', '=', revision.id).execute();
      if (seo) await trx.insertInto('_emdash_seo').values({ collection: 'posts', content_id: row.id, seo_image: seo,
        seo_title: null, seo_description: null, seo_canonical: null, seo_no_index: 0 }).execute();
      await applySeed(trx, { version: '1', redirects }, { includeContent: false, onConflict: 'skip' });
    }
    // The original importer installed this index in addition to the CMS index.
    await trx.schema.dropIndex('hugo_import_source_key').ifExists().execute();
    for (const field of obsolete) await schema.deleteField('posts', field.slug);
    return report;
  });
}
