import { getEmDashCollection } from 'emdash';

export async function archivePage(locale = 'en', tag) {
  const { entries: posts, error } = await getEmDashCollection('posts', { locale, orderBy: { published_at: 'desc', id: 'asc' } });
  if (error) throw error;
  // Hydrated terms use the same default-language fallback as post tag links.
  // EmDash's slug filter only matches terms defined in the requested locale.
  const entries = tag ? posts.filter(post => post.data.terms?.tag?.some(term => term.slug === tag)) : posts;
  const title = tag ? entries.flatMap(post => post.data.terms?.tag || []).find(term => term.slug === tag)?.label : 'Archive';
  return { entries, title };
}

// Hugo's /tags/ list: each tag dated by its newest post, oldest tag first.
export async function tagIndex(locale = 'en') {
  const { entries } = await archivePage(locale);
  const tags = new Map();
  for (const post of entries) for (const term of post.data.terms?.tag || []) if (!tags.has(term.slug)) tags.set(term.slug, { ...term, post });
  return [...tags.values()].reverse();
}
