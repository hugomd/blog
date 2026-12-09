import { SchemaRegistry } from 'emdash';
import { sql } from 'kysely';
import { convertContent } from './content-blocks.mjs';
import { projectMetadata } from '../src/embeds/metadata.mjs';

// Run inside a transaction on a disposable copy first. Never seed Git source
// over edited CMS content, and never publish a draft as part of conversion.
export async function migrateContent(db, { renderer, apply = false } = {}) {
  return db.transaction().execute(async trx => {
    const imports = await trx.selectFrom('hugo_imports').selectAll().execute();
    const media = await trx.selectFrom('media').selectAll().where('status', '=', 'ready').execute();
    const report = { entries: [], revisions: 0, blocks: {}, fragments: {} };
    for (const type of ['posts', 'pages']) {
      const collection = await new SchemaRegistry(trx).getCollectionWithFields(type);
      if (!collection) continue;
      const rows = await trx.selectFrom(`ec_${type}`).selectAll().execute();
      const revisions = await trx.selectFrom('revisions').selectAll().where('collection', '=', type).execute();
      for (const row of rows) {
        const imported = imports.find(item => item.entry_id === row.id);
        if (!imported) continue;
        const history = revisions.filter(item => item.entry_id === row.id);
        for (const head of [row.live_revision_id, row.draft_revision_id].filter(Boolean)) {
          if (!history.some(item => item.id === head)) throw Error(`Missing ${type} revision: ${head}`);
        }
        const data = Object.fromEntries(collection.fields.map(field => [field.slug,
          row[field.slug] != null && ['portableText', 'json', 'image'].includes(field.type) ? JSON.parse(row[field.slug]) : row[field.slug]]));
        async function convert(snapshot) {
          if (!snapshot.content?.some(node => ['hugoMarkdown', 'writerMarkdown'].includes(node._type))) return snapshot;
          const context = { sourcePath: imported.source_key, slug: row.slug.split('/').at(-1), locale: row.locale || 'en',
            metadata: projectMetadata(snapshot).metadata };
          return { ...snapshot, content: await convertContent(snapshot.content, context, { renderer, media }) };
        }
        const native = await convert(data);
        const updated = [];
        for (const revision of history) {
          const snapshot = JSON.parse(revision.data), converted = await convert(snapshot);
          if (converted !== snapshot) updated.push({ id: revision.id, data: JSON.stringify(converted) });
        }
        if (native === data && !updated.length) continue;
        report.entries.push({ id: row.id, collection: type, source: imported.source_key });
        report.revisions += updated.length;
        for (const node of native.content || []) {
          report.blocks[node._type] = (report.blocks[node._type] || 0) + 1;
          if (node._type === 'hugoHtml') report.fragments[node.label] = (report.fragments[node.label] || 0) + 1;
        }
        if (apply) {
          await trx.updateTable(`ec_${type}`).set({ content: JSON.stringify(native.content), version: sql`version + 1` }).where('id', '=', row.id).execute();
          for (const revision of updated) await trx.updateTable('revisions').set({ data: revision.data }).where('id', '=', revision.id).execute();
        }
      }
    }
    return report;
  });
}
