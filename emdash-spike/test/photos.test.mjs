import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { isBlurhashValid } from 'blurhash';
import { onRequest } from '../src/photos/handler.mjs';
import { studioGallery } from '../src/photos/studio-gallery.mjs';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assets from '../generated/assets.json' with { type: 'json' };

test('local photostream fixtures deliver distinct valid 4×3 BlurHashes for every photo', async () => {
  const generated = JSON.parse(await readFile(new URL('../generated/photos.json', import.meta.url)));
  const delivered = JSON.parse(await readFile(new URL('../public/spike/photos.json', import.meta.url)));
  assert.deepEqual(delivered, generated);
  assert.equal(delivered.photos.length, 4);
  for (const photo of delivered.photos) {
    assert.equal(isBlurhashValid(photo.blurhash || '').result, true, photo.id);
    assert.equal(photo.blurhash[0], 'L', '4×3 components, matching Photo Studio');
  }
  assert.equal(new Set(delivered.photos.map(photo => photo.blurhash)).size, 4, 'Each placeholder describes its own photograph');
});

const imageID = 'a'.repeat(32), videoID = 'b'.repeat(32), albumID = 'c'.repeat(32);
const origin = 'https://beta.hugo.md';
const shell = '<html><head><title>Photostream :: Hugo’s Blog</title></head><body data-album="" data-manifest="/photos/index.json">Gallery</body></html>';
function fixture() {
  const catalog = { version: 1, photos: [
    { id: videoID, kind: 'video', duration: 4, width: 640, height: 360, blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj', thumbnail: `https://photos.example/photos/${videoID}/640.jpg`, src: `https://photos.example/photos/${videoID}/video.mp4` },
    { id: imageID, alt: 'A public photograph', caption: 'A caption', width: 360, height: 640, blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj', thumbnail: `https://photos.example/photos/${imageID}/640.jpg`, src: `https://photos.example/photos/${imageID}/2560.jpg` },
  ], albums: [{ id: albumID, slug: 'new-york-2022', photoIds: [imageID, videoID] }] };
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE photo_likes(photo_id TEXT PRIMARY KEY, count INTEGER NOT NULL)');
  const env = {
    PUBLIC_PHOTOS: { get: async () => new Response(JSON.stringify(catalog)), put() { throw Error('Public storage must remain read-only'); } },
    get PROTECTED_PHOTOS() { throw Error('Protected storage must not be read'); },
    ASSETS: { fetch: async () => new Response(shell, { headers: { 'Content-Type': 'text/html' } }) },
    REACTIONS: { prepare(sql) { const statement = db.prepare(sql.replaceAll('?1', '?')); return {
      all: async () => ({ results: statement.all() }),
      bind: (...values) => ({ first: async column => statement.get(...values)[column] }),
    }; } },
  };
  const call = (path, init) => onRequest({ request: new Request(origin + path, init), env });
  return { call, catalog, env, close: () => db.close() };
}

test('EmDash delivers the current public catalog and image/video previews without fixture fallback', async () => {
  const f = fixture();
  try {
    const manifest = await f.call('/photos/index.json');
    assert.equal(manifest.status, 200);
    assert.equal(manifest.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await manifest.json(), f.catalog);
    const stream = await (await f.call('/photos/')).text();
    assert.match(stream, new RegExp(`og:image" content="https://photos.example/photos/${videoID}/640.jpg`));
    assert.match(stream, /data-manifest="\/photos\/index.json"/);
    const page = await f.call(`/photos/${imageID}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>A public photograph :: Hugo’s Blog<\/title>/);
    assert.equal(await (await f.call(`/photos/${imageID}/`, { method: 'HEAD' })).text(), '');
    assert.match(await (await f.call(`/photos/${videoID}/`)).text(), new RegExp(`twitter:image" content="https://photos.example/photos/${videoID}/640.jpg`));
    f.catalog.photos.pop();
    assert.equal((await f.call(`/photos/${imageID}/`)).status, 404);
    assert.equal((await (await f.call('/photos/index.json')).json()).photos.length, 1);
    f.env.PUBLIC_PHOTOS.get = async () => null;
    assert.equal((await f.call('/photos/index.json')).status, 503);
    assert.equal((await f.call('/photos/')).status, 503);
  } finally { f.close(); }
});

test('EmDash preserves legacy album/deep links and routes private navigation only to the secure original gateway', async () => {
  const f = fixture();
  try {
    const legacy = await f.call(`/photos/2022/new-york/?photo=${imageID}`);
    assert.equal(legacy.status, 308);
    assert.equal(legacy.headers.get('location'), `${origin}/photos/${imageID}/#album/new-york-2022`);
    assert.match(await (await f.call('/photos/2022/new-york/')).text(), /data-album="new-york-2022"/);
    assert.equal((await f.call(`/photos/${imageID}`)).status, 308);
    assert.equal((await f.call('/photos/not-a-photo/')).status, 404);
    assert.equal((await f.call('/photos/index.json', { method: 'POST' })).status, 405);
    for (const path of [`/photos/private/${albumID}/`, `/photos/private/${albumID}/${imageID}/`]) {
      const response = await f.call(path);
      assert.equal(response.status, 307);
      assert.equal(response.headers.get('location'), 'https://hugo.md' + path);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(await response.text(), '');
    }
    for (const action of ['catalog', 'media/'+imageID+'/2560.jpg', 'login']) {
      assert.equal((await f.call(`/photos/private/${albumID}/${action}`, { method: action === 'login' ? 'POST' : 'GET' })).status, 404);
    }
  } finally { f.close(); }
});

test('EmDash likes use its own database, same-origin authorization and the current public membership', async () => {
  const f = fixture();
  try {
    const like = (id, site = origin) => f.call(`/photos/likes/${id}`, { method: 'POST', headers: { Origin: site } });
    assert.deepEqual(await (await f.call('/photos/likes')).json(), { counts: {} });
    assert.equal((await like(imageID, 'https://other.example')).status, 403);
    assert.equal((await like(albumID)).status, 404);
    assert.deepEqual(await (await like(imageID)).json(), { count: 1 });
    assert.deepEqual(await (await f.call('/photos/likes')).json(), { counts: { [imageID]: 1 } });
    f.catalog.photos.pop();
    assert.equal((await like(imageID)).status, 404);
    assert.deepEqual(await (await f.call('/photos/likes')).json(), { counts: { [imageID]: 1 } });
  } finally { f.close(); }
});

for (const origin of ['https://beta.hugo.md', 'https://hugo.md']) test(`Studio gallery serves published media, feeds and sessions under ${origin}/photos`, async () => {
  const base = '/photos';
  const f = fixture(), key = 'd'.repeat(64), release = 'e'.repeat(32);
  for (const photo of f.catalog.photos) for (const field of ['src', 'thumbnail'])
    photo[field] = photo[field].replace('https://photos.example', 'https://beta.hugo.md/studio-photos/media');
  for (const photo of f.catalog.photos) Object.assign(photo, { uploadedAt: '2026-12-01T00:00:00Z', capturedDate: '2022-01-01', tags: [], exif: {} });
  f.catalog.photos[1].caption = '/photos/ is a caption, not a route: https://hugo.md/photos/ </script>';
  f.catalog.protectedRelease = release;
  const protectedCatalog = { version: 1, photos: f.catalog.photos, albums: [{ id: albumID, title: 'Private', slug: 'private', description: '',
    coverId: imageID, photoIds: [imageID], published: true, access: 'link', accessVersion: 'f'.repeat(32), linkHash: createHash('sha256').update(key).digest('hex') }] };
  const objects = new Map([
    ['/delivery/public/index.json', JSON.stringify(f.catalog)],
    [`/delivery/protected/releases/${release}.json`, JSON.stringify(protectedCatalog)],
    [`/delivery/protected/photos/${imageID}/640.jpg`, 'private image'],
    [`/delivery/public/photos/${imageID}/640.jpg`, 'public image'],
    [`/delivery/public/photos/${videoID}/video.mp4`, '0123456789'],
  ]);
  const env = { REACTIONS: f.env.REACTIONS, ALBUM_SESSION_SECRET: 'test-only-session-secret-at-least-32-chars',
    ...(origin === 'https://hugo.md' ? { PUBLIC_INDEXING: 'true' } : {}),
    PHOTO_STUDIO_COORDINATOR: { async fetch(url, options) {
      const body = objects.get(new URL(url).pathname);
      const range = options.headers['X-Photo-Range'] && JSON.parse(options.headers['X-Photo-Range']);
      return new Response(options.method === 'HEAD' ? null : range ? body?.slice(range.offset, range.offset + range.length) : body ?? null, { status: body === undefined ? 404 : 200,
        headers: { 'X-Photo-Size': String(body?.length || 0), 'X-Photo-ETag': 'test' } });
    } } };
  const script = await readFile(new URL('../public/spike/photos.js', import.meta.url), 'utf8');
  const galleryShell = await readFile(new URL('../generated/photos.html', import.meta.url), 'utf8');
  const call = (path, init) => studioGallery(new Request(`${origin}${base}/${path}`, init), env, galleryShell, script);
  try {
    const page = await call('');
    assert.equal(page.headers.get('x-robots-tag'), origin === 'https://hugo.md' ? null : 'noindex, nofollow');
    const html = await page.text();
    assert.ok(html.includes(`src="${assets[`${base}/gallery.js`]}"`));
    assert.ok(html.includes(`href="${assets['/spike/photos.css']}"`));
    assert.ok(html.includes(`url('${assets['/fonts/newsreader-variable-v2.woff2']}')`));
    assert.ok(html.includes(`data-manifest="${base}/index.json"`));
    assert.ok(html.includes(`${origin}${base}/media/photos/${imageID}/2560.jpg`));
    const publicCatalog = await (await call('index.json')).json();
    assert.equal(publicCatalog.photos[1].caption, f.catalog.photos[1].caption);
    assert.equal(publicCatalog.photos[1].src, `${origin}${base}/media/photos/${imageID}/2560.jpg`);
    const embedded = JSON.parse(/<script id="photo-catalog" type="application\/json">([\s\S]*?)<\/script>/.exec(html)[1]);
    assert.deepEqual(embedded, { version: 1, photos: publicCatalog.photos, albums: publicCatalog.albums });
    assert.doesNotMatch(html, /<link\b[^>]*\bas=["']?fetch/);
    assert.equal((await call(imageID)).headers.get('location'), `${origin}${base}/${imageID}/`);
    assert.ok((await (await call(`${imageID}/`)).text()).includes(`rel="canonical" href="${origin}${base}/${imageID}/"`));
    const legacyScript = await call('gallery.js');
    assert.equal(legacyScript.headers.get('cache-control'), 'no-store');
    const hashedScript = await readFile(new URL(`../public${assets[`${base}/gallery.js`]}`, import.meta.url), 'utf8');
    assert.equal(hashedScript, await legacyScript.text(), 'Static script must preserve namespace-specific navigation');
    assert.ok(hashedScript.includes(`'${base}/'`));
    for (const path of ['index.xml', 'media/index.xml']) {
      const feed = await call(path);
      assert.equal(feed.status, 200);
      assert.equal(feed.headers.get('x-robots-tag'), origin === 'https://hugo.md' ? null : 'noindex, nofollow');
      const xml = await feed.text();
      assert.ok(xml.includes(`<link>${origin}${base}/${imageID}/</link>`));
      assert.ok(xml.includes(`href="${origin}${base}/media/index.xml"`));
      assert.match(xml, /\/photos\/ is a caption, not a route/);
      assert.ok(!xml.includes(`<link>${origin}${base}/${videoID}/</link>`));
      assert.equal(await (await call(path, { method: 'HEAD' })).text(), '');
    }
    assert.equal((await call(`2022/new-york/?photo=${imageID}`)).headers.get('location'), `${origin}${base}/${imageID}/#album/new-york-2022`);
    assert.deepEqual(await (await call(`likes/${imageID}`, { method: 'POST', headers: { Origin: origin } })).json(), { count: 1 });
    assert.deepEqual(await (await call('likes')).json(), { counts: { [imageID]: 1 } });
    assert.equal(await (await call(`media/photos/${imageID}/640.jpg`)).text(), 'public image');
    const seek = await call(`media/photos/${videoID}/video.mp4`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(seek.status, 206);
    assert.equal(seek.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await seek.text(), '2345');
    assert.equal((await call(`media/originals/${imageID}`)).status, 404);
    assert.equal((await call(`private/${albumID}/catalog`)).status, 401);
    const login = { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) };
    assert.equal((await call(`private/${albumID}/login`, { ...login, headers: { ...login.headers, Origin: 'https://other.example' } })).status, 403);
    const response = await call(`private/${albumID}/login`, login);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('set-cookie').includes(`Path=${base}/private/${albumID}/`));
    const headers = { Cookie: response.headers.get('set-cookie').split(';')[0] };
    const privatePage = await call(`private/${albumID}/`, { headers });
    const privateHTML = await privatePage.text();
    assert.ok(privateHTML.includes(`src="${assets[`${base}/gallery.js`]}"`));
    assert.doesNotMatch(privateHTML, /id="photo-catalog"/);
    const catalog = await (await call(`private/${albumID}/catalog`, { headers })).json();
    assert.equal(catalog.photos[0].thumbnail, `${base}/private/${albumID}/media/${imageID}/640.jpg`);
    const privateImage = await call(`private/${albumID}/media/${imageID}/640.jpg`, { headers });
    assert.match(privateImage.headers.get('cache-control'), /no-store/);
    assert.match(privateImage.headers.get('x-robots-tag'), /noindex/);
    assert.equal(privateImage.headers.get('x-photo-cache'), null);
    assert.equal(await privateImage.text(), 'private image');
    assert.equal((await call(`private/${albumID}/media/${imageID}/640.jpg`)).status, 401);
  } finally { f.close(); }
});

test('public delivery caches immutable images and briefly caches public HTML and catalogs in the Workers runtime', { timeout: 60_000 }, async t => {
  const script = (await build({ stdin: { resolveDir: fileURLToPath(new URL('..', import.meta.url)), contents: `
    import { studioGallery } from './src/photos/studio-gallery.mjs';
    import { delivery } from './photo-studio-backend/coordinator/delivery.mjs';
    export default { fetch(request, env) {
      return studioGallery(request, { ...env, ALBUM_SESSION_SECRET: 'test-only-secret',
        PHOTO_STUDIO_COORDINATOR: { fetch: (url, init) => delivery(new Request(url, init), env) }
      }, ${JSON.stringify(shell.replace('Gallery', '<p id="status"></p><div id="stream" aria-busy="true"></div>'))}, '');
    } };
  ` }, bundle: true, write: false, platform: 'neutral', format: 'esm', external: ['node:*'] })).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script,
    compatibilityDate: '2026-12-07', compatibilityFlags: ['nodejs_compat'], r2Buckets: ['PUBLIC_DELIVERY', 'PROTECTED_DELIVERY'] }));
  t.after(() => mf.dispose());
  const bucket = await mf.getR2Bucket('PUBLIC_DELIVERY');
  const catalog = { version: 1, photos: [{ id: imageID, width: 1200, height: 800, alt: 'Before publication change', src: `${origin}/photos/media/photos/${imageID}/2560.jpg` }], albums: [] };
  await bucket.put('index.json', JSON.stringify(catalog));
  const key = `photos/${imageID}/640.jpg`, bytes = new Uint8Array([0, 17, 128, 255]);
  await bucket.put(key, bytes);
  const call = (path, init) => mf.dispatchFetch(`${origin}${path}`, init);
  const pageHead = await call('/photos/', { method: 'HEAD' });
  assert.equal(pageHead.status, 200);
  assert.equal(pageHead.headers.get('x-photo-cache'), 'MISS');
  assert.equal(await pageHead.text(), '');
  const page = await call('/photos/'), pageBody = await page.text();
  assert.equal(page.headers.get('x-photo-cache'), 'HIT');
  assert.equal(page.headers.get('cache-control'), 'no-store', 'Only the Worker cache can retain HTML');
  assert.equal(page.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(page.headers.get('x-photo-html-expires'), null);
  assert.match(pageBody, /data-photo="0"/);
  assert.match(pageBody, /Before publication change/);
  assert.equal((await call(`/photos/${imageID}/`)).headers.get('x-photo-cache'), 'MISS');
  assert.equal((await call(`/photos/${imageID}/`)).headers.get('x-photo-cache'), 'HIT');
  assert.equal((await call(`/photos/${videoID}/`)).status, 404);
  assert.equal((await call('/photos/?photo=' + imageID, { redirect: 'manual' })).status, 308, 'Query redirects must not hit cached HTML');
  assert.equal((await call('/photos/', { method: 'POST' })).status, 405);
  assert.equal((await call(`/photos/private/${albumID}/`, { redirect: 'manual' })).headers.get('x-photo-cache'), null);
  let tag;
  {
    const base = '/photos';
    const path = `${base}/media/${key}`;
    const head = await call(path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal(head.headers.get('content-length'), '4');
    assert.equal(head.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(head.headers.get('etag'), `"${createHash('md5').update(bytes).digest('hex')}"`);
    const image = await call(path);
    assert.equal(image.headers.get('x-photo-cache'), 'HIT');
    assert.deepEqual(new Uint8Array(await image.arrayBuffer()), bytes, 'HEAD must not cache an empty body');
    const unchanged = await call(path, { headers: { 'If-None-Match': `"other", W/${head.headers.get('etag')}` } });
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), '');
    assert.equal((await call(path, { headers: { 'If-None-Match': '"wrong"' } })).status, 200);
    assert.equal((await call(path, { method: 'POST' })).status, 405);
    const index = await call(`${base}/index.json`), body = await index.text();
    assert.equal(index.headers.get('cache-control'), 'public, max-age=30, must-revalidate');
    assert.equal(index.headers.get('cdn-cache-control'), null);
    assert.equal(index.headers.get('etag'), `"${createHash('sha256').update(body).digest('hex')}"`);
    assert.equal(JSON.parse(body).photos[0].src, `${origin}${base}/media/photos/${imageID}/2560.jpg`);
    tag = index.headers.get('etag');
    const checked = await call(`${base}/index.json`, { headers: { 'If-None-Match': tag } });
    assert.equal(checked.status, 304);
    assert.equal(checked.headers.get('x-photo-cache'), 'HIT');
    const missing = await call(`${base}/media/photos/${videoID}/640.jpg`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.equal((await call(`${base}/private/${albumID}/media/${imageID}/640.jpg`)).headers.get('x-photo-cache'), null);
  }
  for (const path of ['/studio-photos/', '/studio-photos/index.json', `/studio-photos/media/${key}`]) {
    const removed = await call(path);
    assert.equal(removed.status, 404);
    assert.equal(removed.headers.get('location'), null);
  }
  await bucket.put(`photos/${videoID}/640.jpg`, 'newly published');
  assert.equal(await (await call(`/photos/media/photos/${videoID}/640.jpg`)).text(), 'newly published', '404 must not hide a later publication');
  await bucket.delete(key);
  assert.deepEqual(new Uint8Array(await (await call(`/photos/media/${key}`)).arrayBuffer()), bytes, 'already-public cached copies survive deletion');
  catalog.photos = [];
  await bucket.put('index.json', JSON.stringify(catalog));
  assert.equal((await call('/photos/index.json', { headers: { 'If-None-Match': tag } })).status, 304);
  assert.equal(await (await call('/photos/')).text(), pageBody, 'Public HTML remains cached within its short TTL');
  for (const [path, headers] of [['/photos/?refresh=1', {}], ['/photos/', { Cookie: 'astro-session=test' }], ['/photos/', { Authorization: 'Bearer test' }]]) {
    const uncached = await call(path, { headers });
    assert.equal(uncached.headers.get('x-photo-cache'), null);
    assert.match(await uncached.text(), /No photographs published yet/);
  }
  catalog.photos = [{ id: videoID, width: 800, height: 1200, src: `${origin}/photos/media/photos/${videoID}/2560.jpg` }];
  await bucket.put('index.json', JSON.stringify(catalog));
  assert.equal((await call(`/photos/${videoID}/`)).status, 200, 'A missing page must not hide a later publication');
  catalog.photos = [];
  await bucket.put('index.json', JSON.stringify(catalog));
  await delay(31_000);
  const refreshed = await call('/photos/index.json', { headers: { 'If-None-Match': tag } });
  assert.equal(refreshed.status, 200, 'expired catalog must expose the publication change');
  assert.notEqual(refreshed.headers.get('etag'), tag);
  assert.deepEqual((await refreshed.json()).photos, []);
  const refreshedPage = await call('/photos/');
  assert.equal(refreshedPage.headers.get('x-photo-cache'), 'MISS');
  assert.match(await refreshedPage.text(), /No photographs published yet/);
  assert.equal((await call(`/photos/${imageID}/`)).status, 404, 'Expired photo HTML must stop exposing an unpublished photo');
});

test('public photo requests work without CMS initialization; private and admin routes still require it', async t => {
  const script = (await build({ stdin: { resolveDir: fileURLToPath(new URL('..', import.meta.url)), contents: `
    import { onRequest } from './src/request-middleware.ts';
    import routeCache from './src/route-cache.mjs';
    import { AstroCache, applyCacheHeaders } from './node_modules/astro/dist/core/cache/runtime/cache.js';
    export default { async fetch(request, env, cfContext) {
      const url = new URL(request.url), cache = new AstroCache(routeCache());
      const response = await onRequest({ request, url, cache, locals: { cfContext },
        params: { path: url.pathname.slice('/photos/'.length) }
      }, () => new Response('CMS unavailable', { status: 503 }));
      applyCacheHeaders(cache, response, request);
      return response;
    } };
  ` }, bundle: true, write: false, platform: 'neutral', format: 'esm',
  external: ['node:*', 'cloudflare:workers'],
  define: { 'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true' },
  plugins: [{ name: 'raw-assets', setup(build) {
    build.onResolve({ filter: /\?raw$/ }, args => ({ path: resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'raw' }));
    build.onLoad({ filter: /.*/, namespace: 'raw' }, async args => ({ contents: `export default ${JSON.stringify(await readFile(args.path, 'utf8'))}` }));
  } }] })).outputFiles[0].text;
  const catalog = { version: 1, photos: [{ id: imageID, alt: 'Published photograph',
    src: `${origin}/photos/media/photos/${imageID}/2560.jpg` }], albums: [] };
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script,
    compatibilityDate: '2026-12-07', compatibilityFlags: ['nodejs_compat'],
    bindings: { ALBUM_SESSION_SECRET: 'test-only-secret' },
    serviceBindings: { PHOTO_STUDIO_COORDINATOR: request => {
      const path = new URL(request.url).pathname;
      if (path === '/delivery/public/index.json') return new Response(JSON.stringify(catalog));
      if (path === `/delivery/public/photos/${imageID}/640.jpg`) return new Response('image bytes', {
        headers: { 'X-Photo-Size': '11', 'X-Photo-ETag': 'image-tag' },
      });
      return new Response(null, { status: 404 });
    } },
  }));
  t.after(() => mf.dispose());
  const call = (path, options) => mf.dispatchFetch(`${origin}${path}`, { redirect: 'manual', ...options });
  for (const headers of [{}, { Cookie: 'astro-session=unrecognized' }]) {
    const page = await call('/photos/', { headers });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Published photograph/);
    assert.equal(page.headers.get('Cache-Control'), 'no-store');
    assert.equal(page.headers.get('Cloudflare-CDN-Cache-Control'), 'no-store');
    assert.equal(page.headers.get('X-Frame-Options'), 'SAMEORIGIN');
    assert.equal(page.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(page.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.match(page.headers.get('Permissions-Policy'), /camera=\(\)/);
  }
  assert.deepEqual(await (await call('/photos/index.json')).json(), catalog);
  assert.equal(await (await call(`/photos/media/photos/${imageID}/640.jpg`)).text(), 'image bytes');
  assert.equal((await call(`/photos/${imageID}/`)).status, 200);
  assert.equal((await call(`/photos/${videoID}/`)).status, 404);
  assert.equal((await call('/photos')).status, 308);
  assert.equal(await (await call('/photos/', { method: 'HEAD' })).text(), '');
  assert.equal((await call('/photos/', { method: 'POST' })).status, 405);
  assert.equal((await call(`/photos/likes/${imageID}`, { method: 'POST', headers: { Origin: 'https://other.example' } })).status, 403);
  for (const path of ['/', '/photostream/', '/studio-photos/', '/_emdash/admin/', '/_emdash/api/plugins/photo-studio/',
    `/photos/private/${albumID}/`, `/photos/private/${albumID}/catalog`, `/photos/private/${albumID}/media/${imageID}/640.jpg`]) {
    const response = await call(path);
    assert.equal(response.status, 503, path);
    assert.equal(await response.text(), 'CMS unavailable', path);
  }
});
