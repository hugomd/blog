// Localize only the old site's migrated destinations, preserving CMS labels,
// ordering, external links, query strings and fragments without rewriting data.
export function localNavigation(href) {
  if (typeof href !== 'string' || !href.startsWith('https://hugo.md/')) return href;
  const url = new URL(href);
  if (!/^\/(about|archive|now|friends|reading)\/?$|^\/index\.xml$/.test(url.pathname)) return href;
  return url.pathname + url.search + url.hash;
}
