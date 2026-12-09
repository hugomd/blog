import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { coverResponse } from '../src/media/cover.mjs';

test('public cover delivery follows publication and never exposes draft-only or unrelated media', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE media (id TEXT, storage_key TEXT, mime_type TEXT, status TEXT);
    CREATE TABLE ec_posts (status TEXT, deleted_at TEXT, featured_image TEXT);
    INSERT INTO media VALUES ('cover', 'object-key', 'image/png', 'ready'), ('unrelated', 'private-key', 'image/png', 'ready');
    INSERT INTO ec_posts VALUES ('draft', NULL, '{"id":"cover"}');`);
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const env = { DB: { prepare: sql => ({ bind: id => ({ first: async () => db.prepare(sql).get(id) }) }) },
    MEDIA: { get: async key => { assert.equal(key, 'object-key'); return { body: bytes }; } } };
  const get = (id = 'cover', method = 'GET') => coverResponse({ request: new Request(`https://example.com/post-cover/${id}`, { method }), id, env });
  try {
    assert.equal((await get()).status, 404);
    db.exec("UPDATE ec_posts SET status='published'");
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    assert.equal(await (await get('cover', 'HEAD')).text(), '');
    assert.equal((await get('unrelated')).status, 404);
    assert.equal((await get('missing')).status, 404);
    assert.equal((await get('cover', 'POST')).status, 405);
    db.exec("UPDATE media SET status='pending' WHERE id='cover'");
    assert.equal((await get()).status, 404);
    db.exec("UPDATE media SET status='ready'; UPDATE ec_posts SET deleted_at='2026-12-07'");
    assert.equal((await get()).status, 404);
    db.exec("UPDATE ec_posts SET deleted_at=NULL, status='draft'");
    assert.equal((await get()).status, 404);
  } finally { db.close(); }
});
