import { XMLParser } from 'fast-xml-parser';

export const defaults = [
  'https://kevq.uk/feed/', 'https://joelchrono.xyz/feed.xml', 'https://mxb.dev/feed.xml',
  'https://ndanes.com/feed.xml', 'https://renlord.com/index.xml', 'https://rusingh.com/feed/',
  'https://stanislas.blog/atom.xml', 'https://icyphox.sh/blog/feed.xml', 'https://nicholas.cloud/rss/',
  'https://stefanzweifel.io/rss.xml', 'https://healeycodes.com/feed.xml', 'https://peppe.rs/index.xml',
  'http://millicent.gay/index.xml',
];

function webUrl(value, base) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || !URL.canParse(value, base)) return;
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port
    || !/\.[a-z]{2,}$/i.test(url.hostname) || /\.(localhost|local|internal)$/i.test(url.hostname)) return;
  return url.href;
}

export function parseFeeds(text) {
  if (typeof text !== 'string') return;
  const urls = text.split('\n').map(line => line.trim()).filter(Boolean).map(line => webUrl(line));
  if (urls.length <= 24 && urls.every(Boolean)) return [...new Set(urls)];
}

const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false, htmlEntities: true,
  isArray: name => ['entry', 'item', 'link'].includes(name) });

function link(node, base) {
  const target = node.link?.find(item => !item['@_rel'] || item['@_rel'] === 'alternate');
  return webUrl(target?.['@_href'] || target?.['#text'] || target, base);
}

function title(node) {
  const text = node?.['#text'] ?? node;
  return typeof text === 'string' ? text.trim().slice(0, 400) : '';
}

export function latest(xml, base) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('Unsupported document type');
  const doc = parser.parse(xml, true);
  const feed = doc.rss?.channel ?? doc.feed;
  if (!feed) throw new Error('Expected RSS or Atom');
  let newest;
  for (const item of feed.item ?? feed.entry ?? []) {
    const date = Date.parse(item.pubDate || item.published || item.updated || item['dc:date']);
    const url = link(item, base), name = title(item.title);
    if (url && name && Number.isFinite(date) && (!newest || date > newest.date)) newest = { date, url, title: name };
  }
  if (!newest) throw new Error('No dated articles');
  return { ...newest, source: title(feed.title) || new URL(base).hostname, home: link(feed, base) || new URL(base).origin };
}

async function readFeed(url) {
  const signal = AbortSignal.timeout(8000);
  for (let hop = 0; hop <= 4; hop++) {
    const response = await fetch(url, { signal, redirect: 'manual', headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, */*' } });
    if (!response.ok) {
      await response.body?.cancel();
      const next = webUrl(response.headers.get('location'), url);
      if (response.status < 300 || response.status >= 400 || !next) throw new Error('Feed unavailable');
      url = next;
      continue;
    }
    let bytes = 0, xml = '';
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 2_097_152) throw new Error('Feed too large');
      xml += decoder.decode(chunk, { stream: true });
    }
    return latest(xml + decoder.decode(), url);
  }
  throw new Error('Too many redirects');
}

export async function refresh(store, feeds) {
  const prior = await store.getVersioned('current');
  feeds ??= prior?.value.feeds ?? defaults;
  const articles = [], failed = [];
  // Leave room for storage requests under the Worker connection limit.
  for (let i = 0; i < feeds.length; i += 5) {
    await Promise.all(feeds.slice(i, i + 5).map(async feed => {
      try {
        articles.push({ feed, ...await readFeed(feed) });
      } catch {
        failed.push(feed);
        const cached = prior?.value.articles.find(article => article.feed === feed);
        if (cached) articles.push(cached);
      }
    }));
  }
  articles.sort((a, b) => b.date - a.date || a.feed.localeCompare(b.feed));
  const state = { feeds, articles, failed, checked: Date.now() };
  const result = await store.compareAndSet('current', prior?.revision ?? null, state);
  return result.applied ? state : { error: 'Feeds changed during refresh. Reload and try again.' };
}
