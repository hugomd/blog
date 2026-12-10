import { onRequest as publicPhotos } from '../../../photo-access/public.mjs';
import { onRequest as likes } from '../../../photo-access/likes.mjs';

export async function onRequest(context) {
  const { request, env } = context;
  const headers = { 'Cache-Control': 'no-store', 'CDN-Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(env.PUBLIC_INDEXING === 'true' ? {} : { 'X-Robots-Tag': 'noindex, nofollow' }) };
  const url = new URL(request.url);
  const read = ['GET', 'HEAD'].includes(request.method);
  let response;
  if (url.pathname.startsWith('/photos/private/')) {
    headers['X-Robots-Tag'] = 'noindex, nofollow';
    // Keep the established password/share-link gateway and its host-only
    // sessions. HTTP redirects preserve an incoming fragment (including keys).
    // Never forward credentials or expose protected storage through this app.
    if (!read || !/^\/photos\/private\/[a-f0-9]{32}\/(?:[a-f0-9]{32}\/)?$/.test(url.pathname)) {
      return new Response(null, { status: 404, headers });
    }
    url.protocol = 'https:';
    url.host = 'hugo.md';
    return new Response(null, { status: 307, headers: { ...headers, Location: url.href, 'Referrer-Policy': 'no-referrer' } });
  }
  if (url.pathname === '/photos') {
    url.pathname = '/photos/';
    return new Response(null, { status: 308, headers: { ...headers, Location: url.href } });
  }
  if (url.pathname === '/photos/index.json') {
    if (!read) return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
    try {
      // This binding is the public delivery bucket, never originals or protected
      // releases. Same-origin delivery avoids changing the bucket's CORS policy.
      const object = await env.PUBLIC_PHOTOS.get('index.json');
      if (!object) throw Error('Public catalog unavailable');
      if (request.method === 'HEAD') await object.body?.cancel();
      return new Response(request.method === 'HEAD' ? null : object.body, { headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });
    } catch {
      return new Response(null, { status: 503, headers });
    }
  }
  if (url.pathname === '/photos/likes' || url.pathname.startsWith('/photos/likes/')) {
    response = await likes(context);
  } else {
    response = await publicPhotos({ ...context, next: async () => {
      if (url.pathname !== '/photos/2022/new-york/') return new Response(null, { status: 404 });
      if (!read) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
      const shell = await env.ASSETS.fetch(new Request(new URL('/photos/', url)));
      const html = (await shell.text()).replace('data-album=""', 'data-album="new-york-2022"');
      return new Response(request.method === 'HEAD' ? null : html, { status: shell.status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    } });
  }
  const result = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) result.headers.set(name, value);
  return result;
}
