import test from 'node:test';
import assert from 'node:assert/strict';
import { AstroCache, applyCacheHeaders } from '../node_modules/astro/dist/core/cache/runtime/cache.js';
import routeCache, { onRequest } from '../src/route-cache.mjs';

// Exercise the real Astro cache directives/provider, not a mock of cache.set.
async function render({ path = '/', method = 'GET', headers, status = 200,
  responseHeaders, optedIn = true, user } = {}) {
  const request = new Request(`https://blog.example${path}`, { method, headers });
  const cache = new AstroCache(routeCache());
  const response = await onRequest({ request, url: new URL(request.url), cache,
    locals: { user, publicBlogCache: optedIn } }, async () => {
    // Layouts run inside middleware and can re-enable an opted-out cache.
    cache.set({ maxAge: 86400, tags: ['posts'] });
    return new Response(status === 304 ? null : 'Published content', { status, headers: responseHeaders });
  });
  applyCacheHeaders(cache, response, request);
  return response;
}

test('public page/feed caching separates sessions and retains browser revalidation', async () => {
  for (const path of ['/', '/?page=2', '/fr/', '/post/example/', '/index.xml', '/fr/index.xml']) {
    const response = await render({ path, responseHeaders: { Vary: 'Accept-Encoding' } });
    assert.equal(await response.text(), 'Published content');
    assert.equal(response.headers.get('Cloudflare-CDN-Cache-Control'), 'public, max-age=86400, must-revalidate');
    assert.deepEqual(new Set(response.headers.get('Vary').split(/,\s*/)),
      new Set(['Accept-Encoding', 'Cookie', 'Authorization', 'Host']));
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=0, must-revalidate');
    assert.ok(response.headers.get('Cache-Tag').split(',').includes('posts'));
  }
  const feed = await render({ path: '/index.xml', responseHeaders: { 'Cache-Control': 'public, max-age=3600' } });
  assert.equal(feed.headers.get('Cache-Control'), 'public, max-age=3600', 'Existing feed-reader freshness is preserved');
  assert.equal((await render({ method: 'HEAD' })).headers.get('Cloudflare-CDN-Cache-Control'), 'public, max-age=86400, must-revalidate');
});

test('streamed blog layouts finish before cache headers are committed; failed renders are not cached', async () => {
  for (const routePattern of ['/', '/page/[page]', '/fr/page/[page]', '/tags', '/fr/tags'])
  for (const [fails, personal] of [[false, false], [true, false], [false, true]]) {
    const request = new Request('https://blog.example/', { headers: personal ? { Cookie: 'astro-session=owner' } : {} });
    const cache = new AstroCache(routeCache()), locals = {};
    const render = () => onRequest({ request, url: new URL(request.url), routePattern, cache, locals }, async () =>
      new Response(new ReadableStream({ pull(controller) {
        locals.publicBlogCache = true;
        cache.set({ maxAge: 86400, tags: ['posts', 'emdash:menu:widget'] });
        if (fails) controller.error(new Error('Widget render failed'));
        else { controller.enqueue(new TextEncoder().encode('Complete blog and widgets')); controller.close(); }
      } }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'text/html' } }));
    if (fails) await assert.rejects(render, /Widget render failed/);
    else {
      const response = await render();
      applyCacheHeaders(cache, response, request);
      assert.equal(response.headers.get('Cloudflare-CDN-Cache-Control'), personal ? 'no-store' : 'public, max-age=86400, must-revalidate');
      if (personal) assert.equal(response.headers.get('Cache-Tag'), null);
      else assert.ok(response.headers.get('Cache-Tag').includes('emdash:menu:widget'));
      assert.equal(await response.text(), 'Complete blog and widgets');
    }
  }
});

test('private requests, failures and routes outside the blog never populate the route cache', async () => {
  const personal = [
    { headers: { Cookie: 'astro-session=valid-session' } },
    { headers: { Cookie: 'emdash-edit-mode=true' } },
    { headers: { Cookie: 'unrecognized-cookie=1' } },
    { headers: { Authorization: 'Bearer synthetic-token' } },
    { path: '/post/example/?_preview=valid-or-invalid' },
    { path: '/index.xml?_preview=' },
    { path: '/?_edit' },
    { user: { id: 'owner' } },
  ];
  for (const options of personal) {
    const response = await render(options);
    assert.equal(response.headers.get('Cloudflare-CDN-Cache-Control'), 'no-store', JSON.stringify(options));
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.headers.get('Cache-Tag'), null);
  }
  for (const options of [
    ...[301, 302, 304, 404, 500, 503].map(status => ({ status })),
    ...['POST', 'PUT', 'DELETE'].map(method => ({ method })),
    { responseHeaders: { 'Cache-Control': 'no-store' } },
    { responseHeaders: { 'Cache-Control': 'private, max-age=0' } },
    ...['/photos/', '/photos/private/album/', '/photos/likes', '/_emdash/admin', '/ia-writer/']
      .map(path => ({ path, optedIn: false })),
  ]) {
    const response = await render(options);
    assert.equal(response.headers.get('Cloudflare-CDN-Cache-Control'), 'no-store', JSON.stringify(options));
    assert.equal(response.headers.get('Cache-Tag'), null);
  }
});
