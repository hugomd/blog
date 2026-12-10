import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseFragment } from 'parse5';

// Deliberately loopback-only: this suite creates and publishes disposable data.
const base = 'http://localhost:4321';
const writerOrigin = 'https://localhost:4321';
let cookie = '';
async function request(path, { admin = false, ...options } = {}) {
  return fetch(base + path, { redirect: 'manual', ...options, headers: {
    ...(admin ? { Cookie: cookie, 'X-EmDash-Request': '1' } : {}),
    Origin: path.startsWith('/ia-writer/') ? writerOrigin : base,
    ...(path.startsWith('/ia-writer/') ? { 'X-Forwarded-Proto': 'https' } : {}),
    'CF-Connecting-IP': '192.0.2.123', ...options.headers,
  } });
}
const json = () => ({ 'Content-Type': 'application/json' });
async function api(path, options = {}) {
  const response = await request(path, { admin: true, ...options });
  const body = await response.json();
  assert.ok(response.ok && body.success, `${path}: ${JSON.stringify(body)}`);
  return body.data;
}
const setup = await request('/_emdash/api/setup/dev-bypass', { method: 'POST' });
assert.equal(setup.status, 200);
cookie = setup.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
assert.ok(cookie);
const originalSettings = await api('/_emdash/api/settings');
try {
  await api('/_emdash/api/settings', { method: 'POST', headers: json(), body: JSON.stringify({ favicon: null }) });
  for (const path of ['/', '/fr/', '/archive/', '/photos/']) {
    const html = await (await request(path)).text();
    assert.match(html, /<link rel="icon" href="\/favicon\.ico"\s*\/?\s*>/, `${path} exposes the site favicon`);
  }
  const fallback = await request('/favicon.ico');
  assert.equal(fallback.status, 302);
  assert.equal(fallback.headers.get('location'), '/img/favicon.png');
  assert.equal(fallback.headers.get('cache-control'), 'no-store');
  const image = await request('/img/favicon.png');
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /image\/png/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), await readFile(new URL('../../static/img/favicon.png', import.meta.url)));
  const media = (await api('/_emdash/api/media')).items.find(item => item.mimeType.startsWith('image/') && item.status === 'ready');
  assert.ok(media, 'Imported media fixture exists');
  await api('/_emdash/api/settings', { method: 'POST', headers: json(), body: JSON.stringify({ favicon: { mediaId: media.id } }) });
  const custom = await request('/favicon.ico');
  assert.equal(custom.status, 302);
  assert.equal(custom.headers.get('location'), media.url, 'The CMS-selected icon overrides the fallback');
  assert.equal(custom.headers.get('cache-control'), 'no-store');
} finally {
  await api('/_emdash/api/settings', { method: 'POST', headers: json(), body: JSON.stringify({ favicon: originalSettings.favicon ?? null }) });
}
console.log('PASS: blog, French and photo pages expose the CMS favicon with the original icon as fallback');
const seed = JSON.parse(await readFile(new URL('../generated/fixture-import.json', import.meta.url)));
const publishedFixtures = [];
for (const post of seed.content.posts) {
  const saved = await api(`/_emdash/api/content/posts/${post.slug}?locale=${post.locale || 'en'}`);
  if (post.locale !== 'fr') publishedFixtures.push(saved.item);
  assert.deepEqual(saved.item.data.content, post.data.content, `Source roundtrip: ${post.slug}`);
  for (const field of ['date', 'source_key', 'legacy_source', 'legacy_metadata']) assert.ok(!Object.hasOwn(saved.item.data, field), `${field} was removed`);
  assert.equal(Date.parse(saved.item.publishedAt), Date.parse(post.data.date));
  const page = await request(`${post.locale === 'fr' ? '/fr' : ''}/post/${post.slug}/`);
  assert.equal(page.status, 200, post.slug);
  // Astro streams the head before rendering blocks: status alone can hide a
  // failed renderer and a truncated document (notably locale-prefixed entry IDs).
  const html = await page.text();
  assert.match(html, /<\/article>/, post.slug);
  assert.doesNotMatch(html, /Internal Server Error|vite-error-overlay/, post.slug);
  if (post.slug === 'switzerland-2022') {
    const images = [...html.matchAll(/<meta property="og:image" content="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(images, ['madrisa.jpg', 'madrisa_east.jpg', 'france.jpg', 'the_circle.jpg'].map(name => `https://hugo.md/post/switzerland-2022/${name}`));
  }
  if (post.locale === 'fr') assert.match(html, /Ce blog existe maintenant sur Handshake/);
}
assert.equal((await request('/post/this-blog-is-decentralised/')).status, 404);
const orderedFixtures = publishedFixtures.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.id.localeCompare(b.id));
for (let page = 1; page <= Math.ceil(orderedFixtures.length / 4); page++) {
  const html = await (await request(page === 1 ? '/' : `/page/${page}/`)).text();
  const links = [...html.matchAll(/<h1 class="post-title"><a href="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(links, orderedFixtures.slice((page - 1) * 4, page * 4).map(post => `/post/${post.slug}/`), 'Pagination follows native publication order');
  assert.match(html, page === 2 ? /<span class="button previous"><a href="\/">/ : page > 2 ? new RegExp(`<a href="/page/${page - 1}/">`) : /<span class="button previous"><\/span>/);
}
for (const [path, location] of [['/?page=2', '/page/2/'], ['/?page=0', '/'], ['/page/1/', '/'], [`/page/${Math.ceil(orderedFixtures.length / 4) + 1}/`, '/']]) {
  assert.equal(new URL((await request(path)).headers.get('location'), base).pathname, location, path);
}
// Hugo's previous/next post links: the newer post on the left, the older on the right.
const neighbours = await (await request(`/post/${orderedFixtures[1].slug}/`)).text();
assert.deepEqual([...neighbours.matchAll(/<span class="button (previous|next)"><a href="([^"]+)"/g)].map(m => [m[1], m[2]]),
  [['previous', `/post/${orderedFixtures[0].slug}/`], ['next', `/post/${orderedFixtures[2].slug}/`]]);
assert.match(neighbours, /<meta property="og:type" content="article"\s*\/?>/);
assert.match(neighbours, /<meta property="article:published_time" content="\d{4}-\d\d-\d\dT/);
const home = await (await request('/')).text();
for (const tag of [/<meta property="og:type" content="website"/, /<meta name="theme-color" content="#0071bc"/, /<link rel="canonical" href="http:\/\/localhost:4321\/"/,
  /<meta property="og:image" content="http:\/\/localhost:4321\/images\/avatar\.jpg"/, new RegExp(`<link rel="prefetch" href="/post/${orderedFixtures[0].slug}/" as="document"`),
  /<link rel="preload" as="font" href="\/fonts\/newsreader-variable-v2\.woff2" crossorigin/, /<script src="\/js\/quicklink\.umd\.js"><\/script>/]) assert.match(home, tag);
console.log(`PASS: ${seed.content.posts.length} imported posts preserve exact source and English/French routes resolve`);

const textContent = node => node.nodeName === '#text' ? node.value : (node.childNodes || []).map(textContent).join('');
const feedResponse = await request('/index.xml');
assert.equal(feedResponse.status, 200);
assert.match(feedResponse.headers.get('content-type'), /application\/rss\+xml/);
assert.equal(feedResponse.headers.get('cache-control'), 'public, max-age=3600');
const rss = await feedResponse.text();
assert.match(rss, /<\/channel><\/rss>$/);
assert.ok(Number.isFinite(Date.parse(/<lastBuildDate>(.*?)<\/lastBuildDate>/.exec(rss)[1])));
const items = [...rss.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => ({
  link: /<link>(.*?)<\/link>/.exec(item)[1],
  title: textContent(parseFragment(/<title>(.*?)<\/title>/.exec(item)[1])),
  html: textContent(parseFragment(/<description>([\s\S]*?)<\/description>/.exec(item)[1])),
}));
assert.deepEqual(items.map(item => item.link), orderedFixtures.slice(0, 20).map(post => `${base}/post/${post.slug}/`));
assert.deepEqual(items.map(item => item.title), orderedFixtures.slice(0, 20).map(post => post.data.title));
assert.match(items.find(item => item.link.endsWith('/shortcode-parity/')).html, /This is post number 17/);
assert.match(items.find(item => item.link.endsWith('/emdash-embed-lab/')).html, /A saved quote renders without contacting a social network/);
assert.match(items.find(item => item.link.endsWith('/no-posts-in-2023/')).html, /creative burn out/);
for (const item of items) assert.doesNotMatch(item.html, /(?:src|href|poster)="\//, 'Feed assets and links are absolute');
const frenchRSS = await (await request('/fr/index.xml')).text();
assert.equal([...frenchRSS.matchAll(/<item>/g)].length, 1);
assert.match(frenchRSS, /\/fr\/post\/this-blog-is-decentralised\//);
assert.match(frenchRSS, /Ce blog existe maintenant sur Handshake/);

// Exercise both sides of the starter feed's 20-item boundary with native rich
// text, distinct excerpts, and dates newer than the imported fixture posts.
const feedPosts = [];
const feedNonce = randomBytes(4).toString('hex');
try {
  for (let i = 0; i < 21; i++) {
    const created = await api('/_emdash/api/content/posts?locale=en', { method: 'POST', headers: json(), body: JSON.stringify({
      slug: `feed-${feedNonce}-${i}`, status: 'draft', publishedAt: `2026-12-08T${String(i).padStart(2, '0')}:00:00Z`,
      data: { title: `Feed ${i} & <full text>`, description: 'Only an excerpt', content: [{ _type: 'block', _key: 'body', style: 'normal', markDefs: [],
        children: [{ _type: 'span', _key: 'text', text: `Complete article ${i} & its ending.`, marks: [] }] }] },
    }) });
    const path = `/_emdash/api/content/posts/${created.item.id}`;
    feedPosts.push(path);
    await api(`${path}/publish`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: (await api(path))._rev }) });
  }
  const boundary = await (await request('/index.xml')).text();
  assert.deepEqual([...boundary.matchAll(/<item><title>(.*?)<\/title><link>(.*?)<\/link>/g)].map(m => m[2]),
    Array.from({ length: 20 }, (_, i) => `${base}/post/feed-${feedNonce}-${20 - i}/`));
  assert.match(boundary, /Feed 20 &amp; &lt;full text&gt;/);
  assert.match(boundary, /Complete article 20 &amp;amp; its ending/);
  assert.doesNotMatch(boundary, /Only an excerpt|Complete article 0 /);
  assert.equal(await (await request('/fr/index.xml')).text().then(xml => [...xml.matchAll(/<item>/g)].length), 1);
} finally {
  for (const path of feedPosts) await api(path, { method: 'DELETE' });
}
const frenchHome = await (await request('/fr/')).text();
assert.match(frenchHome, /lang="fr"/);
assert.deepEqual([...frenchHome.matchAll(/<h1 class="post-title"><a href="([^"]+)"/g)].map(m => m[1]), ['/fr/post/this-blog-is-decentralised/']);
assert.match(frenchHome, /Lire la suite/);
assert.equal((await request('/fr/?page=2')).headers.get('location'), '/fr/page/2/');
assert.equal((await request('/fr/page/2/')).headers.get('location'), '/fr/');
const archive = await (await request('/archive/')).text();
assert.deepEqual([...archive.matchAll(/class="archive__post-title"><a href="([^"]+)"/g)].map(m => m[1]), orderedFixtures.map(post => `/post/${post.slug}/`));
const tagged = await (await request('/tags/tailscale/')).text();
assert.match(tagged, /href="\/post\/tailscale-split-dns\/"/);
assert.doesNotMatch(tagged, /href="\/post\/no-posts-in-2023\/"/);
for (const prefix of ['', '/fr']) assert.equal((await request(`${prefix}/tags/does-not-exist/`)).status, 404);
const tagIndex = await (await request('/tags/')).text();
assert.match(tagIndex, /<a class="title" href="\/tags\/tailscale\/">tailscale<\/a>/);
assert.match(await (await request('/fr/tags/')).text(), /<h1>Tags<\/h1>/);
for (const slug of ['about', 'now', 'friends', 'reading', 'previously/april-2020', 'previously/may-2021']) {
  const response = await request(`/${slug}/`);
  assert.equal(response.status, 200, slug);
  const html = await response.text();
  assert.match(html, /<\/article>/);
  assert.doesNotMatch(html, /href="https:\/\/hugo.md\/(?:about|archive|now|friends|reading|index.xml)/);
}
const encodedPage = await request('/previously%2Fapril-2020');
assert.equal(encodedPage.status, 301);
assert.equal(encodedPage.headers.get('location'), `${base}/previously/april-2020/`);
const sitemap = await (await request('/sitemap-pages.xml')).text();
assert.match(sitemap, /<loc>[^<]*\/about<\/loc>/);
assert.match(sitemap, /previously%2Fapril-2020/);
const pageSlug = `page-contract-${randomBytes(4).toString('hex')}`;
const page = await api('/_emdash/api/content/pages?locale=en', { method: 'POST', headers: json(), body: JSON.stringify({ slug: pageSlug, status: 'draft',
  data: { title: 'Page contract', content: [{ _type: 'hugoMarkdown', _key: 'source', source: 'First published page body.' }] } }) });
const pagePath = `/_emdash/api/content/pages/${page.item.id}`;
try {
  assert.equal((await request(`/${pageSlug}/`)).status, 404);
  await api(`${pagePath}/publish`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: (await api(pagePath))._rev }) });
  await api(pagePath, { method: 'PUT', headers: json(), body: JSON.stringify({ _rev: (await api(pagePath))._rev,
    data: { content: [{ _type: 'hugoMarkdown', _key: 'source', source: 'Saved second page body.' }] } }) });
  let html = await (await request(`/${pageSlug}/`)).text();
  assert.match(html, /First published page body/);
  assert.doesNotMatch(html, /Saved second page body/);
  await api(`${pagePath}/publish`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: (await api(pagePath))._rev }) });
  assert.match(await (await request(`/${pageSlug}/`)).text(), /Saved second page body/);
  await api(`${pagePath}/unpublish`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: (await api(pagePath))._rev }) });
  assert.equal((await request(`/${pageSlug}/`)).status, 404);
  assert.doesNotMatch(await (await request('/sitemap-pages.xml')).text(), new RegExp(pageSlug));
} finally { await api(pagePath, { method: 'DELETE' }); }
console.log('PASS: full-text English/French RSS, ordered archives, local tags, editable pages, nested URLs and publication-aware sitemap');

const coverPost = await api('/_emdash/api/content/posts/switzerland-2022?locale=en');
const nativeSlug = `native-metadata-${randomBytes(4).toString('hex')}`;
const native = await api('/_emdash/api/content/posts?locale=en', { method: 'POST', headers: json(), body: JSON.stringify({
  slug: nativeSlug, status: 'draft', publishedAt: '2020-01-01T23:30:00Z', taxonomies: { tag: ['100daystooffload'] }, data: {
    title: 'Native metadata contract', description: '',
    featured_image: coverPost.item.data.featured_image, cover_caption: 'A **native caption** with a [link](https://hugo.md/).',
    sequence: 37, toc: true,
    content: [{ _type: 'hugoMarkdown', _key: 'source', source: '## First heading\n\n{{% 100daystooffload %}}\n\n### Second heading\n\nBody without an archival source.' }],
  },
}) });
const nativePath = `/_emdash/api/content/posts/${native.item.id}?locale=en`;
const publishNative = async () => {
  const current = await api(nativePath);
  await api(`/_emdash/api/content/posts/${native.item.id}/publish?locale=en`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: current._rev }) });
};
try {
  await publishNative();
  let html = await (await request(`/post/${nativeSlug}/`)).text();
  assert.match(html, /Thu Jan 2 2020<\/time>/, 'Native publication date, not archived date or import time');
  assert.match(html, /post-cover/);
  assert.match(html, /native caption<\/strong>/);
  assert.match(html, /class="table-of-contents"/);
  assert.match(html, /href="#first-heading"/);
  assert.match(html, /id="first-heading"/);
  assert.match(html, /post number 37/);
  assert.match(html, /href="\/tags\/100daystooffload\//);
  const frenchTagged = await api('/_emdash/api/content/posts?locale=fr', { method: 'POST', headers: json(), body: JSON.stringify({
    slug: nativeSlug, locale: 'fr', translationOf: native.item.id, status: 'draft',
    data: { title: 'French tag fallback', content: [{ _type: 'hugoMarkdown', _key: 'source', source: 'French tag archive regression.' }] },
  }) });
  const frenchTaggedPath = `/_emdash/api/content/posts/${frenchTagged.item.id}`;
  try {
    await api(`${frenchTaggedPath}/publish`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: (await api(frenchTaggedPath))._rev }) });
    const frenchTagResponse = await request('/fr/tags/100daystooffload/');
    assert.equal(frenchTagResponse.status, 200);
    const frenchTag = await frenchTagResponse.text();
    assert.ok(frenchTag.includes(`href="/fr/post/${nativeSlug}/"`));
    assert.ok(!frenchTag.includes(`href="/post/${nativeSlug}/"`));
  } finally { await api(frenchTaggedPath, { method: 'DELETE' }); }
  const imageURL = /<img\b[^>]*src="([^"]+)"/.exec(html)[1];
  const image = await request(imageURL.replaceAll('&amp;', '&'));
  assert.equal(image.status, 200);
  const original = await readFile(new URL('../../content/post/switzerland-2022/cover.jpg', import.meta.url));
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), original, 'Native cover serves original bytes');
  const live = await api(nativePath);
  await api(nativePath, { method: 'PUT', headers: json(), body: JSON.stringify({ _rev: live._rev,
    publishedAt: '2021-02-03T14:15:00Z',
    data: { featured_image: null, cover_caption: '', toc: false, sequence: null,
      content: [{ _type: 'hugoMarkdown', _key: 'source', source: '## First heading\n\nPrivate changed prose.\n\n{{% 100daystooffload %}}' }] },
  }) });
  html = await (await request(`/post/${nativeSlug}/`)).text();
  assert.match(html, /Thu Feb 4 2021<\/time>/, 'Publication timestamp is live while body edits remain private');
  assert.match(html, /post-cover/);
  assert.match(html, /post number 37/);
  assert.doesNotMatch(html, /Private changed prose/);
  // Terms are live metadata even while body/cover removals remain a draft.
  await api(nativePath, { method: 'PUT', headers: json(), body: JSON.stringify({ taxonomies: { tag: [] }, _rev: (await api(nativePath))._rev }) });
  html = await (await request(`/post/${nativeSlug}/`)).text();
  assert.doesNotMatch(html, /class="post-tags functional"/);
  assert.match(html, /post-cover/);
  await publishNative();
  html = await (await request(`/post/${nativeSlug}/`)).text();
  assert.doesNotMatch(html, /class="post-cover"|class="table-of-contents"|native caption|post number 37/);
  assert.match(html, /Private changed prose/);
  console.log('PASS: native-only post, original cover bytes, caption Markdown, TOC anchors, sequence, live tags, private edits and explicit clears');
  // Body restore stays private and remains editable without an archive guard.
  // Pre-migration snapshots are converted and restored in import.test.mjs.
  const current = await api(nativePath);
  await api(nativePath, { method: 'PUT', headers: json(), body: JSON.stringify({ _rev: current._rev,
    data: { sequence: 11 },
  }) });
  await publishNative();
  const savedRevision = (await api(nativePath)).item.liveRevisionId;
  await api(nativePath, { method: 'PUT', headers: json(), body: JSON.stringify({ publishedAt: '2022-02-03T14:15:00Z', _rev: (await api(nativePath))._rev }) });
  await api(nativePath, { method: 'PUT', headers: json(), body: JSON.stringify({ data: { sequence: 29 }, _rev: (await api(nativePath))._rev }) });
  await publishNative();
  await api(`/_emdash/api/revisions/${savedRevision}/restore`, { method: 'POST', headers: json(), body: '{}' });
  assert.match(await (await request(`/post/${nativeSlug}/`)).text(), /post number 29/);
  await api(nativePath, { method: 'PUT', headers: json(), body: JSON.stringify({ data: { sequence: 99 }, _rev: (await api(nativePath))._rev }) });
  await publishNative();
  assert.match(await (await request(`/post/${nativeSlug}/`)).text(), /post number 99/);
  assert.match(await (await request(`/post/${nativeSlug}/`)).text(), /Fri Feb 4 2022<\/time>/, 'Republishing and restoring body history must not reset lifecycle timestamps');
  console.log('PASS: admin revision restore stays private, accepts metadata edits and preserves lifecycle timestamps');
} finally {
  const current = await api(nativePath);
  await api(nativePath, { method: 'PUT', headers: json(), body: JSON.stringify({ status: 'draft', _rev: current._rev }) });
}

await api('/_emdash/api/admin/plugins/ia-writer/settings', { method: 'PUT', headers: json(),
  body: JSON.stringify({ values: { enabled: true, origin: writerOrigin, ownerEmail: 'dev@emdash.local' } }) });
assert.equal((await request('/ia-writer/micropub?q=config')).status, 401);
const fabricated = await request('/ia-writer/connect?request=' + '0'.repeat(64));
assert.equal(fabricated.status, 400);
assert.equal(fabricated.headers.get('set-cookie'), null, 'Invalid handoffs cannot allocate persistent sessions');
const verifier = randomBytes(32).toString('base64url');
const client = 'https://ia.net/writer', callback = `${client}/indieauth/redirect`;
const query = new URLSearchParams({ client_id: client, redirect_uri: callback, response_type: 'code', scope: 'create', state: 'local-protocol-test',
  me: `${writerOrigin}/ia-writer/`, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
const auth = await request(`/ia-writer/auth?${query}`);
assert.equal(auth.status, 303, await auth.text());
const approval = new URL(auth.headers.get('Location'));
assert.equal((await request('/ia-writer/admin/connection' + approval.search)).status, 401);
assert.equal((await request('/ia-writer/admin/approve', { admin: true, method: 'POST', headers: json(), body: JSON.stringify({ request: approval.searchParams.get('request') }) })).status, 403);
assert.equal((await request(approval.pathname + approval.search, { admin: true })).status, 302);
const stolenHandoff = await request(approval.pathname + approval.search, { headers: { 'X-IA-Writer-Browser': 'a'.repeat(64) } });
assert.equal(stolenHandoff.status, 403, 'A caller-supplied binding cannot claim another browser’s request');
assert.equal(stolenHandoff.headers.get('set-cookie'), null);
const approved = await request('/ia-writer/admin/approve', { admin: true, method: 'POST', headers: json(), body: JSON.stringify({ request: approval.searchParams.get('request') }) });
assert.equal(approved.status, 200);
const returned = new URL((await approved.json()).redirect);
assert.equal(returned.origin + returned.pathname, callback);
assert.equal(returned.searchParams.get('state'), 'local-protocol-test');
const exchange = { grant_type: 'authorization_code', client_id: client, redirect_uri: callback, code: returned.searchParams.get('code'), code_verifier: verifier };
const tokenResponse = await request('/ia-writer/token', { method: 'POST', headers: json(), body: JSON.stringify(exchange) });
assert.equal(tokenResponse.status, 200);
const token = (await tokenResponse.json()).access_token;
assert.ok(token);
assert.equal((await request('/ia-writer/token', { method: 'POST', headers: json(), body: JSON.stringify(exchange) })).status, 400);
const headers = { ...json(), Authorization: `Bearer ${token}` };
const nonce = randomBytes(4).toString('hex');
const text = `Captured ${nonce}.\n\n{{< note >}}Only visible after publication.{{< /note >}}\n\n<script>window.writerAttack=true</script>`;
const payload = { type: ['h-entry'], properties: { name: [`iA protocol fixture ${nonce}`], content: [`---\ndate: 2020-02-03T04:05:06+11:00\n---\n${text}`], category: ['fixture', 'writing'], 'post-status': ['draft'] } };
const capture = () => request('/ia-writer/micropub', { method: 'POST', headers, body: JSON.stringify(payload) });
const first = await capture();
assert.equal(first.status, 201, await first.text());
const location = first.headers.get('Location');
const entryId = location.split('/').at(-1);
const entryPath = `/_emdash/api/content/posts/${entryId}?locale=en`;
const draft = await api(entryPath);
assert.equal(draft.item.status, 'draft');
assert.equal(Date.parse(draft.item.publishedAt), Date.parse('2020-02-02T17:05:06Z'));
assert.equal(draft.item.data.content[0].source, text);
assert.deepEqual(draft.item.data.tag_order, ['fixture', 'writing']);
assert.equal((await request(`/post/${draft.item.slug}/`)).status, 404);
assert.equal((await request(entryPath)).status, 401);
const duplicates = await Promise.all([capture(), capture()]);
for (const response of duplicates) { assert.equal(response.status, 201); assert.equal(response.headers.get('Location'), location); }
assert.equal((await request('/ia-writer/micropub', { method: 'POST', headers, body: JSON.stringify({ action: 'update', url: location }) })).status, 400);
assert.equal((await request('/ia-writer/admin/drafts/anything/publish', { admin: true, method: 'POST', headers: json(), body: '{}' })).status, 404);
console.log('PASS: PKCE approval, token exchange/replay rejection, private capture, duplicate delivery, forbidden publication');

const slug = `ia-fixture-${nonce}`;
await api(entryPath, { method: 'PUT', headers: json(), body: JSON.stringify({ slug, data: draft.item.data, _rev: draft._rev }) });
assert.equal((await capture()).headers.get('Location'), location, 'Rename must not break idempotency');
const renamed = await api(entryPath);
assert.equal((await request(`/post/${slug}/`)).status, 404);
await api(`/_emdash/api/content/posts/${entryId}/publish?locale=en`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: renamed._rev }) });
let publicPage = await request(`/post/${slug}/`);
assert.equal(publicPage.status, 200);
const publishedCapture = await publicPage.text();
assert.match(publishedCapture, /Only visible after publication/);
assert.doesNotMatch(publishedCapture, /window.writerAttack/, 'App-supplied scripts do not execute even after publication');
assert.match(publishedCapture, /Mon Feb 3 2020<\/time>/);
const capturedFeed = await (await request('/index.xml')).text();
assert.match(capturedFeed, new RegExp(`Captured ${nonce}`));
assert.doesNotMatch(capturedFeed, /window.writerAttack/);
const live = await api(entryPath);
const edited = structuredClone(live.item.data);
edited.content[0].source += '\n\nPrivate second revision.';
await api(entryPath, { method: 'PUT', headers: json(), body: JSON.stringify({ data: edited, _rev: live._rev }) });
assert.doesNotMatch(await (await request(`/post/${slug}/`)).text(), /Private second revision/);
assert.doesNotMatch(await (await request('/index.xml')).text(), /Private second revision/);
const editingFeed = await request('/index.xml', { headers: { Cookie: `${cookie}; emdash-edit-mode=true` } });
assert.equal(editingFeed.status, 200);
assert.equal(editingFeed.headers.get('cache-control'), 'private, no-store');
assert.match(await editingFeed.text(), /Private second revision/);
const stale = await request(entryPath, { admin: true, method: 'PUT', headers: json(), body: JSON.stringify({ data: edited, _rev: live._rev }) });
assert.equal(stale.status, 409);
const staged = await api(entryPath);
await api(`/_emdash/api/content/posts/${entryId}/publish?locale=en`, { method: 'POST', headers: json(), body: JSON.stringify({ _rev: staged._rev }) });
assert.match(await (await request(`/post/${slug}/`)).text(), /Private second revision/);
// Leave the demo's public listing clean; the captured fixture remains a draft.
const final = await api(entryPath);
await api(entryPath, { method: 'PUT', headers: json(), body: JSON.stringify({ status: 'draft', _rev: final._rev }) });
console.log('PASS: rename-safe capture, explicit publication, private saved revision, stale-write conflict, republish/unpublish');
assert.equal((await request('/ia-writer/token', { method: 'POST', headers, body: JSON.stringify({ action: 'revoke' }) })).status, 200);
assert.equal((await request('/ia-writer/micropub?q=config', { headers })).status, 401);

// Site chrome is saved through native APIs, not regenerated from Hugo on request.
const header = await api('/_emdash/api/menus/primary?locale=en');
const firstHeader = header.items[0];
const widgetIDs = [];
const widgetBase = '/_emdash/api/widget-areas/footer/widgets';
const addWidget = async body => {
  const item = await api(widgetBase, { method: 'POST', headers: json(), body: JSON.stringify(body) });
  widgetIDs.push(item.id);
  return item.id;
};
const menuName = `site-contract-${nonce}`;
await api('/_emdash/api/menus', { method: 'POST', headers: json(), body: JSON.stringify({ name: menuName, label: 'Contract links', locale: 'en' }) });
try {
  await api(`/_emdash/api/menus/primary/items/${firstHeader.id}?locale=en`, { method: 'PUT', headers: json(), body: JSON.stringify({ label: 'Edited header' }) });
  const headerHTML = await (await request('/')).text();
  assert.match(headerHTML, />Edited header<\/a>/);
  const reversed = [...header.items].reverse().map((item, sortOrder) => ({ id: item.id, parentId: item.parentId, sortOrder }));
  await api('/_emdash/api/menus/primary/reorder?locale=en', { method: 'POST', headers: json(), body: JSON.stringify({ items: reversed }) });
  const reordered = (await (await request('/')).text()).split('aria-label="Primary"')[1].split('</nav>')[0];
  assert.match(reordered, />Reading<\/a>[\s\S]*>Photos<\/a>/, 'CMS order overrides source alphabetical order');
  const frenchPath = '/fr/post/this-blog-is-decentralised/';
  assert.doesNotMatch(await (await request(frenchPath)).text(), />Edited header<\/a>/);
  const parent = await api(`/_emdash/api/menus/${menuName}/items?locale=en`, { method: 'POST', headers: json(), body: JSON.stringify({ type: 'custom', label: 'External', customUrl: 'https://example.com/path?q=1', target: '_blank', titleAttr: 'External title', cssClasses: 'owner-class' }) });
  await api(`/_emdash/api/menus/${menuName}/items?locale=en`, { method: 'POST', headers: json(), body: JSON.stringify({ type: 'custom', label: 'Nested photos', customUrl: '/photos/', parentId: parent.id }) });
  const french = await api('/_emdash/api/content/posts/this-blog-is-decentralised?locale=fr');
  await api('/_emdash/api/menus', { method: 'POST', headers: json(), body: JSON.stringify({ name: menuName, label: 'Liens', locale: 'fr' }) });
  await api(`/_emdash/api/menus/${menuName}/items?locale=fr`, { method: 'POST', headers: json(), body: JSON.stringify({ type: 'post', label: 'Article français', referenceCollection: 'posts', referenceId: french.item.translationGroup }) });
  await addWidget({ type: 'menu', title: 'Contract menu', menuName });
  const contentID = await addWidget({ type: 'content', title: 'Contract content', content: [{ _type: 'block', _key: 'text', style: 'normal', markDefs: [], children: [{ _type: 'span', _key: 'span', text: 'CMS-owned text', marks: [] }] }] });
  const recentID = await addWidget({ type: 'component', title: 'Contract recent', componentId: 'core:recent-posts', componentProps: { count: 2, showDate: true } });
  let html = await (await request('/')).text();
  assert.match(html, /CMS-owned text/);
  assert.match(html, /class="owner-class"/);
  assert.match(html, /target="_blank" rel="noopener noreferrer" title="External title"/);
  assert.match(html, /https:\/\/example.com\/path\?q=1/);
  assert.match(html, /External<\/a>\s*<ul><li[^>]*>\s*<a href="\/photos\/"/);
  const recentSection = page => page.split(`data-widget-id="${recentID}"`)[1].split('</section>')[0];
  assert.equal([...recentSection(html).matchAll(/<time\b/g)].length, 2);
  assert.doesNotMatch(recentSection(html), /iA protocol fixture|Native metadata contract/);
  const frenchHTML = await (await request(frenchPath)).text();
  assert.match(frenchHTML, /href="\/fr\/post\/this-blog-is-decentralised\/"[^>]*>Article français/);
  assert.match(recentSection(frenchHTML), /href="\/fr\/post\/this-blog-is-decentralised\/"/);
  assert.doesNotMatch(frenchHTML, /\/fr\/fr\//);
  await api(`${widgetBase}/${recentID}`, { method: 'PUT', headers: json(), body: JSON.stringify({ componentProps: { count: 1, showDate: false } }) });
  html = await (await request('/')).text();
  assert.equal([...recentSection(html).matchAll(/<li\b/g)].length, 1);
  assert.doesNotMatch(recentSection(html), /<time\b/);
  await api(`${widgetBase}/${contentID}`, { method: 'PUT', headers: json(), body: JSON.stringify({ content: [] }) });
  assert.doesNotMatch(await (await request('/')).text(), /CMS-owned text/);
} finally {
  await api(`/_emdash/api/menus/primary/items/${firstHeader.id}?locale=en`, { method: 'PUT', headers: json(), body: JSON.stringify({ label: firstHeader.label }) });
  await api('/_emdash/api/menus/primary/reorder?locale=en', { method: 'POST', headers: json(), body: JSON.stringify({ items: header.items.map(item => ({ id: item.id, parentId: item.parentId, sortOrder: item.sortOrder })) }) });
  for (const id of widgetIDs) await api(`${widgetBase}/${id}`, { method: 'DELETE' });
  for (const locale of ['en', 'fr']) await request(`/_emdash/api/menus/${menuName}?locale=${locale}`, { admin: true, method: 'DELETE' });
}
assert.doesNotMatch(await (await request('/')).text(), /Contract menu|Contract recent|Contract content/);
console.log('PASS: native dates, localized editable navigation, nested/custom/content links, widget content/removal and locale-aware recent posts');

const catalog = await (await request('/spike/photos.json')).json();
const id = catalog.photos[0].id;
assert.equal((await request(`/photos/${id}/`)).status, 200);
assert.equal((await request('/photos/ffffffffffffffffffffffffffffffff/')).status, 404);
const before = await (await request('/photos/likes')).json();
const like = await request(`/photos/likes/${id}`, { method: 'POST' });
assert.equal(like.status, 200);
assert.equal((await like.json()).count, (before.counts[id] || 0) + 1);
assert.equal((await request(`/photos/likes/${id}`, { method: 'POST', headers: { Origin: 'https://other.invalid' } })).status, 403);
assert.equal((await request('/photos/likes/ffffffffffffffffffffffffffffffff', { method: 'POST' })).status, 404);
console.log('PASS: original gallery deep links, isolated likes, cross-origin and unknown-photo rejection');
