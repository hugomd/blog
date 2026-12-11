import type { MiddlewareHandler } from 'astro';
import { ALL as photos } from './pages/photos/[...path]';
import { onRequest as routeCache } from './route-cache.mjs';

export const onRequest: MiddlewareHandler = async (context, next) => {
  const path = context.url.pathname;
  // Public photo delivery owns its storage, publication checks and like CSRF
  // checks. It does not use CMS users, plugins or page-layout data.
  // Keep protected albums and every CMS/admin route on the existing pipeline.
  if ((path === '/photos' || path.startsWith('/photos/')) && !path.startsWith('/photos/private/')) {
    context.cache.set(false);
    const response = await photos(context);
    response.headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
    // Preserve the security defaults normally added by EmDash middleware.
    for (const [name, value] of Object.entries({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'X-Frame-Options': 'SAMEORIGIN',
    })) if (!response.headers.has(name)) response.headers.set(name, value);
    return response;
  }
  return routeCache(context, next);
};
