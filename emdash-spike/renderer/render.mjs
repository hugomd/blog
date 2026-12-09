import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { catalog, files, invocations } from './catalog.mjs';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const headers = 'Accept: application/json\r\nUser-Agent: Hugo Static Site Generator\r\n';
const assetTypes = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.css': 'text/css', '.js': 'text/javascript', '.woff': 'font/woff', '.woff2': 'font/woff2', '.mp4': 'video/mp4' };
const outputTemplate = '{{ $tags := slice }}{{ range .Params.tags }}{{ $tags = $tags | append (dict "label" . "slug" (urlize .)) }}{{ end }}{{ dict "html" .Content "toc" .TableOfContents "tags" $tags | jsonify | safeHTML }}';

export async function createRenderer({ root = repo, work = join(repo, '.amp/in/orb-backup/hugo-renderer'), snapshots = {}, offline = false } = {}) {
  const hugo = process.env.HUGO_BINARY || join(root, 'bin/hugo');
  const { stdout: version } = await exec(hugo, ['version']);
  if (!version.startsWith('hugo v0.111.3-') || !version.includes('+extended')) throw Error('The renderer requires the repository’s Hugo 0.111.3 extended.');
  const config = parse(await readFile(join(root, 'config.yaml'), 'utf8'));
  const pages = await catalog(root);
  const templates = (await Promise.all(['layouts/shortcodes', 'layouts/_default/_markup', 'themes/simple', 'themes/hugo-shortcode-gallery'].map(async dir => {
    return Promise.all((await files(join(root, dir))).map(async name => [dir + '/' + name, await readFile(join(root, dir, name), 'base64')]));
  }))).flat();
  const revision = digest(JSON.stringify([version, config, templates, outputTemplate, pages.map(({ path, metadata }) => [path, metadata])]));
  const results = new Map();
  await mkdir(work, { recursive: true });

  async function social(source, cache) {
    cache = join(cache, 'filecache/getjson');
    const urls = new Set();
    for (const { name, values } of invocations(source)) {
      if (name === 'statictweet' && /^\d+$/.test(values[0])) urls.add(`https://cdn.syndication.twimg.com/tweet-result?id=${values[0]}`);
      if (name === 'pleroma') {
        // Only the public instance used by this repository is authorized for egress.
        if (values[0] !== 'soykaf.org' || !/^[a-zA-Z0-9]+$/.test(values[1])) throw Error('Unapproved Pleroma host or invalid status ID.');
        urls.add(`https://soykaf.org/api/v1/statuses/${values[1]}`);
      }
    }
    await mkdir(cache, { recursive: true });
    for (const url of urls) {
      const saved = join(work, 'social', digest(url) + '.json');
      let body = snapshots[url];
      if (!body) {
        try { body = JSON.parse(await readFile(saved, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (!body) {
        if (offline) throw Error(`Missing offline social snapshot: ${url}`);
        const fetchURL = new URL(url);
        if (fetchURL.hostname === 'cdn.syndication.twimg.com') {
          // The old template URL now returns {}. Fetch the same public payload
          // using Twitter's current syndication token, then seed Hugo's cache.
          const id = fetchURL.searchParams.get('id');
          fetchURL.searchParams.set('lang', 'en');
          fetchURL.searchParams.set('token', ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, ''));
        }
        const response = await fetch(fetchURL, { redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw Error(`Social embed unavailable (${response.status}): ${url}`);
        const text = await response.text();
        if (text.length > 2_000_000) throw Error('Social embed response is too large.');
        body = JSON.parse(text);
        if (url.includes('twimg.com') ? !body.user || !body.id_str : !body.account || !body.created_at) throw Error(`Social embed returned no usable content: ${url}`);
        await mkdir(dirname(saved), { recursive: true });
        await writeFile(saved, JSON.stringify(body));
      }
      // Hugo 0.111.3 tpl/data/resources.go keys getJSON by MD5(URL + request headers).
      // Keep the actual shortcode templates completely unchanged.
      const key = createHash('md5').update(url + headers).digest('hex');
      await writeFile(join(cache, key), JSON.stringify(body));
    }
    return [...urls];
  }

  async function render({ source, metadata = {}, sourcePath, slug = 'preview', locale = 'en', resources } = {}) {
    if (typeof source !== 'string' || source.length > 500_000) throw Error('Markdown must be a string under 500 KB.');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug) || !['en', 'fr'].includes(locale)) throw Error('Invalid page slug or locale.');
    if (sourcePath && !pages.some(page => page.path === sourcePath)) throw Error('Unknown public source path.');
    const path = sourcePath || `post/${slug}${locale === 'fr' ? '.fr' : ''}.md`;
    const key = digest(JSON.stringify([revision, source, metadata, path, slug, locale, resources]));
    if (results.has(key)) return results.get(key).result;
    const directory = join(work, key);
    const content = join(directory, 'content');
    const output = join(directory, 'public');
    const layouts = join(directory, 'layouts');
    await mkdir(content, { recursive: true });
    await mkdir(join(layouts, '_default'), { recursive: true });
    await cp(join(root, 'layouts/shortcodes'), join(layouts, 'shortcodes'), { recursive: true });
    await cp(join(root, 'layouts/_default/_markup'), join(layouts, '_default/_markup'), { recursive: true });
    await writeFile(join(layouts, '_default/single.html'), '');
    await writeFile(join(layouts, '_default/emdash.html'), outputTemplate);
    for (const page of pages) {
      const dest = join(content, page.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, `---\n${stringify({ ...page.metadata, layout: 'single', draft: false })}---\n`);
    }
    const resourcePage = pages.find(page => page.path === (resources || sourcePath));
    if (resources && !resourcePage) throw Error('Unknown public resource bundle.');
    if (resourcePage) {
      const original = join(root, 'content', resourcePage.path);
      const bundle = /(?:^|\/)index(?:\.fr)?\.md$/.test(resourcePage.path) ? dirname(original) : original.replace(/(?:\.fr)?\.md$/, '');
      try {
        await access(bundle);
        const target = /(?:^|\/)index(?:\.fr)?\.md$/.test(path) ? dirname(join(content, path)) : join(content, path.replace(/(?:\.fr)?\.md$/, ''));
        await cp(bundle, target, { recursive: true, filter: file => !/\.(md|markdown)$/.test(file) });
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const url = `${locale === 'fr' ? '/fr' : ''}/post/${slug}/`;
    const target = join(content, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `---\n${stringify({ ...metadata, slug, url, draft: false, layout: 'emdash', outputs: ['HTML'], aliases: [], _build: { render: 'always', list: 'always', publishResources: true } })}---\n${source}`);
    const allowedURLs = await social(source, join(directory, 'json'));
    const localConfig = { ...config, baseURL: 'https://renderer.invalid/', enableGitInfo: false, minify: { minifyOutput: false },
      relativeURLs: false, contentDir: content, layoutDir: layouts, themesDir: join(root, 'themes'),
      staticDir: [join(root, 'static')], resourceDir: join(directory, 'resources'), publishDir: output,
      disableKinds: ['home', 'section', 'taxonomy', 'term', 'RSS', 'sitemap', 'robotsTXT', '404'],
      caches: { getjson: { dir: join(directory, 'json'), maxAge: -1 } },
      security: { ...config.security, http: { urls: allowedURLs.length ? allowedURLs.map(u => '^' + u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') : ['none'], methods: ['GET'] } },
    };
    await writeFile(join(directory, 'config.yaml'), stringify(localConfig));
    try {
      await exec(hugo, ['--source', directory, '--config', join(directory, 'config.yaml'), '--quiet'], { timeout: 60000, maxBuffer: 2_000_000 });
    } catch (error) { throw Error(`Hugo render failed: ${error.stdout || error.stderr || error.message}`); }
    const result = JSON.parse(await readFile(join(output, url, 'index.html'), 'utf8'));
    const assets = new Map((await files(output)).filter(name => assetTypes[extname(name).toLowerCase()]).map(name => [name, join(output, name)]));
    result.html = result.html.replace(/\b(src|href|data-src)="([^"]+)"/g, (attribute, name, value) => {
      const resourceURL = new URL(value.replaceAll('&amp;', '&'), `https://renderer.invalid${url}`);
      const asset = decodeURIComponent(resourceURL.pathname.slice(1));
      return resourceURL.origin === 'https://renderer.invalid' && assets.has(asset)
        ? `${name}="/hugo-assets/${key}/${asset.split('/').map(encodeURIComponent).join('/')}"` : attribute;
    });
    result.key = key;
    // The private Worker persists these before returning HTML, so old pages'
    // assets survive container shutdown and renderer cache eviction.
    result.assets = [...assets.keys()];
    results.set(key, { result, assets });
    // Bound the in-memory cache; disk is disposable and never used for content lookup.
    if (results.size > 100) results.delete(results.keys().next().value);
    return result;
  }

  async function asset(key, name) {
    const file = results.get(key)?.assets.get(name);
    if (!file) return null;
    return { body: await readFile(file), type: assetTypes[extname(file).toLowerCase()] };
  }
  return { render, asset, pages, version: version.trim() };
}
