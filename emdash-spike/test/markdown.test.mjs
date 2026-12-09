import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { createRenderer } from '../renderer/render.mjs';
import { inventory, files, invocations } from '../renderer/catalog.mjs';
import { renderMarkdown, renderMarkdownResult } from '../src/embeds/markdown.mjs';
import { parseFragment } from 'parse5';

const root = fileURLToPath(new URL('../../', import.meta.url));
const snapshots = JSON.parse(await readFile(new URL('./fixtures/social.json', import.meta.url), 'utf8'));
const renderer = await createRenderer({ snapshots, offline: true, work: join(root, '.amp/in/orb-backup/hugo-tests') });
const cases = await readFile(new URL('./fixtures/shortcodes.md', import.meta.url), 'utf8');
const context = { metadata: { title: 'Shortcode parity', sequence: 17 }, sourcePath: 'photos/2022/new-york/index.md', slug: 'shortcode-parity' };

test('app-submitted Markdown preserves formatting and sidenotes without executable HTML', async () => {
  const source = '## Safe heading\n\n**Keep formatting**.\n\n{{< sidenote "Read note" 19 >}}Safe **note**.{{< /sidenote >}}\n\n'
    + '<script>window.attack=true</script><img src="/safe.png" onerror="window.attack=true">'
    + '<svg onload="window.attack=true"></svg><a href="jav&#x61;script:alert(1)">Bad link</a>'
    + '<iframe src="/_emdash/admin" srcdoc="<script>alert(1)</script>"></iframe>'
    + '<iframe src="https://www.youtube.com/embed/abcdefghijk"></iframe>'
    + '<form action="/_emdash/api/content/posts"><input name="publish" type="submit"></form>';
  const transport = async (_, options) => Response.json(await renderer.render(JSON.parse(options.body)));
  const trusted = await renderMarkdown(source, { slug: 'security-control' }, transport);
  assert.match(trusted, /<script>window.attack/);
  const safe = await renderMarkdownResult(source, { slug: 'security-control', untrusted: true }, transport);
  const walk = node => [node, ...(node.childNodes || []).flatMap(walk)];
  const nodes = walk(parseFragment(safe.html + safe.toc));
  assert.ok(nodes.some(n => n.tagName === 'strong' && n.childNodes[0]?.value === 'Keep formatting'));
  assert.ok(nodes.some(n => n.tagName === 'input' && n.attrs.some(a => a.name === 'id' && a.value === 'sidenote__checkbox--19')));
  assert.ok(nodes.some(n => n.tagName === 'label' && n.attrs.some(a => a.name === 'for' && a.value === 'sidenote__checkbox--19')));
  assert.ok(nodes.some(n => n.tagName === 'iframe' && n.attrs.some(a => a.name === 'src' && a.value === 'https://www.youtube.com/embed/abcdefghijk')));
  for (const node of nodes) {
    assert.ok(!['script', 'svg', 'form', 'object', 'embed'].includes(node.tagName));
    for (const attr of node.attrs || []) {
      assert.ok(!/^on|^srcdoc$/.test(attr.name));
      assert.ok(!/javascript:/i.test(attr.value));
      if (node.tagName === 'iframe' && attr.name === 'src') assert.ok(attr.value.startsWith('https://www.youtube.com/'));
    }
  }
});

test('the audit covers every custom, theme and used built-in shortcode, including drafts', async () => {
  const report = await inventory(root);
  assert.deepEqual(Object.keys(report.shortcodes), ['100daystooffload', 'gallery', 'gist', 'highlight', 'image', 'note', 'pleroma', 'relref', 'sidenote', 'statictweet']);
  assert.equal(report.pages, 59);
  assert.equal(report.draftsAudited, 11);
  assert.equal(report.shortcodes.highlight.uses, 63);
  assert.equal(report.shortcodes.gist.uses, 12);
});

test('all published posts and public shortcode pages match a whole-site Hugo build, modulo asset proxy URLs', async () => {
  const work = join(root, '.amp/in/orb-backup/hugo-reference');
  await mkdir(join(work, 'layouts/_default'), { recursive: true });
  await cp(join(root, 'layouts/shortcodes'), join(work, 'layouts/shortcodes'), { recursive: true });
  await cp(join(root, 'layouts/_default/_markup'), join(work, 'layouts/_default/_markup'), { recursive: true });
  await writeFile(join(work, 'layouts/_default/single.html'), '{{ dict "path" .File.Path "html" .Content | jsonify | safeHTML }}');
  await mkdir(join(work, 'layouts/archive'), { recursive: true });
  await writeFile(join(work, 'layouts/archive/list.html'), '{{ dict "path" .File.Path "html" .Content | jsonify | safeHTML }}');
  const cache = join(work, 'cache');
  await mkdir(join(cache, 'filecache/getjson'), { recursive: true });
  for (const [url, value] of Object.entries(snapshots)) {
    const hash = createHash('md5').update(url + 'Accept: application/json\r\nUser-Agent: Hugo Static Site Generator\r\n').digest('hex');
    await writeFile(join(cache, 'filecache/getjson', hash), JSON.stringify(value));
  }
  const config = parse(await readFile(join(root, 'config.yaml'), 'utf8'));
  await writeFile(join(work, 'config.yaml'), stringify({ ...config, baseURL: 'https://renderer.invalid/', enableGitInfo: false,
    relativeURLs: false, minify: { minifyOutput: false }, contentDir: join(root, 'content'), layoutDir: join(work, 'layouts'),
    themesDir: join(root, 'themes'), publishDir: join(work, 'public'), resourceDir: join(work, 'resources'),
    caches: { getjson: { dir: cache, maxAge: -1 } }, disableKinds: ['home', 'section', 'taxonomy', 'term', 'RSS', 'sitemap', 'robotsTXT', '404'],
  }));
  await promisify(execFile)(join(root, 'bin/hugo'), ['--source', work, '--config', join(work, 'config.yaml'), '--quiet'], { timeout: 60000 });
  const reference = new Map();
  for (const file of await files(join(work, 'public'))) {
    if (!file.endsWith('.html')) continue;
    const text = await readFile(join(work, 'public', file), 'utf8');
    if (!text.startsWith('{')) continue; // Alias redirect documents, not page content.
    const page = JSON.parse(text);
    reference.set(page.path, page.html);
  }
  let checked = 0;
  for (const page of renderer.pages.filter(page => page.path.startsWith('post/') || invocations(page.source).length)) {
    const locale = page.path.endsWith('.fr.md') ? 'fr' : 'en';
    const slug = page.metadata.slug || page.path.split('/').at(-1).replace(/(?:\.fr)?\.md$/, '');
    const result = await renderer.render({ source: page.source, sourcePath: page.path, metadata: page.metadata, slug, locale });
    const normalize = html => html.replace(/\/hugo-assets\/[a-f0-9]{64}\/([^"<> ]+)/g, (_, path) => '/' + decodeURIComponent(path))
      .replace(/\b(src|href|data-src)="([^"]+)"/g, (attribute, name, value) => {
        const url = new URL(value, `https://renderer.invalid/${locale === 'fr' ? 'fr/' : ''}post/${slug}/`);
        return url.origin === 'https://renderer.invalid' ? `${name}="${url.pathname}${url.search}${url.hash}"` : attribute;
      });
    assert.equal(normalize(result.html), normalize(reference.get(page.path)), page.path);
    checked++;
  }
  console.log(`Compared ${checked} published posts/public shortcode pages with unmodified Hugo output.`);
});

test('all ten shortcodes preserve their contracts, including paragraph bodies, parameters and assets', async () => {
  const result = await renderer.render({ ...context, source: cases });
  const html = result.html;
  assert.match(html, /This is post number 17/);
  assert.match(html, /\/tags\/100daystooffload\/index.xml/);
  assert.match(html, /id="sidenote__checkbox--41"/);
  assert.match(html, /<span class="sidenote__paragraph">First <strong>bold<\/strong> paragraph.<\/span>/);
  assert.match(html, /<span class="sidenote__paragraph">Second paragraph with a <a href="https:\/\/example.com\/">link<\/a>/);
  assert.match(html, /Markdown <strong>label<\/strong>/);
  assert.match(html, /class="functional note"/);
  assert.match(html, /class="lntable"/);
  assert.match(html, /id="example-40"/);
  assert.equal((html.match(/class="line hl"/g) || []).length, 3);
  assert.match(html, /language-hcl/);
  assert.match(html.replace(/<\/?span\b[^>]*>/g, ''), /\{\{&lt;/); // Hugo removes the /* */ escape in code examples.
  assert.match(html, /href="\/post\/now-review-app-post\/"/);
  assert.match(html, /alt="A New York photograph"/);
  assert.match(html, /max-width: 320px; border-radius: 8px;/);
  assert.match(html, /class="functional twitter-quote"/);
  assert.match(html, /September 28, 2020/);
  assert.match(html, /class="functional pleroma-quote"/);
  assert.match(html, /March 26, 2021/);
  assert.match(html, /https:\/\/gist.github.com\/hugomd\/09c8b65f71133663e8c871bee52fe3f9.js/);
  assert.match(html, /class="justified-gallery"/);
  assert.equal((html.match(/class="galleryImg"/g) || []).length, 2);
  assert.match(html, /rowHeight : "180"/);
  assert.match(html, /margins : "8"/);
  const images = [...html.matchAll(/data-src="\/hugo-assets\/([a-f0-9]+)\/([^"]+)"/g)];
  assert.equal(images.length, 2);
  assert.match(images[0][2], /4_/); // Descending, not accidental filesystem order.
  for (const [, key, path] of images) {
    const image = await renderer.asset(key, decodeURIComponent(path));
    assert.equal(image.type, 'image/jpeg');
    assert.ok(image.body.length > 1000);
  }
  assert.equal(await renderer.asset(result.key, '../../config.yaml'), null);
});

test('source and page metadata changes invalidate rendered output; unknown shortcodes fail visibly', async () => {
  const source = '{{% 100daystooffload %}}';
  const first = await renderer.render({ source, metadata: { sequence: 3 } });
  const second = await renderer.render({ source, metadata: { sequence: 29 } });
  assert.match(first.html, /post number 3 /);
  assert.match(second.html, /post number 29 /);
  assert.notEqual(first.key, second.key);
  const edit = await renderer.render({ source: source + '\n\nAn edit.', metadata: { sequence: 29 } });
  assert.match(edit.html, /An edit/);
  assert.notEqual(edit.key, second.key);
  await assert.rejects(renderer.render({ source: '{{< unknown >}}' }), /Hugo render failed/);
  await assert.rejects(renderer.render({ source: '{{< pleroma "127.0.0.1" "123" >}}' }), /Unapproved/);
  await assert.rejects(renderMarkdown('source', {}, async () => Response.json({ error: 'Renderer failed' }, { status: 422 })), /Renderer failed/);
});
