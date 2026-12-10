import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fingerprintAssets } from '../scripts/fingerprint-assets.mjs';

test('asset URLs track final bytes and font dependencies; only fingerprinted files cache immutably', async t => {
  const work = fileURLToPath(new URL('../../.amp/in/orb-backup/asset-tests/', import.meta.url));
  await mkdir(work, { recursive: true });
  const directory = await mkdtemp(join(work, 'run-'));
  const sources = {
    '/spike/blog.css': Buffer.from('@font-face{src:url(/fonts/body.woff2)} @font-face{src:url("/fonts/other.woff")}'),
    '/spike/photos.css': Buffer.from('body { color: black; }'),
    '/spike/photos.js': Buffer.from('console.log("gallery");'),
    '/fonts/body.woff2': Buffer.from([0, 17, 128, 255]),
    '/fonts/other.woff': Buffer.from([11, 12, 13]),
  };
  const first = await fingerprintAssets(directory, sources);
  assert.deepEqual(await fingerprintAssets(directory, sources), first, 'Identical builds keep their URLs');
  const css = await readFile(join(directory, first['/spike/blog.css']), 'utf8');
  assert.ok(css.includes(first['/fonts/body.woff2']));
  assert.ok(css.includes(first['/fonts/other.woff']));
  assert.ok(!css.includes('/fonts/'));
  sources['/fonts/body.woff2'] = Buffer.from([0, 18, 128, 255]);
  const changedFont = await fingerprintAssets(directory, sources);
  for (const key of Object.keys(sources)) {
    if (key === '/fonts/body.woff2' || key === '/spike/blog.css') assert.notEqual(changedFont[key], first[key]);
    else assert.equal(changedFont[key], first[key]);
  }
  sources['/spike/photos.css'] = Buffer.from('body { color: white; }');
  sources['/spike/photos.js'] = Buffer.from('console.log("updated gallery");');
  const changed = await fingerprintAssets(directory, sources);
  assert.notEqual(changed['/spike/photos.css'], changedFont['/spike/photos.css']);
  assert.notEqual(changed['/spike/photos.js'], changedFont['/spike/photos.js']);
  await writeFile(join(directory, 'legacy.css'), 'body {}');
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true,
    script: 'export default { fetch() { return new Response(null, {status: 404}); } };',
    compatibilityDate: '2026-12-07', assets: { directory, binding: 'ASSETS' } }));
  t.after(() => mf.dispose());
  for (const url of Object.values(changed)) {
    const response = await mf.dispatchFetch(`https://example.test${url}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(url.includes(createHash('sha256').update(bytes).digest('hex')), 'Hash identifies served bytes');
    const head = await mf.dispatchFetch(`https://example.test${url}`, { method: 'HEAD' });
    assert.equal(head.headers.get('cache-control'), response.headers.get('cache-control'));
    assert.equal(await head.text(), '');
    assert.equal((await mf.dispatchFetch(`https://example.test${url}`, { headers: { 'If-None-Match': response.headers.get('etag') } })).status, 304);
  }
  const missing = await mf.dispatchFetch(`https://example.test${changed['/spike/photos.js'].replace(/[a-f0-9]{64}/, '0'.repeat(64))}`);
  assert.equal(missing.status, 404);
  assert.ok(!missing.headers.get('cache-control')?.includes('immutable'));
  const legacy = await mf.dispatchFetch('https://example.test/legacy.css');
  assert.equal(legacy.status, 200);
  assert.ok(!legacy.headers.get('cache-control')?.includes('immutable'));
});
