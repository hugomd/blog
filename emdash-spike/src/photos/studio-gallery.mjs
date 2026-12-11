import { onRequest as photos } from './handler.mjs';
import { deliveryBucket } from './studio-storage.mjs';
import { onRequest as privatePhotos, video } from '../../../photo-access/handler.mjs';
import { rss } from '../../photo-studio-backend/coordinator/catalog.mjs';
import assets from '../../generated/assets.json' with { type: 'json' };

export async function studioGallery(request, env, shell, script, context) {
  const url = new URL(request.url);
  const catalog = url.pathname === '/photos/index.json';
  const image = /^\/photos\/media\/photos\/[a-f0-9]{32}\/(640|1280|2560)\.jpg$/.test(url.pathname);
  const html = (url.pathname === '/photos/' || /^\/photos\/[a-f0-9]{32}\/$/.test(url.pathname))
    && !url.search && !request.headers.has('Cookie') && !request.headers.has('Authorization');
  if ((!catalog && !image && !html) || !['GET', 'HEAD'].includes(request.method)
    || !env.PHOTO_STUDIO_COORDINATOR || !env.ALBUM_SESSION_SECRET)
    return serveGallery(request, env, shell, script);

  // Only published public content enters this cache. HTML is anonymous and
  // query-free; likes, protected albums, errors and partial videos stay uncached.
  url.search = '';
  const key = new Request(url), cache = globalThis.caches?.default;
  let response;
  try { response = await cache?.match(key); }
  catch (error) { console.warn('Public photo cache read failed', error); }
  // Bound HTML staleness even if an edge cache rewrites its freshness headers.
  if (html && response && !(Number(response.headers.get('X-Photo-HTML-Expires')) > Date.now())) {
    await response.body?.cancel();
    response = undefined;
  }
  const hit = !!response;
  if (!response) {
    response = await serveGallery(new Request(request, { method: 'GET' }), env, shell, script);
    if (response.status === 200) {
      response.headers.delete('CDN-Cache-Control');
      // Library publication rejects changed bytes at an existing photo ID.
      // Public copies can remain cached after archive/delete, as on production.
      response.headers.set('Cache-Control', image ? 'public, max-age=31536000, immutable' : 'public, max-age=30, must-revalidate');
      if (html) response.headers.set('X-Photo-HTML-Expires', String(Date.now() + 30_000));
      if (catalog) {
        const body = await response.text();
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
        response.headers.set('ETag', `"${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}"`);
        response = new Response(body, response);
      }
      if (cache) {
        const write = cache.put(key, response.clone()).catch(error => console.warn('Public photo cache write failed', error));
        if (context) context.waitUntil(write);
        else await write;
      }
    }
  }
  const headers = new Headers(response.headers);
  if (html) {
    // One short-lived Worker cache only; browsers and outer CDN caches must not
    // extend it. Keep the same private/error response policy as the gateway.
    headers.set('Cache-Control', 'no-store');
    headers.set('CDN-Cache-Control', 'no-store');
    headers.delete('X-Photo-HTML-Expires');
  }
  headers.set('X-Photo-Cache', hit ? 'HIT' : 'MISS');
  const etag = headers.get('ETag');
  const unchanged = response.status === 200 && etag && request.headers.get('If-None-Match')?.split(',')
    .some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag);
  if (unchanged || request.method === 'HEAD') {
    await response.body?.cancel();
    if (unchanged) headers.delete('Content-Length');
    return new Response(null, { status: unchanged ? 304 : response.status, headers });
  }
  return new Response(response.body, { status: response.status, headers });
}

// Use the migrated library. Adapt published delivery URLs
// without rewriting stored catalogs or publishing pending Studio edits.
async function serveGallery(request, env, shell, script) {
  const original = new URL(request.url);
  if (!env.PHOTO_STUDIO_COORDINATOR || !env.ALBUM_SESSION_SECRET) return new Response(null, { status: 503 });
  const read = ['GET', 'HEAD'].includes(request.method);
  const base = '/photos';
  if (original.pathname === base) {
    original.pathname += '/';
    return new Response(null, { status: 308, headers: { Location: original.href } });
  }
  if (!original.pathname.startsWith(`${base}/`)) return new Response(null, { status: 404 });
  const path = original.pathname.slice(base.length + 1);
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    ...(env.PUBLIC_INDEXING === 'true' ? {} : { 'X-Robots-Tag': 'noindex, nofollow' }) };
  if (path === 'gallery.js') return new Response(read && request.method !== 'HEAD'
    ? script : null,
  { status: read ? 200 : 405, headers: { ...headers, 'Content-Type': 'text/javascript' } });
  const storedPublicBucket = deliveryBucket(env.PHOTO_STUDIO_COORDINATOR, 'public');
  const publicBucket = { ...storedPublicBucket, async get(key, options) {
    const object = await storedPublicBucket.get(key, options);
    if (!object || key !== 'index.json') return object;
    const catalog = await object.json();
    for (const photo of catalog.photos || []) for (const field of ['src', 'thumbnail']) {
      // Restored publications can still contain beta URLs. Rebase delivery
      // fields only; do not republish drafts or rewrite captions/external links.
      for (const source of new Set([original.origin, 'https://beta.hugo.md'])) for (const prefix of ['/photos', '/studio-photos']) {
        const old = `${source}${prefix}/media/`;
        if (photo[field]?.startsWith(old)) photo[field] = `${original.origin}${base}/media/${photo[field].slice(old.length)}`;
      }
    }
    return new Response(JSON.stringify(catalog));
  } };
  const protectedBucket = deliveryBucket(env.PHOTO_STUDIO_COORDINATOR, 'protected');
  const feed = path === 'index.xml' || path === 'media/index.xml';
  if (feed || /^media\/photos\/[a-f0-9]{32}\/(640\.jpg|1280\.jpg|2560\.jpg|video\.mp4)$/.test(path)) {
    if (!read) return new Response(null, { status: 405, headers });
    try {
      if (feed) {
        const object = await publicBucket.get('index.json');
        if (!object) return new Response(null, { status: 503, headers });
        const xml = rss(await object.json(), `${original.origin}${base}`, `${original.origin}${base}/media`);
        return new Response(request.method === 'HEAD' ? null : xml, { headers: { ...headers, 'Content-Type': 'application/rss+xml' } });
      }
      if (path.endsWith('/video.mp4')) return await video(request, publicBucket, path.split('/')[2]);
      const object = await publicBucket.get(path.replace(/^media\//, ''));
      if (!object) return new Response(null, { status: 404, headers });
      if (request.method === 'HEAD') await object.body?.cancel();
      return new Response(request.method === 'HEAD' ? null : object.body, { headers: { ...headers,
        'Content-Type': 'image/jpeg', 'Content-Length': String(object.size), 'ETag': `"${object.etag}"` } });
    } catch { return new Response(null, { status: 503, headers }); }
  }
  const url = new URL(original); url.pathname = `/photos/${path}`;
  const forwarded = new Request(url, request);
  const gatewayEnv = {
    PUBLIC_PHOTOS: publicBucket, PROTECTED_PHOTOS: protectedBucket, REACTIONS: env.REACTIONS,
    PUBLIC_INDEXING: env.PUBLIC_INDEXING,
    ALBUM_SESSION_SECRET: env.ALBUM_SESSION_SECRET,
    PUBLIC_PHOTO_MEDIA_URL: `${original.origin}${base}/media`,
    ASSETS: { fetch: async () => new Response(shell.replace(assets['/spike/photos.js'], assets[`${base}/gallery.js`])
      .replaceAll('https://photos.hugo.md/index.xml', `${base}/index.xml`),
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) },
  };
  const response = await (path.startsWith('private/') ? privatePhotos : photos)({ request: forwarded, env: gatewayEnv });
  const resultHeaders = new Headers(response.headers);
  const translate = text => text.replaceAll('https://hugo.md/photos/', `${original.origin}${base}/`)
    .replaceAll('"/photos/', `"${base}/`).replaceAll("'/photos/", `'${base}/`);
  if (resultHeaders.has('Location')) {
    const target = new URL(resultHeaders.get('Location'), original);
    if (target.origin === original.origin && target.pathname.startsWith('/photos/')) target.pathname = target.pathname.replace('/photos/', `${base}/`);
    resultHeaders.set('Location', target.href);
  }
  if (resultHeaders.has('Set-Cookie')) resultHeaders.set('Set-Cookie', resultHeaders.get('Set-Cookie').replace('Path=/photos/', `Path=${base}/`));
  const type = resultHeaders.get('Content-Type') || '';
  const text = request.method !== 'HEAD' && (type.includes('text/html') || type.includes('application/json'));
  if (text) resultHeaders.delete('Content-Length');
  if (env.PUBLIC_INDEXING !== 'true') resultHeaders.set('X-Robots-Tag', 'noindex, nofollow');
  let body = response.body;
  if (text && type.includes('application/json')) {
    const value = await response.json();
    for (const photo of value.photos || []) for (const key of ['src', 'thumbnail']) {
      if (photo[key]?.startsWith('/photos/')) photo[key] = photo[key].replace('/photos/', `${base}/`);
    }
    body = JSON.stringify(value);
  } else if (text) body = translate(await response.text());
  return new Response(body, { status: response.status, headers: resultHeaders });
}
