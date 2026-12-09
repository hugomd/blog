import { getEmDashCollection, getSiteSettings } from 'emdash';
import shell from '../generated/blog-shell.json';

export async function homePage(url, locale) {
  const page = Number(url.searchParams.get('page') || 1);
  if (!Number.isSafeInteger(page) || page < 1) return null;
  const settings = await getSiteSettings();
  const limit = settings.postsPerPage || shell.paginate;
  const { entries, error, hasMore } = await getEmDashCollection('posts', { locale, limit, offset: (page - 1) * limit, orderBy: { published_at: 'desc', id: 'asc' } });
  if (error) throw error;
  return page > 1 && !entries.length ? null : { page, entries, hasMore, settings };
}
