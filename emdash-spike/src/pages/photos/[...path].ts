import { env } from 'cloudflare:workers';
import shell from '../../../generated/photos.html?raw';
import fixtureShell from '../../../generated/photos-fixture.html?raw';
import catalog from '../../../generated/photos.json';
import { onRequest as likes } from '../../../../photo-access/likes.mjs';
import { onRequest as photos } from '../../photos/handler.mjs';
import { onRequest as privatePhotos, video } from '../../../../photo-access/handler.mjs';
import { deliveryBucket } from '../../photos/studio-storage.mjs';
import { studioGallery } from '../../photos/studio-gallery.mjs';
import script from '../../../public/spike/photos.js?raw';

export async function ALL({ request, params, locals }) {
  if (import.meta.env.DEV && import.meta.env.PHOTO_STUDIO_LOCAL) {
    const publicBucket = deliveryBucket(env.PHOTO_STUDIO_COORDINATOR, 'public');
    const privateBucket = deliveryBucket(env.PHOTO_STUDIO_COORDINATOR, 'protected');
    const path = params.path ?? '', read = ['GET', 'HEAD'].includes(request.method);
    const localEnv = { PUBLIC_PHOTOS: publicBucket, PROTECTED_PHOTOS: privateBucket, REACTIONS: env.REACTIONS,
      PUBLIC_PHOTO_MEDIA_URL: 'http://localhost:4321/photos/media',
      // Disposable local credentials only; compiled out of production builds.
      ALBUM_SESSION_SECRET: 'local-fixture-album-session-not-for-deployment',
      ASSETS: { fetch: async () => new Response(shell.replaceAll('https://photos.hugo.md/index.xml', '/photos/index.xml'),
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) } };
    if (path.startsWith('private/')) {
      const headers = new Headers(request.headers); headers.set('CF-Connecting-IP', '127.0.0.1');
      // The real gateway requires TLS. Emulate only loopback TLS termination;
      // preserve foreign origins so its CSRF checks still reject them.
      const url = new URL(request.url), originalOrigin = url.origin;
      url.protocol = 'https:';
      if (headers.get('Origin') === originalOrigin) headers.set('Origin', url.origin);
      return privatePhotos({ request: new Request(url, { method: request.method, headers,
        ...(read ? {} : { body: request.body, duplex: 'half' }) }), env: localEnv });
    }
    if (['index.xml', 'media/index.xml'].includes(path) || /^media\/photos\/[a-f0-9]{32}\/(640\.jpg|1280\.jpg|2560\.jpg|video\.mp4)$/.test(path)) {
      if (!read) return new Response(null, { status: 405 });
      if (path.endsWith('/video.mp4')) {
        try { return await video(request, publicBucket, path.split('/')[2]); }
        catch { return new Response(null, { status: 503 }); }
      }
      const key = path.replace(/^media\//, ''), object = await publicBucket.get(key);
      if (!object) return new Response(null, { status: 404 });
      if (request.method === 'HEAD') await object.body?.cancel();
      return new Response(request.method === 'HEAD' ? null : object.body, { headers: { 'Cache-Control': 'no-store',
        'Content-Type': key.endsWith('.xml') ? 'application/rss+xml' : key.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg' } });
    }
    return photos({ request, env: localEnv });
  }
  if (import.meta.env.PROD) return studioGallery(request, env, shell, script, locals.cfContext);
  const path = params.path ?? '';
  if (path.startsWith('likes')) return likes({ request, env: { REACTIONS: env.REACTIONS,
    PUBLIC_PHOTOS: { get: async () => ({ text: async () => JSON.stringify(catalog) }) } } });
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  if (path && !catalog.photos.some(photo => `${photo.id}/` === path || photo.id === path)) return new Response('Not found', { status: 404 });
  return new Response(request.method === 'HEAD' ? null : fixtureShell, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' } });
}
