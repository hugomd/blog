import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Kysely, sql } from 'kysely';
import { createDialect } from 'emdash/db/sqlite';
import { SchemaRegistry } from 'emdash';
import { applySeed } from 'emdash/seed';

// Local only. Pause the server first. Never publish() to backdate an import:
// that would also promote the owner's staged body changes.
export async function migrateSite(db, seed, { apply = false } = {}) {
  return db.transaction().execute(async trx => {
    const hasReceipts = (await trx.introspection.getTables()).some(t => t.name === 'hugo_publication_migrations');
    const receipts = hasReceipts ? await trx.selectFrom('hugo_publication_migrations').select('entry_id').execute() : [];
    const rows = await trx.selectFrom('ec_posts').selectAll().execute();
    const timestamps = rows.filter(row => row.source_key && row.date && row.published_at
      && JSON.parse(row.legacy_metadata || '{}')?.date && !receipts.some(r => r.entry_id === row.id))
      .map(row => {
        if (!/(Z|[+-]\d{2}:\d{2})$/.test(row.date) || !Number.isFinite(Date.parse(row.date))) throw Error(`Publication date needs an explicit offset: ${row.id}`);
        return { id: row.id, before: row.published_at, after: new Date(row.date).toISOString() };
      });
    const menus = await trx.selectFrom('_emdash_menus').select(['name', 'locale']).execute();
    const areas = await trx.selectFrom('_emdash_widget_areas').select('name').execute();
    // EmDash's menu/widget seed sections REPLACE children even with 'skip'.
    // Send only missing parents, so empty menus/areas and CMS edits stay owned.
    const missingMenus = seed.menus.filter(menu => !menus.some(m => m.name === menu.name && m.locale === menu.locale));
    const missingAreas = seed.widgetAreas.filter(area => !areas.some(a => a.name === area.name));
    const options = await trx.selectFrom('options').select('name').execute();
    const settings = Object.fromEntries(Object.entries(seed.settings).filter(([key]) => !options.some(o => o.name === `site:${key}`)));
    const report = { timestamps, menus: missingMenus.map(m => `${m.name}:${m.locale}`), widgetAreas: missingAreas.map(a => a.name), settings };
    if (!apply) return report;
    await trx.schema.createTable('hugo_publication_migrations').ifNotExists()
      .addColumn('entry_id', 'text', c => c.primaryKey()).addColumn('previous_published_at', 'text').execute();
    for (const item of timestamps) {
      await trx.updateTable('ec_posts').set({ published_at: item.after, version: sql`version + 1` }).where('id', '=', item.id).execute();
      await trx.insertInto('hugo_publication_migrations').values({ entry_id: item.id, previous_published_at: item.before }).execute();
    }
    const schema = new SchemaRegistry(trx);
    const collection = await schema.getCollection('posts');
    if (collection.dateField !== 'publishedAt') await schema.updateCollection('posts', { dateField: 'publishedAt' });
    const dateField = await schema.getField('posts', 'date');
    if (dateField && dateField.label !== 'Archived date (use publication date)') await schema.updateField('posts', 'date', { label: 'Archived date (use publication date)' });
    await applySeed(trx, { version: '1', defaultLocale: 'en', settings, menus: missingMenus, widgetAreas: missingAreas }, { includeContent: false, onConflict: 'skip' });
    return report;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [filename, flag] = process.argv.slice(2);
  if (!filename || (flag && flag !== '--apply')) throw Error('Usage: migrate-site.mjs <existing-local-sqlite-file> [--apply]');
  await stat(filename);
  const seed = JSON.parse(await readFile(new URL('../generated/site-seed.json', import.meta.url), 'utf8'));
  const db = new Kysely({ dialect: createDialect({ url: `file:${resolve(filename)}` }) });
  try { console.log(JSON.stringify(await migrateSite(db, seed, { apply: flag === '--apply' }), null, 2)); }
  finally { await db.destroy(); }
}
