import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlugin } from '../src/openring/plugin.mjs';

const rss = `<rss><channel><title>News &amp; notes</title><link>https://example.org/</link>
  <item><title>Older</title><link>/old</link><pubDate>2026-01-01</pubDate></item>
  <item><title><![CDATA[Latest & greatest]]></title><link>/new</link><pubDate>2026-02-01</pubDate></item>
  <item><title>Invalid</title><link>javascript:void(0)</link><pubDate>2026-03-01</pubDate></item>
</channel></rss>`;
const atom = `<feed><title>Atom</title><entry><title>First</title><link rel="self" href="/feed"/>
  <link rel="alternate" href="/post"/><updated>2026-04-01T00:00:00Z</updated></entry></feed>`;

test('manual and daily refresh share sources, preserve failed feeds and drop removed ones', async t => {
  const plugin = createPlugin();
  let current;
  const ctx = { storage: { ring: {
    get: () => current?.value, getVersioned: () => current,
    compareAndSet(id, revision, value) {
      assert.equal(id, 'current');
      assert.equal(revision, current?.revision ?? null);
      current = { revision: (revision ?? 0) + 1, value };
      return { applied: true };
    },
  } } };
  const save = feeds => plugin.routes.refresh.handler({ ...ctx, input: { feeds } });
  const read = () => plugin.routes.feeds.handler(ctx);
  const first = 'https://example.org/feed', second = 'https://example.net/atom';
  const request = t.mock.method(globalThis, 'fetch', async url => new Response(url === first ? rss : atom));
  assert.equal((await read()).feeds.length, 13);
  const result = await save(`${first}\n${second}\n  ${first}\n`);
  assert.equal(request.mock.callCount(), 2);
  assert.deepEqual(result.articles.map(a => a.url), ['https://example.net/post', 'https://example.org/new']);
  assert.equal(result.articles[1].source, 'News & notes');
  assert.equal(result.articles[1].title, 'Latest & greatest');
  for (const input of ['file:///invalid', 'https://127.0.0.1/', 'bad url', `${first}\n`.repeat(25)]) {
    assert.ok((await save(input)).error);
  }
  assert.equal(request.mock.callCount(), 2);
  request.mock.mockImplementation(async url => url === first ? new Response('unavailable', { status: 503 }) : new Response(atom.replace('First', 'Second')));
  await plugin.hooks.cron.handler({ name: 'refresh' }, ctx);
  assert.deepEqual((await read()).failed, [first]);
  assert.deepEqual((await read()).articles.map(a => a.title), ['Second', 'Latest & greatest']);
  assert.deepEqual((await save(first)).articles.map(a => a.title), ['Latest & greatest']);
  await save('');
  await plugin.hooks.cron.handler({ name: 'refresh' }, ctx);
  assert.deepEqual((await read()).articles, []);
  assert.equal(request.mock.callCount(), 5);
});
