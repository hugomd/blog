import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { basename, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFragment } from 'parse5';
import sharp from 'sharp';
import { MediaRepository } from 'emdash';
import { catalog, files } from '../renderer/catalog.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const walk = node => [node, ...(node.childNodes || []).flatMap(walk)];
const text = node => node?.nodeName === '#text' ? node.value : (node?.childNodes || []).map(text).join('');
const attr = (node, name) => node.attrs?.find(a => a.name === name)?.value;
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex');
const formats = { jpeg: ['.jpg', 'image/jpeg'], png: ['.png', 'image/png'], gif: ['.gif', 'image/gif'], webp: ['.webp', 'image/webp'], avif: ['.avif', 'image/avif'], svg: ['.svg', 'image/svg+xml'] };

export function imageReferences(page, html) {
  if (page.metadata.draft || !page.path.startsWith('post/')) return [];
  const slug = page.metadata.slug || page.path.slice(5).replace(/(?:\.fr)?\.md$/, '');
  const base = `https://hugo.md/post/${slug}/`;
  const result = [];
  const add = (source, alt = '', caption = '') => {
    if (source) result.push({ url: new URL(source, base).href, post: page.path, slug, alt, caption });
  };
  for (const node of walk(parseFragment(html))) {
    if (node.tagName !== 'img') continue;
    let ancestor = node.parentNode, embedded = false;
    while (ancestor) {
      if (/(?:^|\s)(?:twitter-quote|pleroma-quote)(?:\s|$)/.test(attr(ancestor, 'class') || '')) embedded = true;
      ancestor = ancestor.parentNode;
    }
    if (embedded) continue;
    const caption = node.parentNode?.tagName === 'figure'
      ? text(node.parentNode.childNodes.find(n => n.tagName === 'figcaption')).trim() : '';
    add(attr(node, 'src'), attr(node, 'alt'), caption);
  }
  const { cover, useRelativeCover, coverAlt, coverCaption, title, images = [] } = page.metadata;
  if (cover) add(new URL(cover, useRelativeCover ? base : 'https://hugo.md/').href, coverAlt || title, coverCaption);
  for (const image of images) add(new URL(image, 'https://hugo.md/').href);
  return result;
}

export async function importImage(db, storage, reference, bytes) {
  const contentHash = `sha1:${hash('sha1', bytes)}`; // Same dedupe format as EmDash 1.7.0.
  const repo = new MediaRepository(db);
  const existing = await repo.findByContentHash(contentHash);
  if (existing) return { item: existing, created: false };
  const metadata = await sharp(bytes).metadata();
  const type = formats[metadata.format];
  if (!type || !metadata.width || !metadata.height) throw Error('Not a supported image');
  const [extension, mimeType] = type;
  const storageKey = `hugo-blog/${hash('sha256', bytes)}${extension}`;
  // Store bytes first. A failed DB write can be retried at this content-addressed
  // key; an existing library record (including author edits) is never replaced.
  await storage.upload({ key: storageKey, body: bytes, contentType: mimeType });
  const item = await repo.create({ filename: `${reference.slug}--${basename(new URL(reference.url).pathname)}`,
    storageKey, contentHash, mimeType, size: bytes.length,
    width: metadata.autoOrient?.width || metadata.width,
    height: metadata.autoOrient?.height || metadata.height,
    alt: reference.alt || undefined, caption: reference.caption || undefined });
  return { item, created: true };
}

export async function stageBlogMedia(directory, repository = root) {
  const { Kysely } = await import('kysely');
  const { createDialect } = await import('emdash/db/sqlite');
  const { runMigrations } = await import('emdash/db');
  const { LocalStorage } = await import('emdash/storage/local');
  await mkdir(directory, { recursive: true });
  const db = new Kysely({ dialect: createDialect({ url: `file:${join(directory, 'media.sqlite')}` }) });
  const storage = new LocalStorage({ directory: join(directory, 'objects'), baseUrl: '/_emdash/api/media/file' });
  try {
    await runMigrations(db);
    // npm test builds this independent Hugo reference, including real shortcode
    // expansion. Inspect rendered images, not image-looking text in code fences.
    const referenceRoot = join(repository, '.amp/in/orb-backup/hugo-reference/public');
    const rendered = new Map();
    for (const file of await files(referenceRoot)) {
      if (!file.endsWith('.html')) continue;
      const value = await readFile(join(referenceRoot, file), 'utf8');
      if (value.startsWith('{')) { const page = JSON.parse(value); rendered.set(page.path, page.html); }
    }
    const references = new Map();
    for (const page of (await catalog(repository)).filter(p => p.path.startsWith('post/'))) {
      if (!rendered.has(page.path)) throw Error(`Missing rendered post: ${page.path}; run npm test first`);
      for (const image of imageReferences(page, rendered.get(page.path))) {
        if (!references.has(image.url)) references.set(image.url, []);
        references.get(image.url).push(image);
      }
    }
    const report = { imported: [], unavailable: [] };
    for (const [url, uses] of references) {
      try {
        const parsed = new URL(url);
        let bytes;
        if (parsed.origin === 'https://hugo.md') {
          const name = decodeURIComponent(parsed.pathname).slice(1);
          for (const base of ['content', 'static']) {
            const basePath = await realpath(join(repository, base));
            try {
              const path = await realpath(join(basePath, name));
              const rel = relative(basePath, path);
              if (rel.startsWith('..') || isAbsolute(rel)) throw Error('Image escaped public source directory');
              bytes = await readFile(path); break;
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          if (!bytes) throw Error('Referenced image not found in content or static');
        } else {
          // Only the owner's historical screenshot host, never embed/avatar
          // hosts or arbitrary redirect targets. Redirects are reported, not
          // mistaken for images or followed to an unrelated page.
          if (parsed.hostname !== 'i.hugo.sx' || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) throw Error('External image needs review');
          parsed.protocol = 'https:';
          const response = await fetch(parsed, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
          if (!response.ok) { await response.body?.cancel(); throw Error(`Source returned HTTP ${response.status}${response.headers.get('location') ? ` → ${response.headers.get('location')}` : ''}`); }
          bytes = Buffer.from(await response.arrayBuffer());
        }
        const result = await importImage(db, storage, uses.find(i => i.alt || i.caption) || uses[0], bytes);
        report.imported.push({ source: url, uses, id: result.item.id, storageKey: result.item.storageKey, contentHash: result.item.contentHash, created: result.created });
      } catch (error) { report.unavailable.push({ source: url, posts: uses.map(i => i.post), reason: error.message }); }
    }
    const ids = [...new Set(report.imported.map(i => i.id))];
    const rows = ids.length ? await db.selectFrom('media').selectAll().where('id', 'in', ids).execute() : [];
    const quote = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replaceAll("'", "''")}'`;
    const sql = rows.map(({ rowid, ...row }) => `INSERT INTO media (${Object.keys(row).map(k => `"${k}"`).join(',')}) SELECT ${Object.values(row).map(quote).join(',')} WHERE NOT EXISTS (SELECT 1 FROM media WHERE content_hash=${quote(row.content_hash)} OR storage_key=${quote(row.storage_key)});`).join('\n');
    await writeFile(join(directory, 'insert-media.sql'), sql + '\n');
    await writeFile(join(directory, 'report.json'), JSON.stringify({ ...report, rows }, null, 2));
    console.log(JSON.stringify({ uniqueImages: rows.length, referencesImported: report.imported.length, unavailable: report.unavailable }));
    return { ...report, rows };
  } finally { await db.destroy(); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (!process.argv[2] || process.argv[2].startsWith('-')) throw Error('Usage: node scripts/import-blog-media.mjs <local-staging-directory>');
  await stageBlogMedia(resolve(process.argv[2]));
}
