import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ContentRepository, SchemaRegistry } from 'emdash';
import { applySeed } from 'emdash/seed';
import { catalog } from '../renderer/catalog.mjs';
import { ensureImportTable } from './finalize-metadata.mjs';

export const pageCollection = {
  slug: 'pages', label: 'Pages', labelSingular: 'Page', hasSeo: true,
  urlPattern: '/{slug}/', supports: ['drafts', 'revisions', 'preview'],
  fields: [
    { slug: 'title', label: 'Title', type: 'string', required: true },
    { slug: 'description', label: 'Description', type: 'text' },
    { slug: 'content', label: 'Content', type: 'portableText' },
    { slug: 'show_date', label: 'Show publication date', type: 'boolean' },
  ],
};

// Explicit public pages only; archive and taxonomy routes query live posts.
const paths = ['about.md', 'now.md', 'friends.md', 'reading.md', 'previously/april-2020.md', 'previously/may-2021.md'];
export async function importPages(db, root = fileURLToPath(new URL('../../', import.meta.url))) {
  const pages = (await catalog(root)).filter(page => paths.includes(page.path));
  if (pages.length !== paths.length) throw Error('A required public page is missing or unpublished');
  return db.transaction().execute(async trx => {
    await applySeed(trx, { version: '1', collections: [pageCollection] }, { includeContent: false, onConflict: 'skip' });
    const schema = new SchemaRegistry(trx);
    const collection = await schema.getCollection('pages');
    if (!collection.hasSeo) await schema.updateCollection('pages', { hasSeo: true });
    await ensureImportTable(trx);
    const imports = await trx.selectFrom('hugo_imports').selectAll().execute();
    const existing = await trx.selectFrom('ec_pages').select(['id', 'slug', 'locale']).execute();
    const repo = new ContentRepository(trx);
    const result = { created: 0, skipped: 0 };
    for (const page of pages) {
      const previous = imports.find(row => row.source_key === page.path);
      if (previous) {
        if (!existing.some(row => row.id === previous.entry_id && row.locale === 'en')) throw Error(`Missing imported page: ${page.path}`);
        result.skipped++; continue;
      }
      const slug = page.path.replace(/\.md$/, '');
      if (existing.some(row => row.slug === slug && row.locale === 'en')) throw Error(`Unrelated page already uses ${slug}`);
      const date = page.metadata.date && String(page.metadata.date);
      const entry = await repo.create({ type: 'pages', slug, locale: 'en', status: 'published',
        ...(date ? { publishedAt: new Date(date).toISOString() } : {}),
        data: { title: page.metadata.title, description: page.metadata.description || '', show_date: Boolean(date),
          content: [{ _type: 'hugoMarkdown', _key: 'source', source: page.source }] },
      });
      await trx.insertInto('hugo_imports').values({ entry_id: entry.id, source_key: page.path, original_published_at: date || null }).execute();
      result.created++;
    }
    return result;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [filename] = process.argv.slice(2);
  if (!filename || process.argv.length !== 3) throw Error('Usage: import-pages.mjs <existing-local-sqlite-file>');
  await stat(filename);
  const { Kysely } = await import('kysely');
  const { createDialect } = await import('emdash/db/sqlite');
  const db = new Kysely({ dialect: createDialect({ url: `file:${resolve(filename)}` }) });
  try { console.log(JSON.stringify(await importPages(db))); }
  finally { await db.destroy(); }
}
