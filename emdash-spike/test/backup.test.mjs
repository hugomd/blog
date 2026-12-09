import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { capture, verify, rehearse, snapshotSQLite, snapshotD1, restoreSQLite, assertIdle } from '../scripts/backup.mjs';

test('backup restores drafts, receipts, exact SQL values and media; changing, busy or corrupt sources cannot complete', async t => {
  const parent = resolve('.amp/in/orb-backup/backup-tests'); await mkdir(parent, { recursive: true });
  const work = await mkdtemp(resolve(parent, 'run-'));
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true,
    script: 'export default {fetch(){return new Response(null,{status:404})}}', compatibilityDate: '2026-12-08',
    r2Buckets: ['cms', 'private', 'public', 'protected'], d1Databases: ['DB'] }));
  t.after(() => mf.dispose());
  const d1 = await mf.getD1Database('DB');
  await d1.exec('CREATE TABLE posts(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, draft TEXT, bytes BLOB, large INTEGER, precise REAL);');
  await d1.prepare('INSERT INTO posts(title,draft,bytes,large,precise) VALUES (?,?,?,9223372036854775806,?)').bind("Owner's title", 'Private\0draft ☃', [0, 255, 32], 1.2345678901234567).run();
  await d1.prepare('INSERT INTO posts(id,title) VALUES (9,?)').bind('deleted entry').run();
  await d1.prepare('DELETE FROM posts WHERE id=9').run();
  const cms = await snapshotD1(d1);
  await restoreSQLite(cms, resolve(work, 'cms.sqlite'));
  const check = new DatabaseSync(resolve(work, 'cms.sqlite'));
  const row = check.prepare('SELECT title,draft,hex(bytes) AS bytes,CAST(large AS TEXT) AS large,precise FROM posts').get();
  assert.deepEqual({ ...row }, { title: "Owner's title", draft: 'Private\0draft ☃', bytes: '00FF20', large: '9223372036854775806', precise: 1.2345678901234567 });
  assert.equal(check.prepare('INSERT INTO posts(title) VALUES (?) RETURNING id').get('next').id, 10);
  check.close();
  const studioPath = resolve(work, 'studio.sqlite'), studioDb = new DatabaseSync(studioPath);
  studioDb.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,state TEXT); CREATE TABLE library_actions(id TEXT PRIMARY KEY,state TEXT);
    CREATE TABLE uploads(id TEXT PRIMARY KEY, expires_at INTEGER); CREATE TABLE library(id INTEGER PRIMARY KEY,catalog TEXT);
    INSERT INTO jobs VALUES ('receipt-1','succeeded'); INSERT INTO library_actions VALUES ('action-1','succeeded');
    INSERT INTO library VALUES (1,'{"revision":203,"photos":[],"albums":[]}');`);
  t.after(() => studioDb.close());
  const studio = snapshotSQLite(studioPath), databases = async () => ({ cms, studio });
  const buckets = Object.fromEntries(await Promise.all(['cms', 'private', 'public', 'protected'].map(async b => [b, await mf.getR2Bucket(b)])));
  await buckets.cms.put('cover.jpg', new Uint8Array([0, 1, 2, 254]), { httpMetadata: { contentType: 'image/jpeg', cacheExpiry: new Date('2030-02-03T04:05:06Z') }, customMetadata: { alt: 'different bytes' } });
  await buckets.private.put('originals/photo-1', 'Original, not a thumbnail');
  await buckets.public.put('index.json', '{"photos":[]}');
  await buckets.protected.put('releases/live.json', '{"albums":["private"]}');
  await buckets.private.put('migration-snapshots/old/copy', 'historical backup excluded');
  await buckets.protected.put('auth-attempts/temporary', 'visitor budget excluded');
  const backup = resolve(work, 'backup');
  assert.equal((await capture(backup, { databases, buckets, source: 'synthetic' })).objects, 4);
  assert.equal((await stat(backup)).mode & 0o777, 0o700);
  const manifest = await verify(backup);
  assert.equal((await stat(resolve(backup, 'cms.json'))).mode & 0o777, 0o600);
  assert.equal((await rehearse(backup, resolve(work, 'restored'))).objects, 4);
  await assert.rejects(rehearse(backup, resolve(work, 'restored')), { code: 'EEXIST' });
  assert.deepEqual(snapshotSQLite(resolve(work, 'restored/studio.sqlite')), studio);
  const changed = resolve(work, 'changed'); let reads = 0;
  await assert.rejects(capture(changed, { buckets, source: 'synthetic', databases: async () => {
    if (++reads === 2) studioDb.exec("UPDATE library SET catalog='changed'");
    return { cms, studio: snapshotSQLite(studioPath) };
  } }), /Database changed/);
  await assert.rejects(readFile(resolve(changed, 'manifest.json')), { code: 'ENOENT' });
  const moved = resolve(work, 'object-changed');
  await assert.rejects(capture(moved, { databases, source: 'synthetic',
    buckets: { ...buckets, public: { list: (...args) => buckets.public.list(...args), get: async (...args) => {
      const result = await buckets.public.get(...args); await buckets.private.put('new-original', 'concurrent upload'); return result;
    } } } }), /Objects changed/);
  await assert.rejects(readFile(resolve(moved, 'manifest.json')), { code: 'ENOENT' });
  studioDb.exec("INSERT INTO jobs VALUES ('blocked','paused')");
  assert.throws(() => assertIdle(snapshotSQLite(studioPath)), /Finish Studio/);
  studioDb.exec("DELETE FROM jobs WHERE id='blocked'");
  studioDb.prepare('INSERT INTO uploads VALUES (?,?)').run('active', Date.now() + 60_000);
  assert.throws(() => assertIdle(snapshotSQLite(studioPath)), /multipart/);
  const file = resolve(backup, manifest.objects[0].file), bytes = await readFile(file);
  bytes[0] ^= 1; await writeFile(file, bytes);
  await assert.rejects(rehearse(backup, resolve(work, 'corrupt-restore')), /checksum/);
  await assert.rejects(stat(resolve(work, 'corrupt-restore')), { code: 'ENOENT' });
});

test('Cloudflare gap backups retain replaced/deleted media and restore the real Studio database', async t => {
  const app = new URL('../', import.meta.url).pathname;
  const script = (await build({ stdin: { resolveDir: app, contents: `
    import worker, { PhotoLibrary as Base } from './photo-studio-backend/coordinator/worker.ts';
    import { backupGaps } from './photo-studio-backend/coordinator/backup.mjs';
    export class PhotoLibrary extends Base {
      async seed(sql) { this.ctx.storage.sql.exec(sql); }
    }
    export default { async fetch(request, env, ctx) {
      const mode = new URL(request.url).pathname;
      if(mode === '/seed') { await env.LIBRARIES.getByName('test').seed(await request.text()); return new Response('OK'); }
      if(mode === '/scheduled') { await worker.scheduled({cron:'37 3 * * *'},env); return new Response('OK'); }
      if(mode === '/change') {
        const bucket = env.CMS_MEDIA;
        env = {...env, CMS_MEDIA: {list: o => bucket.list(o), get: async (...args) => {
          const object = await bucket.get(...args);
          await bucket.put('late.jpg', 'concurrent edit'); return object;
        }}};
      }
      try { return Response.json(await backupGaps(env)); }
      catch(error) { return new Response(error.message, {status:409}); }
    }};
  ` }, bundle: true, write: false, platform: 'neutral', format: 'esm', external: ['node:*', 'cloudflare:workers'] })).outputFiles[0].text;
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script,
    compatibilityDate: '2026-12-08', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
    bindings: { BACKUP_LIBRARY: 'test' }, r2Buckets: ['CMS_MEDIA', 'PRIVATE_MEDIA', 'PUBLIC_DELIVERY', 'PROTECTED_DELIVERY', 'BACKUPS'] }));
  t.after(() => mf.dispose());
  const seed = sql => mf.dispatchFetch('http://test/seed', {method: 'POST', body: sql});
  await seed(`CREATE TABLE exact_values(id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, blob BLOB, large INTEGER);
    INSERT INTO exact_values VALUES(9,CAST(X'410042' AS TEXT),X'00FF',9223372036854775806);
    INSERT INTO exact_values(id) VALUES(20); DELETE FROM exact_values WHERE id=20;`);
  const cms = await mf.getR2Bucket('CMS_MEDIA'), backups = await mf.getR2Bucket('BACKUPS');
  await cms.put('photo.jpg', new Uint8Array([0, 17, 254]), { httpMetadata: { contentType: 'image/jpeg', cacheExpiry: new Date('2030-02-03T04:05:06Z') }, customMetadata: { caption: 'private' } });
  const run = async () => { const r = await mf.dispatchFetch('http://test/run'); assert.equal(r.status, 200, await r.clone().text()); return r.json(); };
  const first = await run(); assert.equal(first.copied, 1);
  const archive = await (await backups.get(first.key)).json();
  const item = archive.objects[0];
  assert.equal(item.sha256, createHash('sha256').update(new Uint8Array([0, 17, 254])).digest('hex'));
  assert.equal(item.httpMetadata.cacheExpiry, '2030-02-03T04:05:06.000Z');
  assert.equal(item.customMetadata.caption, 'private');
  const parent = resolve('.amp/in/orb-backup/backup-tests'); await mkdir(parent, { recursive: true });
  const work = await mkdtemp(resolve(parent, 'gap-'));
  await restoreSQLite(archive.studio, resolve(work, 'studio.sqlite'));
  const db = new DatabaseSync(resolve(work, 'studio.sqlite'));
  const values = db.prepare('SELECT text,hex(blob) blob,CAST(large AS TEXT) large FROM exact_values').get();
  assert.deepEqual({...values}, {text: 'A\0B', blob: '00FF', large: '9223372036854775806'});
  assert.equal(db.prepare('INSERT INTO exact_values(text) VALUES (?) RETURNING id').get('next').id, 21); db.close();
  assert.equal((await mf.dispatchFetch('http://test/scheduled')).status, 200);
  assert.equal((await run()).copied, 0);
  await cms.put('photo.jpg', 'replacement'); assert.equal((await run()).copied, 1);
  await cms.delete('photo.jpg'); assert.equal((await run()).objects, 0);
  assert.deepEqual(new Uint8Array(await (await backups.get(item.file)).arrayBuffer()), new Uint8Array([0, 17, 254]));
  const last = await (await backups.get('beta/latest.json')).text();
  await cms.put('photo.jpg', 'changed again');
  assert.equal((await mf.dispatchFetch('http://test/change')).status, 409);
  assert.equal(await (await backups.get('beta/latest.json')).text(), last);
  await seed("INSERT INTO library_actions(id,kind,state,input,created_at) VALUES('busy','publish','paused','{}',0)");
  assert.equal((await mf.dispatchFetch('http://test/run')).status, 409);
  assert.equal(await (await backups.get('beta/latest.json')).text(), last);
});
