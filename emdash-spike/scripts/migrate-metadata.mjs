import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { Kysely, sql } from 'kysely';
import { createDialect } from 'emdash/db/sqlite';
import { SchemaRegistry, RevisionRepository } from 'emdash';
import { applySeed } from 'emdash/seed';
import { createRenderer } from '../renderer/render.mjs';
import { metadataFields, tagTaxonomy, receiptKey, isNativeMetadata, legacyCover } from '../src/embeds/metadata.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const decode = value => { try { return JSON.parse(value); } catch { return value; } };
const encode = value => typeof value === 'object' && value !== null ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : value;

// SQLite rehearsal only. No D1 fallback: schema, heads, assignments and receipts
// must commit together or roll back together. Stop the local server before use.
export async function migrateMetadata(db, { mediaReport, apply = false } = {}) {
  const report = { mode: apply ? 'apply' : 'dry-run', schema: [], entries: [], conflicts: [] };
  const registry = new SchemaRegistry(db);
  const collection = await registry.getCollectionWithFields('posts');
  if (!collection) throw Error('Import posts before migrating metadata');
  for (const field of metadataFields) {
    const existing = await registry.getField('posts', field.slug);
    if (!existing) report.schema.push(field.slug);
    else if (existing.type !== field.type) report.conflicts.push(`Incompatible field: ${field.slug}`);
  }
  const rows = await db.selectFrom('ec_posts').selectAll().execute();
  const revisions = await db.selectFrom('revisions').selectAll().where('collection', '=', 'posts').execute();
  const fields = collection.fields.map(field => field.slug);
  const media = await db.selectFrom('media').selectAll().where('status', '=', 'ready').execute();
  const assignments = await db.selectFrom('content_taxonomies').selectAll().where('collection', '=', 'posts').execute();
  const terms = await db.selectFrom('taxonomies').selectAll().where('name', '=', 'tag').execute();
  const hasReceipts = (await db.introspection.getTables()).some(table => table.name === 'hugo_metadata_migrations');
  const receipts = hasReceipts ? await db.selectFrom('hugo_metadata_migrations').selectAll().execute() : [];
  const migratedGroups = new Set(rows.filter(row => receipts.some(receipt => receipt.entry_id === row.id)).map(row => row.translation_group));
  const renderer = await createRenderer();
  const labels = [...new Set(rows.flatMap(row => decode(row.legacy_metadata)?.tags || []))];
  const { tags: tagSlugs } = await renderer.render({ source: '', slug: 'metadata-tags', metadata: { tags: labels } });

  function transform(data, identity, snapshot = data) {
    if (isNativeMetadata(data)) return data;
    const legacy = data.legacy_metadata;
    const cover = legacyCover(data);
    const restored = receipts.some(receipt => receipt.entry_id === identity);
    const owned = field => !restored && (data[field] != null || Object.hasOwn(snapshot, field));
    let image = null;
    if (cover && !owned('featured_image')) {
      const imported = mediaReport?.imported.find(item => item.source === cover);
      const record = imported && media.find(item => item.content_hash === imported.contentHash);
      if (!record) report.conflicts.push(`Missing ready cover media: ${identity}: ${cover}`);
      else image = { provider: 'local', id: record.id, filename: record.filename, mimeType: record.mime_type,
        width: record.width, height: record.height, alt: legacy.coverAlt || data.title,
        meta: { storageKey: record.storage_key } };
    }
    if (legacy.sequence != null && !Number.isInteger(legacy.sequence)) report.conflicts.push(`Invalid sequence: ${identity}`);
    const migrated = { ...data, featured_image: image, cover_caption: legacy.coverCaption || '',
      toc: Boolean(legacy.toc), sequence: legacy.sequence ?? null,
      legacy_metadata: { ...legacy, [receiptKey]: 1 } };
    // Preserve native values from a partial migration instead of replacing edits.
    // Old restores are identifiable by our durable receipt and may retain the
    // native columns that EmDash did not clear; their archive owns compatibility.
    for (const { slug } of metadataFields) if (owned(slug)) migrated[slug] = data[slug];
    return migrated;
  }

  const plan = rows.map(row => {
    const data = Object.fromEntries(fields.map(field => [field, decode(row[field])]));
    const liveSnapshot = revisions.find(revision => revision.id === row.live_revision_id);
    const live = transform(data, row.id, liveSnapshot ? JSON.parse(liveSnapshot.data) : {});
    const draftRow = revisions.find(revision => revision.id === row.draft_revision_id);
    if (row.draft_revision_id && !draftRow) report.conflicts.push(`Missing draft revision: ${row.id}`);
    const draft = draftRow && transform(JSON.parse(draftRow.data), row.id);
    const migratedBefore = receipts.some(receipt => receipt.entry_id === row.id);
    const currentTerms = assignments.filter(item => item.entry_id === row.translation_group && terms.some(term => term.translation_group === item.taxonomy_id));
    // Plan from the same pre-write snapshot: each locale contributes its tags
    // to the shared group, and insertion deduplicates the union. Existing native
    // selections (including cleared migrated groups) win over archival tags.
    // No tag state is taken from an unpublished draft.
    const tags = !migratedGroups.has(row.translation_group) && currentTerms.length === 0 ? (data.legacy_metadata?.tags || []).map(label => tagSlugs.find(tag => tag.label === label)) : null;
    const changed = hash(data) !== hash(live) || (draft && hash(JSON.parse(draftRow.data)) !== hash(draft)) || !migratedBefore;
    report.entries.push({ id: row.id, source: row.source_key, status: row.status, trashed: Boolean(row.deleted_at),
      changed: Boolean(changed), draft: Boolean(draftRow), tags: tags?.map(tag => tag.slug) ?? 'preserve',
      before: hash([row, draftRow, currentTerms]), after: hash([live, draft, tags]) });
    return { row, data, live, draftRow, draft, tags, changed };
  });
  if (!apply) return report;
  if (report.conflicts.length) throw Error(`Metadata backfill refused: ${report.conflicts.join('; ')}`);
  await db.transaction().execute(async trx => {
    // Recheck the complete observed rows, revisions and live term state before
    // the first write. A stale dry run is never an authorization to clobber edits.
    if (hash(await trx.selectFrom('ec_posts').selectAll().execute()) !== hash(rows)
      || hash(await trx.selectFrom('revisions').selectAll().where('collection', '=', 'posts').execute()) !== hash(revisions)
      || hash(await trx.selectFrom('content_taxonomies').selectAll().where('collection', '=', 'posts').execute()) !== hash(assignments)) {
      throw Error('Metadata backfill conflict: CMS changed; rerun the dry run');
    }
    const schema = new SchemaRegistry(trx);
    for (const field of metadataFields) if (report.schema.includes(field.slug)) await schema.createField('posts', field);
    const neededTags = [...new Map(plan.flatMap(item => item.tags || []).map(tag => [tag.slug, tag])).values()];
    await applySeed(trx, { version: '1', taxonomies: [{ ...tagTaxonomy, terms: neededTags }] }, { includeContent: true, onConflict: 'skip' });
    const definitions = await trx.selectFrom('_emdash_taxonomy_defs').selectAll().where('name', '=', 'tag').execute();
    if (!definitions.some(def => JSON.parse(def.collections || '[]').includes('posts') && !def.hierarchical)) throw Error('Existing tag taxonomy is incompatible');
    await trx.schema.createTable('hugo_metadata_migrations').ifNotExists()
      .addColumn('entry_id', 'text', col => col.primaryKey()).addColumn('receipt', 'text', col => col.notNull()).execute();
    const nativeTerms = await trx.selectFrom('taxonomies').selectAll().where('name', '=', 'tag').execute();
    const revisionRepo = new RevisionRepository(trx);
    for (const [i, item] of plan.entries()) {
      if (!item.changed) continue;
      const { row, data, live, draftRow, draft, tags } = item;
      const updates = {};
      if (hash(data) !== hash(live)) {
        for (const field of [...metadataFields.map(field => field.slug), 'legacy_metadata']) updates[field] = encode(live[field]);
        if (row.live_revision_id) {
          const previous = revisions.find(revision => revision.id === row.live_revision_id);
          if (!previous) throw Error(`Missing live revision: ${row.id}`);
          // Preserve staged/system keys, dates and old revisions. Only promoted
          // metadata changes; never call publish() on an entry with a draft.
          const revision = await revisionRepo.create({ collection: 'posts', entryId: row.id,
            data: { ...JSON.parse(previous.data), ...live } });
          updates.live_revision_id = revision.id;
        }
      }
      if (draft && hash(JSON.parse(draftRow.data)) !== hash(draft)) {
        const revision = await revisionRepo.create({ collection: 'posts', entryId: row.id, data: draft });
        updates.draft_revision_id = revision.id;
      }
      if (Object.keys(updates).length) await trx.updateTable('ec_posts').set({ ...updates, version: sql`version + 1` }).where('id', '=', row.id).execute();
      for (const tag of tags || []) {
        const term = nativeTerms.find(term => term.slug === tag.slug && term.locale === 'en');
        if (!term) throw Error(`Missing tag: ${tag.slug}`);
        await trx.insertInto('content_taxonomies').values({ collection: 'posts', entry_id: row.translation_group, taxonomy_id: term.translation_group }).onConflict(oc => oc.doNothing()).execute();
      }
      await trx.insertInto('hugo_metadata_migrations').values({ entry_id: row.id, receipt: JSON.stringify(report.entries[i]) })
        .onConflict(oc => oc.column('entry_id').doUpdateSet({ receipt: JSON.stringify(report.entries[i]) })).execute();
    }
  });
  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [filename, manifest, flag] = process.argv.slice(2);
  if (!filename || !manifest || (flag && flag !== '--apply') || filename.includes('://') || filename.startsWith('-')) {
    throw Error('Usage: node scripts/migrate-metadata.mjs <existing-local-sqlite-file> <media-report.json> [--apply]');
  }
  await stat(filename); // Do not silently create an empty or mistyped database.
  const db = new Kysely({ dialect: createDialect({ url: `file:${resolve(filename)}` }) });
  try { console.log(JSON.stringify(await migrateMetadata(db, { mediaReport: JSON.parse(await readFile(manifest, 'utf8')), apply: flag === '--apply' }), null, 2)); }
  finally { await db.destroy(); }
}
