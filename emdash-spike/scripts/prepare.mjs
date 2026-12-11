import { readFile, writeFile, mkdir, copyFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parse } from 'yaml';
import { validateSeed } from 'emdash/seed';
import sharp from 'sharp';
import { encode } from 'blurhash';
import { catalog as pageCatalog, inventory } from '../renderer/catalog.mjs';
import { metadataFields, tagTaxonomy } from '../src/embeds/metadata.mjs';
import { displayFields, legacyFields } from './finalize-metadata.mjs';
import { pageCollection } from './import-pages.mjs';
import { fingerprintAssets } from './fingerprint-assets.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const app = fileURLToPath(new URL('../', import.meta.url));
const output = join(app, 'generated');
const deployed = process.env.EMDASH_BETA === '1' || process.env.EMDASH_PRODUCTION === '1';
await mkdir(output, { recursive: true });
await mkdir(join(app, 'public/spike'), { recursive: true });
await writeFile(join(output, 'hugo-pages.json'), JSON.stringify((await pageCatalog(root)).map(({ path }) => ({ path }))));
await writeFile(join(output, 'shortcodes.json'), JSON.stringify(await inventory(root), null, 2));

const config = parse(await readFile(join(root, 'config.yaml'), 'utf8'));
const footer = (await readFile(join(root, 'layouts/partials/footer_links.html'), 'utf8'))
  .replace('{{ "/index.xml" | relURL }}', '/index.xml')
  .replace('{{ "/friends" | relURL }}', '/friends/');
const footerLinks = [...footer.matchAll(/<li><a href="([^"]+)">([^<]+)<\/a><\/li>/g)];
const footerScript = footer.match(/<script>[\s\S]*?<\/script>/)?.[0] || '';
const footerSpecial = footerLinks.reduce((html, [link]) => html.replace(link, ''), footer.replace(footerScript, ''));
const menus = Object.entries(config.languages).flatMap(([locale, language]) => [
  { name: 'primary', label: `Header (${locale})`, locale, items: [...language.menu.main].sort((a, b) => a.name.localeCompare(b.name))
    .map(item => ({ type: 'custom', label: item.name, url: item.url })) },
  { name: 'footer', label: `Footer (${locale})`, locale, items: footerLinks.map(([, url, label]) => ({ type: 'custom', label, url })) },
]);
const siteSeed = { version: '1', settings: { timezone: 'Australia/Melbourne', postsPerPage: config.paginate }, menus,
  widgetAreas: [{ name: 'footer', label: 'Below content', description: 'Shared across languages. Content, localized menus and recent posts; no sidebar.', widgets: [] }] };
await writeFile(join(output, 'site-seed.json'), JSON.stringify(siteSeed, null, 2));
const openring = await readFile(join(root, 'layouts/partials/openring_out.html'), 'utf8');
const i18n = Object.fromEntries(await Promise.all(Object.keys(config.languages).map(async locale =>
  [locale, parse(await readFile(join(root, `themes/simple/i18n/${locale}.yaml`), 'utf8'))])));
// Cloudflare Pages injected this Web Analytics beacon into every Hugo page.
const analytics = process.env.EMDASH_PRODUCTION === '1'
  ? `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "794443e15d524367b1376fe6c72b0d1e"}'></script>` : '';
await writeFile(join(output, 'blog-shell.json'), JSON.stringify({ languages: config.languages, paginate: config.paginate, footer, footerSpecial, footerScript, openring, i18n, analytics }));

// Deliberately allowlisted public examples; never enumerate the draft directory.
const examples = ['no-posts-in-2023', 'tailscale-split-dns', 'render-tweets-statically', 'pleroma-shortcode', 'this-blog-is-decentralised.fr', 'now-review-app-post',
  'bref-telstra-cloud-hack', 'kubernetes-and-traefik', 'switzerland-2022', 'the-fast-web'];
const posts = [];
for (const filename of examples) {
  const text = await readFile(join(root, `content/post/${filename}.md`), 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw Error(`Unsupported front matter: ${filename}`);
  const meta = parse(match[1]);
  if (meta.draft) throw Error(`Refusing draft fixture: ${filename}`);
  posts.push({ slug: meta.slug || filename.replace(/\.fr$/, ''), locale: filename.endsWith('.fr') ? 'fr' : 'en', status: 'published',
    data: { title: meta.title, date: String(meta.date), description: meta.description || '', source_key: filename, legacy_metadata: meta,
      content: [{ _type: 'hugoMarkdown', _key: 'source', source: match[2] }] } });
}
posts.unshift({ slug: 'emdash-embed-lab', status: 'published', data: { title: 'EmDash embed lab', date: '2026-12-07T00:00:00Z',
  description: 'Local compatibility fixtures, not a published blog post.', source_key: 'fixture:embed-lab', content: [
    { _type: 'hugoMarkdown', _key: 'intro', source: 'This is an editable **Hugo Markdown block**. An {{< sidenote "inline sidenote" 1 >}}The source survives EmDash save and publish.{{< /sidenote >}} stays inside its paragraph.\n\n{{< note >}}This compatibility block keeps Markdown as source; it is not native inline rich-text editing.{{< /note >}}\n\n{{< highlight js >}}\nconst message = "Rendered by Hugo and Chroma";\n{{< /highlight >}}\n\n{{< gist hugomd 09c8b65f71133663e8c871bee52fe3f9 >}}' },
    { _type: 'socialQuote', _key: 'quote', permalink: 'https://hugo.md/', author: 'Local demonstration fixture', quote: 'A saved quote renders without contacting a social network. This is sample text, not a quotation from a real post.' },
  ] } });
posts.unshift({ id: 'fixture-shortcode-parity', slug: 'shortcode-parity', status: 'published', data: {
  title: 'All ten Hugo shortcodes', date: '2026-12-07T00:00:00Z', description: 'Original templates, Chroma, social embeds and gallery.',
  source_key: 'photos/2022/new-york/index.md', legacy_metadata: { sequence: 17 },
  content: [{ _type: 'hugoMarkdown', _key: 'source', source: await readFile(join(app, 'test/fixtures/shortcodes.md'), 'utf8') }],
} });
const seed = { version: '1', meta: { name: 'Hugo local spike' }, settings: { title: 'Hugo’s Blog — local EmDash spike' },
  collections: [{ slug: 'posts', label: 'Posts', labelSingular: 'Post', hasSeo: true, dateField: 'publishedAt', urlPattern: '/post/{slug}/', supports: ['drafts', 'revisions', 'preview'], fields: [
    { slug: 'title', label: 'Title', type: 'string', required: true },
    { slug: 'description', label: 'Description', type: 'text' },
    { slug: 'content', label: 'Content', type: 'portableText' },
    ...metadataFields, ...displayFields,
  ] }, pageCollection], taxonomies: [tagTaxonomy], content: { posts } };
for (const post of posts) post.id ||= `fixture-${post.data.source_key.replaceAll(':', '-')}`;
// The CMS bootstrap owns schema only. Use the importer for fixture content too:
// applySeed assigns today's publication date and cannot store import identity.
const fixtures = { ...seed, collections: seed.collections.filter(c => c.slug === 'posts').map(c => ({ ...c, fields: [...c.fields, ...legacyFields] })) };
await writeFile(join(output, 'fixture-import.json'), JSON.stringify(fixtures, null, 2));
seed.content = {};
const validation = validateSeed(seed);
if (!validation.valid) throw Error(validation.errors.join('\n'));
await writeFile(join(output, 'seed.json'), JSON.stringify(deployed
  ? { ...seed, meta: { name: 'Hugo’s Blog' }, settings: { title: 'Hugo’s Blog' }, content: {} } : seed, null, 2));

const assetSources = {};
for (const [from, to] of [
  ['assets/js/photos.js', 'spike/photos.js'], ['assets/css/photos.css', 'spike/photos.css'],
  ['themes/simple/assets/css/style.css', 'spike/blog.css'],
  ['themes/simple/assets/css/sidenote.css', 'spike/sidenote.css'], ['themes/simple/assets/css/syntax.css', 'spike/syntax.css'],
  ['themes/simple/assets/js/quicklink.umd.js', 'js/quicklink.umd.js'],
  ['static/css/extra.css', 'css/extra.css'],
  ['static/img/favicon.png', 'img/favicon.png'],
  ['content/images/avatar.jpg', 'images/avatar.jpg'], ['content/images/avatar@2x.jpg', 'images/avatar@2x.jpg'],
  ...['nextdns-screenshot-light.png', 'nextdns-screenshot-dark.png'].map(name => [`content/post/tailscale-split-dns/${name}`, `post/tailscale-split-dns/${name}`]),
  ...['newsreader-variable-v2.woff2', 'newsreader-variable.woff2', 'newsreader-italic.woff2', 'newsreader-italic-v2.woff2', 'berkeleymono.woff2', 'libre-franklin-variable.woff', 'ccsymbols.woff2', 'ccsymbols.woff'].map(name => [`themes/simple/assets/fonts/${name}`, `fonts/${name}`]),
]) {
  const dest = join(app, 'public', to);
  await mkdir(join(dest, '..'), { recursive: true });
  await copyFile(join(root, from), dest);
  if (/\.(css|js|woff2?)$/.test(to)) assetSources[`/${to}`] = await readFile(dest);
}
assetSources['/photos/gallery.js'] = assetSources['/spike/photos.js'];
const assets = await fingerprintAssets(join(app, 'public'), assetSources);
await writeFile(join(output, 'assets.json'), JSON.stringify(assets, null, 2));
// Keep Hugo's inline theme CSS, with the same hashed font URLs as its preloads.
await copyFile(join(app, 'public', assets['/spike/blog.css']), join(output, 'blog.css'));

let shell = await readFile(join(root, 'layouts/partials/photos.html'), 'utf8');
shell = shell.replace(/\{\{ \$description :=[^]*?\}\}/, '')
  .replace(/\{\{ \$font :=[^]*?\}\}/, '').replace(/\{\{ \$style :=[^]*?\}\}/, '').replace(/\{\{ \$script :=[^]*?\}\}/, '');
const replacements = { '.Title': 'Photostream', '.Site.Title': 'Hugo’s Blog', '$description': 'Photographs, videos and albums by Hugo, from travels and everyday life.', '.Permalink': 'https://hugo.md/photos/',
  '"images/avatar.jpg" | absURL': 'https://hugo.md/images/avatar.jpg', '"img/favicon.png" | relURL': '/favicon.ico',
  '$font.RelPermalink': assets['/fonts/newsreader-variable-v2.woff2'], '$style.RelPermalink': assets['/spike/photos.css'], '$script.RelPermalink': assets['/spike/photos.js'],
  '.Params.photoAlbum': '', '"/" | relURL': '/', '"photos/" | relURL': '/photos/' };
for (const [key, value] of Object.entries(replacements)) shell = shell.replaceAll(`{{ ${key} }}`, value);
const inlineAssets = [...shell.matchAll(/\{\{ \(resources.Get "([^\"]+)"\).Content \| safe(?:HTML|JS) \}\}/g)];
for (const [token, path] of inlineAssets) {
  const content = await readFile(join(root, 'assets', path), 'utf8');
  shell = shell.replace(token, () => content);
}
if (shell.includes('{{')) throw Error('Unconverted gallery template expression');
shell = shell.replace('</body>', `${analytics}</body>`);
await writeFile(join(output, 'photos.html'), shell.replaceAll('https://photos.hugo.md/index.json', '/photos/index.json'));
if (deployed) {
  await rm(join(app, 'public/spike/photos'), { recursive: true, force: true });
  await rm(join(app, 'public/spike/photos.json'), { force: true });
  await writeFile(join(output, 'photos.json'), JSON.stringify({ version: 1, photos: [], albums: [] }));
  await writeFile(join(output, 'photos-fixture.html'), '');
  console.log('Prepared deployment assets and schema without development content or photo fixtures.');
  process.exit(0);
}
shell = shell.replaceAll('https://photos.hugo.md/index.json', '/spike/photos.json')
  .replace('<main id="main"', '<p style="margin:12px;font:13px system-ui;color:#aaa">LOCAL FIXTURES · Existing gallery, not the live photo catalog</p><main id="main"');
await writeFile(join(output, 'photos-fixture.html'), shell);

const photos = [];
for (const [i, name] of ['1.JPG', '4.JPG', '9.jpg', '16.JPG'].entries()) {
  const id = String(i + 1).padStart(32, '0');
  const path = join(root, 'content/photos/2022/new-york/images', name);
  const dir = join(app, 'public/spike/photos', id);
  await mkdir(dir, { recursive: true });
  let dimensions;
  for (const size of [640, 1280, 2560]) {
    dimensions = await sharp(path).rotate().resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true }).jpeg().toFile(join(dir, `${size}.jpg`));
  }
  // Match Photo Studio: hash a small copy of the oriented public preview.
  const preview = await sharp(join(dir, '640.jpg')).resize({ width: 32, height: 32, fit: 'inside' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const blurhash = encode(new Uint8ClampedArray(preview.data), preview.info.width, preview.info.height, 4, 3);
  photos.push({ id, alt: `New York — fixture ${i + 1}`, caption: 'Explicitly selected repository photograph; generated derivatives strip source metadata.', tags: ['fixture', 'new-york'],
    width: dimensions.width, height: dimensions.height, blurhash, capturedDate: '2022-01-01', uploadedAt: '2026-12-07T00:00:00Z', exif: {},
    thumbnail: `/spike/photos/${id}/640.jpg`, src: `/spike/photos/${id}/2560.jpg` });
}
const catalog = { version: 1, photos, albums: [{ id: 'fixture-album', slug: 'new-york-2022', title: 'New York · fixtures', description: 'Curated order differs from the stream.', photoIds: [photos[2].id, photos[0].id, photos[3].id], coverId: photos[2].id }] };
await writeFile(join(output, 'photos.json'), JSON.stringify(catalog));
await writeFile(join(app, 'public/spike/photos.json'), JSON.stringify(catalog));
console.log(`Prepared ${posts.length} posts and ${photos.length} photo fixtures; no remote reads or writes.`);
