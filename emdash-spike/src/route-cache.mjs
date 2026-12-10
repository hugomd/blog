import cloudflareCache from '@astrojs/cloudflare/cache/provider';

export default function routeCache() {
  const provider = cloudflareCache();
  return { ...provider, setHeaders(options, request) {
    const headers = provider.setHeaders(options, request);
    // Cloudflare otherwise serves expired responses indefinitely on errors.
    // Keep unpublication bounded even when a purge or subsequent render fails.
    if (headers.has('Cloudflare-CDN-Cache-Control')) headers.append('Cloudflare-CDN-Cache-Control', 'must-revalidate');
    return headers;
  } };
}

const blogPages = new Set(['/', '/fr', '/archive', '/fr/archive', '/post/[slug]',
  '/fr/post/[slug]', '/tags/[slug]', '/fr/tags/[slug]', '/[...slug]',
  '/page/[page]', '/fr/page/[page]', '/tags', '/fr/tags']);

// Run outside EmDash so the final decision also covers redirects, errors,
// previews and any cache directives added by layouts during rendering.
export async function onRequest(context, next) {
  const response = await next();
  if (!context.cache.enabled) return response;
  const { request, url, cache, locals } = context;
  const personal = request.headers.has('Cookie') || request.headers.has('Authorization')
    || url.searchParams.has('_preview') || url.searchParams.has('_edit') || locals.user;
  const eligible = !personal && ['GET', 'HEAD'].includes(request.method) && response.status === 200
    && !/\b(private|no-store)\b/i.test(response.headers.get('Cache-Control') || '');
  // Astro returns a stream before nested layouts run. Finish blog HTML before
  // committing headers, so late layouts cannot undo a private-response opt-out
  // and late render failures cannot populate the cache. Media keeps streaming.
  const body = response.body && blogPages.has(context.routePattern)
    && response.headers.get('Content-Type')?.startsWith('text/html') ? await response.arrayBuffer() : response.body;
  const result = new Response(body, response);
  if (!locals.publicBlogCache || !eligible) {
    cache.set(false);
    result.headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
    if (personal) result.headers.set('Cache-Control', 'private, no-store');
  } else if (cache.options.maxAge !== undefined) {
    // Workers Caching looks up entries before middleware runs. Vary prevents
    // an anonymous hit from swallowing a later session or authorization check.
    // Host matters because canonical/feed links use the request origin.
    result.headers.append('Vary', 'Cookie, Authorization, Host');
    if (!result.headers.has('Cache-Control')) result.headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  }
  return result;
}
