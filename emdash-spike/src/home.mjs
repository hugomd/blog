import { getEmDashCollection, getSiteSettings } from 'emdash';
import shell from '../generated/blog-shell.json';

// Hugo's paginated home URLs: /page/2/, /fr/page/2/. Earlier EmDash links used
// ?page=2, so permanently redirect those to the same page's path.
export function legacyPage(url, home) {
  if (!url.searchParams.has('page')) return null;
  const page = Number(url.searchParams.get('page'));
  return Number.isSafeInteger(page) && page > 1 ? `${home}page/${page}/` : home;
}

export async function homePage(page, locale) {
  if (!Number.isSafeInteger(page) || page < 1) return null;
  const settings = await getSiteSettings();
  const limit = settings.postsPerPage || shell.paginate;
  const { entries, error, hasMore } = await getEmDashCollection('posts', { locale, limit, offset: (page - 1) * limit, orderBy: { published_at: 'desc', id: 'asc' } });
  if (error) throw error;
  return page > 1 && !entries.length ? null : { page, entries, hasMore, settings };
}
