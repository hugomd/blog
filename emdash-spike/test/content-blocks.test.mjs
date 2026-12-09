import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { DatabaseSync } from 'node:sqlite';
import { createDialect } from 'emdash/db/sqlite';
import { runMigrations } from 'emdash/db';
import { ContentRepository } from 'emdash';
import { getPlatformProxy } from 'wrangler';
import { convertContent } from '../scripts/content-blocks.mjs';
import { prepareContentD1, applyContentD1 } from '../scripts/content-d1.mjs';
import { migrateContent } from '../scripts/migrate-content.mjs';
import { createRenderer } from '../renderer/render.mjs';
import { postSeed, importPosts } from '../scripts/import-posts.mjs';
import { headingId } from '../src/embeds/headings.mjs';
import { renderNativeCodes, codeKey } from '../src/embeds/native-code.mjs';
import { parseFragment } from 'parse5';

const root = fileURLToPath(new URL('../../', import.meta.url));
const snapshots = JSON.parse(await readFile(new URL('./fixtures/social.json', import.meta.url)));
const renderer = await createRenderer({ snapshots, offline: true, work: join(root, '.amp/in/orb-backup/native-block-tests/renderer') });

test('native blocks retain ordering, marks, nested numbering, code and exceptional fragments through the real editor', async () => {
  const source = '<h2 id="original-anchor">Heading</h2><p>Before <strong>bold</strong> <a href="/keep">link</a> <img src="https://example.org/a.jpg" alt="First"> after <code>a  b</code> <img src="https://example.org/b.jpg"> end.</p>'
    + '<ol start="4"><li>Four<ul><li>Nested</li></ul></li><li>Five</li></ol><ol start="9"><li>Nine</li></ol>'
    + '<pre><code class="language-js">a &lt; b\n  c()</code></pre><p>Keep <span class="sidenote">a special note</span>.</p>'
    + '<script type="application/javascript" src="https://gist.github.com/hugomd/abc123.js"></script>';
  const blocks = await convertContent([{ _type: 'hugoMarkdown', _key: 'body', source }], { slug: 'block-contract' }, { renderer: { render: async () => ({ html: source }) } });
  assert.equal(headingId(blocks[0]), 'original-anchor');
  assert.deepEqual(blocks.slice(1, 6).map(n => n._type), ['block', 'image', 'block', 'image', 'block']);
  assert.equal(blocks[1].children.find(n => n.text === 'bold').marks[0], 'strong');
  assert.equal(blocks[1].markDefs[0].href, '/keep');
  assert.equal(blocks[3].children.find(n => n.marks.includes('code')).text, 'a  b');
  const lists = blocks.filter(n => n.listItem);
  assert.deepEqual(lists.map(n => [n.children[0].text, n.level, n.listStart]), [['Four', 1, 4], ['Nested', 2, undefined], ['Five', 1, 4], ['Nine', 1, 9]]);
  assert.notEqual(lists[0].listId, lists[3].listId);
  assert.equal(blocks.find(n => n._type === 'code').code, 'a < b\n  c()');
  assert.equal(blocks.find(n => n._type === 'hugoHtml').html, '<p>Keep <span class="sidenote">a special note</span>.</p>');
  assert.equal(blocks.at(-1)._type, 'githubGist');
  assert.deepEqual(await convertContent(blocks, {}, {}), blocks, 'A second conversion does not touch native author edits');
  const missing = { render: async () => ({ html: `<img src="/hugo-assets/${'a'.repeat(64)}/new.png">` }), asset: async () => ({ body: Buffer.from('bytes') }) };
  await assert.rejects(convertContent([{ _type: 'hugoMarkdown', source: '' }], {}, { renderer: missing }), /Import this asset/);
  const customized = '<p><span class="meta">This is post number 1 in my <a href="https://100daystooffload.com/">100 Days To Offload</a> challenge. <a href="/my-edited-link/">View all posts</a> or <a href="/tags/100daystooffload/index.xml">subscribe via RSS</a>.</span></p>'
    + '<pre><code>code</code>Keep this extra text</pre><pre style="color:red"><code>styled</code></pre>';
  const preserved = await convertContent([{ _type: 'hugoMarkdown', source: customized }], {}, { renderer: { render: async () => ({ html: customized }) } });
  assert.ok(preserved.every(n => n._type === 'hugoHtml'));
  assert.equal(preserved.map(n => n.html).join(''), customized, 'Customized notices and code markup survive unchanged');
});

test('batched native code preserves literal shortcode examples, fences and distinct code bodies', async () => {
  const codes = ['{{< sidenote "literal" 2 >}}example{{< /sidenote >}}', '```\n</code>\n```',
    ...Array.from({ length: 12 }, (_, i) => `echo example-${i}`)].map(code => ({ _type: 'code', code, language: 'text' }));
  const rendered = await renderNativeCodes(codes, async (_, options) => Response.json(await renderer.render(JSON.parse(options.body))));
  const text = node => node.nodeName === '#text' ? node.value : (node.childNodes || []).map(text).join('');
  for (const node of codes) assert.equal(text(parseFragment(rendered.get(codeKey(node)))).trim(), node.code);
});

test('a guarded D1 conversion preserves different draft/live/history bodies, lifecycle and unrelated content', async () => {
  const work = join(root, '.amp/in/orb-backup/native-block-tests');
  await mkdir(work, { recursive: true });
  const dir = await mkdtemp(join(work, 'run-'));
  const baseline = join(dir, 'before.sqlite');
  const db = new Kysely({ dialect: createDialect({ url: `file:${baseline}` }) });
  let entry, control, before;
  try {
    await runMigrations(db);
    const seed = await postSeed();
    seed.content.posts = seed.content.posts.filter(p => p.slug === 'the-fast-web');
    await importPosts(db, seed);
    entry = await db.selectFrom('ec_posts').selectAll().executeTakeFirstOrThrow();
    const repo = new ContentRepository(db);
    await repo.publish('posts', entry.id, entry.published_at);
    await repo.updateDraftAware('posts', entry.id, { data: { title: 'Unpublished title',
      content: [{ _type: 'hugoMarkdown', _key: 'draft-body', source: '## Private heading\n\nAn **edited draft**, not the Git source.' }] } });
    control = await repo.create({ type: 'posts', slug: 'unrelated-capture', status: 'draft', data: { title: 'Control', content: [{ _type: 'writerMarkdown', _key: 'capture', source: 'Leave this alone.' }] } });
    before = await db.selectFrom('ec_posts').selectAll().where('id', '=', entry.id).executeTakeFirstOrThrow();
  } finally { await db.destroy(); }
  const converted = join(dir, 'converted.sqlite');
  const plan = await prepareContentD1(baseline, converted, { renderer });
  assert.equal(plan.report.entries.length, 1);
  assert.ok(plan.report.revisions >= 2);
  const result = new Kysely({ dialect: createDialect({ url: `file:${converted}` }) });
  try {
    const after = await result.selectFrom('ec_posts').selectAll().where('id', '=', entry.id).executeTakeFirstOrThrow();
    for (const key of Object.keys(before).filter(key => !['content', 'version'].includes(key))) assert.equal(after[key], before[key], key);
    const history = await result.selectFrom('revisions').selectAll().where('entry_id', '=', entry.id).execute();
    const live = JSON.parse(history.find(r => r.id === before.live_revision_id).data).content;
    const draft = JSON.parse(history.find(r => r.id === before.draft_revision_id).data).content;
    assert.equal(live[0]._type, 'offloadNotice');
    assert.equal(live[0].sequence, 1);
    assert.equal(draft[0].children[0].text, 'Private heading');
    assert.equal(draft[1].children.find(n => n.text === 'edited draft').marks[0], 'strong');
    assert.equal(JSON.parse((await result.selectFrom('ec_posts').select('content').where('id', '=', control.id).executeTakeFirstOrThrow()).content)[0]._type, 'writerMarkdown');
    assert.equal((await migrateContent(result, { renderer, apply: true })).entries.length, 0);
  } finally { await result.destroy(); }

  const configPath = join(dir, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ name: 'native-content-test', compatibility_date: '2026-11-25', d1_databases: [{ binding: 'DB', database_name: 'test', database_id: '00000000-0000-0000-0000-000000000088', remote: false }] }));
  const proxy = await getPlatformProxy({ configPath, persist: false, remoteBindings: false, envFiles: [] });
  const source = new DatabaseSync(baseline, { readOnly: true });
  const quote = name => `"${name.replaceAll('"', '""')}"`;
  const d1 = proxy.env.DB;
  try {
    const schema = source.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const table of schema.filter(n => n.type === 'table')) await d1.prepare(table.sql).run();
    const inserts = [d1.prepare('PRAGMA defer_foreign_keys = ON')];
    for (const table of schema.filter(n => n.type === 'table')) for (const row of source.prepare(`SELECT * FROM ${quote(table.name)}`).all()) {
      inserts.push(d1.prepare(`INSERT INTO ${quote(table.name)} (${Object.keys(row).map(quote)}) VALUES (${Object.keys(row).map(() => '?')})`).bind(...Object.values(row)));
    }
    await d1.batch(inserts);
    for (const item of schema.filter(n => n.type !== 'table')) await d1.prepare(item.sql).run();
    assert.equal((await applyContentD1(d1, plan)).status, 'ready');
    const race = { prepare: sql => d1.prepare(sql), batch: async statements => {
      await d1.prepare('UPDATE ec_posts SET title = ? WHERE id = ?').bind('Concurrent edit', entry.id).run();
      return d1.batch(statements);
    } };
    await assert.rejects(applyContentD1(race, plan, { apply: true }), /CHECK constraint/);
    assert.equal((await d1.prepare('SELECT content FROM ec_posts WHERE id = ?').bind(entry.id).first()).content, before.content);
    await assert.rejects(applyContentD1(d1, plan), /Stale content plan/);
    await d1.prepare('UPDATE ec_posts SET title = ? WHERE id = ?').bind(before.title, entry.id).run();
    const fail = { prepare: sql => d1.prepare(sql), batch: statements => d1.batch([...statements, d1.prepare('INSERT INTO hugo_d1_content_runs (id) VALUES (?)').bind(plan.id)]) };
    await assert.rejects(applyContentD1(fail, plan, { apply: true }), /UNIQUE constraint/);
    assert.equal((await d1.prepare('SELECT content FROM ec_posts WHERE id = ?').bind(entry.id).first()).content, before.content);
    assert.equal((await applyContentD1(d1, plan, { apply: true })).status, 'applied');
    assert.equal((await applyContentD1(d1, plan, { apply: true })).status, 'already-applied');
  } finally { source.close(); await proxy.dispose(); }
});
