import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parse, parseFragment } from 'parse5';
import { catalog, files } from '../renderer/catalog.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const reference = new Map();
const directory = join(root, '.amp/in/orb-backup/hugo-reference/public');
for (const file of await files(directory)) {
  if (!file.endsWith('.html')) continue;
  const source = await readFile(join(directory, file), 'utf8');
  if (source.startsWith('{')) {
    const page = JSON.parse(source);
    reference.set(page.path, page.html);
  }
}
const walk = node => [node, ...(node.childNodes || []).flatMap(walk)];
const byClass = (doc, name) => walk(doc).find(n => n.attrs?.some(a => a.name === 'class' && a.value.split(' ').includes(name)));
function text(node) {
  if (['script', 'style'].includes(node.tagName)) return '';
  return node.nodeName === '#text' ? node.value : (node.childNodes || []).map(text).join(' ');
}
const prose = node => text(node).replace(/\s+/g, ' ').trim();
function tree(node, base, pre = false) {
  if (node.nodeName === '#comment') return null;
  if (node.nodeName === '#text') {
    const value = pre ? node.value : node.value.replace(/\s+/g, ' ').trim();
    return value || null;
  }
  const attrs = (node.attrs || []).map(({ name, value }) => {
    if (['src', 'href', 'data-src'].includes(name)) {
      const url = new URL(value, base);
      if (['beta.hugo.md', 'hugo.md', 'renderer.invalid'].includes(url.hostname)) {
        value = decodeURIComponent(url.pathname.replace(/^\/hugo-assets\/[a-f0-9]{64}/, '')) + url.search + url.hash;
      }
    }
    return [name, value];
  }).sort(([a], [b]) => a.localeCompare(b));
  return [node.tagName, attrs, (node.childNodes || []).map(child => tree(child, base, pre || node.tagName === 'pre')).filter(v => v !== null)];
}
const children = (node, base) => (node.childNodes || []).map(n => tree(n, base)).filter(v => v !== null);
const results = [];
for (const page of (await catalog(root)).filter(p => p.path.startsWith('post/'))) {
  const slug = page.metadata.slug || page.path.replace(/^post\//, '').replace(/(?:\.fr)?\.md$/, '');
  const path = `${page.path.endsWith('.fr.md') ? '/fr' : ''}/post/${slug}/`;
  const beta = 'https://beta.hugo.md' + path;
  const live = 'https://hugo.md' + path;
  const responses = await Promise.all([beta, live].map(url => fetch(url, { signal: AbortSignal.timeout(90_000), redirect: 'manual', headers: { 'User-Agent': 'EmDashMigrationCheck/1.0' } })));
  const bodies = await Promise.all(responses.map(r => r.text()));
  const docs = bodies.map(body => parse(body));
  const actual = byClass(docs[0], 'legacy-markdown');
  const original = byClass(docs[1], 'post-content');
  assert.ok(reference.has(page.path), `Run npm test first to build the reference: ${page.path}`);
  const expected = parseFragment(reference.get(page.path));
  const complete = responses[0].ok && bodies[0].includes('</article>') && !!actual;
  const assets = actual ? walk(actual).flatMap(n => (n.attrs || []).filter(a => ['src', 'data-src'].includes(a.name) && a.value.startsWith('/hugo-assets/')).map(a => a.value)) : [];
  const failedAssets = [];
  for (const asset of new Set(assets)) {
    const response = await fetch('https://beta.hugo.md' + asset, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok || !(await response.arrayBuffer()).byteLength) failedAssets.push(asset);
  }
  const result = {
    path, betaStatus: responses[0].status, liveStatus: responses[1].status, complete,
    referenceBodyMatches: complete && JSON.stringify(children(actual, beta)) === JSON.stringify(children(expected, beta)),
    liveTextMatches: !!actual && !!original && prose(actual) === prose(original),
    liveBodyMatches: !!actual && !!original && JSON.stringify(children(actual, beta)) === JSON.stringify(children(original, live)),
    imagesChecked: new Set(assets).size, failedAssets,
    betaHasCover: !!byClass(docs[0], 'post-cover'), liveHasCover: !!byClass(docs[1], 'post-cover'),
    betaHasTags: !!byClass(docs[0], 'post-tags'), liveHasTags: !!byClass(docs[1], 'post-tags'),
  };
  results.push(result);
  console.log(`${path}: complete=${complete} reference=${result.referenceBodyMatches} liveText=${result.liveTextMatches} liveBody=${result.liveBodyMatches} images=${result.imagesChecked} failed=${failedAssets.length}`);
}
const summary = { checked: results.length, complete: results.filter(r => r.complete).length,
  referenceBodyMatches: results.filter(r => r.referenceBodyMatches).length,
  liveTextMatches: results.filter(r => r.liveTextMatches).length, liveBodyMatches: results.filter(r => r.liveBodyMatches).length,
  failedAssets: results.flatMap(r => r.failedAssets).length };
await writeFile(join(root, 'emdash-spike/generated/beta-comparison.json'), JSON.stringify({ at: new Date().toISOString(), summary, results }, null, 2));
console.log(JSON.stringify(summary));
assert.equal(summary.complete, results.length);
assert.equal(summary.referenceBodyMatches, results.length);
assert.equal(summary.failedAssets, 0);
