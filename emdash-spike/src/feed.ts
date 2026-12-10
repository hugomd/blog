import type { APIContext } from 'astro';
import { env } from 'cloudflare:workers';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { getEmDashCollection } from 'emdash';
import { getDb } from 'emdash/runtime';
import { sql } from 'kysely';
import FeedBody from './components/FeedBody.astro';
import { postImports } from './imports.mjs';
import { projectMetadata } from './embeds/metadata.mjs';
import pages from '../generated/hugo-pages.json';
import shell from '../generated/blog-shell.json';

const xml = (value: string) => value.replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]!);

// EmDash 1.7's blog template owns its RSS route (there is no core RSS endpoint
// or full-text setting). Follow its latest-20/caching policy, retaining our
// locale URLs and full Portable Text rendering instead of excerpt-only items.
export async function feed({ url, request, locals, cache }: APIContext, locale: 'en' | 'fr' = 'en') {
  const { entries, error, cacheHint } = await getEmDashCollection('posts', { locale, limit: 20, orderBy: { published_at: 'desc', id: 'asc' } });
  if (error) throw error;
  const db = await getDb();
  const imports = await postImports(db, entries);
  const ids = entries.map(entry => entry.data.id);
  const captures = ids.length ? await db.selectFrom('_plugin_storage')
    .select(sql<string>`json_extract(data, '$.entryId')`.as('entryId'))
    .where('plugin_id', '=', 'ia-writer').where('collection', '=', 'captures')
    .where(sql<string>`json_extract(data, '$.entryId')`, 'in', ids).execute() : [];
  const capturedIds = new Set(captures.map(capture => capture.entryId));
  const container = await AstroContainer.create();
  const items = [];
  // Render sequentially: each item has its own Hugo page context, and the
  // renderer bounds concurrent jobs. Never omit an item after a render failure.
  for (const entry of entries) {
    if (!entry.data.publishedAt) continue;
    const sourceKey = imports.get(entry.data.id)?.source_key;
    const sourcePath = pages.find(page => page.path === sourceKey || page.path === `post/${sourceKey}.md`)?.path;
    const link = new URL(`${locale === 'en' ? '' : `/${locale}`}/post/${entry.data.slug}/`, url.origin).href;
    const body = await container.renderToString(FeedBody, { request, props: { entry }, locals: { ...locals,
      hugo: { sourcePath, slug: entry.data.slug, locale, metadata: projectMetadata(entry.data).metadata,
        untrusted: capturedIds.has(entry.data.id) },
    } });
    const html = await new HTMLRewriter().on('[href], [src], [poster], [data-src]', {
      element(element) {
        for (const attribute of ['href', 'src', 'poster', 'data-src']) {
          const value = element.getAttribute(attribute);
          if (value) element.setAttribute(attribute, new URL(value, link).href);
        }
        // Feed readers do not run the gallery's lazy-loading JavaScript.
        if (element.tagName === 'img' && element.getAttribute('data-src')) element.setAttribute('src', element.getAttribute('data-src')!);
      },
    }).transform(new Response(body)).text();
    items.push(`<item><title>${xml(entry.data.title)}</title><link>${xml(link)}</link><guid isPermaLink="true">${xml(link)}</guid><pubDate>${new Date(entry.data.publishedAt).toUTCString()}</pubDate><description>${xml(html)}</description></item>`);
  }
  const language = shell.languages[locale];
  const link = new URL(locale === 'en' ? '/' : '/fr/', url.origin).href;
  locals.publicBlogCache = true;
  if (cache.enabled) cache.set({ maxAge: 86400, tags: cacheHint.tags });
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${xml(language.title)}</title><link>${xml(link)}</link><description>${xml(language.description)}</description><language>${locale}</language><atom:link href="${xml(url.href)}" rel="self" type="application/rss+xml"/><lastBuildDate>${new Date().toUTCString()}</lastBuildDate>${items.join('')}</channel></rss>`, {
    // EmDash middleware overrides this with private, no-store in draft/edit mode.
    headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600',
      ...(env.PUBLIC_INDEXING === 'true' ? {} : { 'X-Robots-Tag': 'noindex, nofollow' }) },
  });
}
