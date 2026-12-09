import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { setTimeout as delay } from 'node:timers/promises';
import { onRequest as gateway } from '../../../photo-access/handler.mjs';
import { deliveryBucket } from '../../src/photos/studio-storage.mjs';

const directory = fileURLToPath(new URL('.', import.meta.url));
const requestId = () => `${Date.now()}-${randomBytes(16).toString('hex')}`;

test('native library publishes both audiences and recovers archive/delete without publishing other drafts', { timeout: 120_000 }, async t => {
  const scratch = fileURLToPath(new URL('../../../.amp/in/orb-backup/studio-library/', import.meta.url));
  await mkdir(scratch, { recursive: true });
  const work = await mkdtemp(`${scratch}run-`);
  const script = (await build({ stdin: { resolveDir: directory, contents: `
    import worker, {PhotoLibrary} from './worker.ts';
    let loseIndex = false;
    export class TestLibrary extends PhotoLibrary {
      constructor(ctx, env) {
        const bucket = env.PUBLIC_DELIVERY;
        super(ctx, {...env, PUBLIC_DELIVERY: new Proxy(bucket, {get(target,key) {
          if(key==='put') return async (...args)=>{const result=await target.put(...args);
            if(loseIndex && args[0]==='index.json'){loseIndex=false;throw Error('Lost acknowledgement');} return result;};
          const value=target[key];return typeof value==='function'?value.bind(target):value;
        }})});
      }
      async fetch(request) {
        const path=new URL(request.url).pathname;
        if(path==='/fixture') {
          for(const photo of await request.json()) this.ctx.storage.sql.exec('INSERT INTO photos VALUES (?,?,?)',photo.id,photo.jobId,JSON.stringify(photo));
          return new Response('OK');
        }
        if(path==='/lose-index'){loseIndex=true;return new Response('OK');}
        return super.fetch(request);
      }
    }
    export default worker;
  ` }, bundle: true, write: false, platform: 'neutral', format: 'esm', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
  let mf;
  async function start() {
    mf = new Miniflare(convertV4MiniflareOptions({ name: 'library-proof', script, modules: true,
      compatibilityDate: '2026-12-08', compatibilityFlags: ['nodejs_compat'], resourcePersistencePath: work,
      durableObjects: { LIBRARIES: { className: 'TestLibrary', useSQLite: true } },
      r2Buckets: ['PRIVATE_MEDIA', 'PUBLIC_DELIVERY', 'PROTECTED_DELIVERY'],
      bindings: { ALARM_INTERVAL_MS: '30', MEDIA_URL: 'https://media.example.test', GALLERY_URL: 'https://gallery.example.test/photos' } }));
    await mf.ready;
  }
  await start(); t.after(() => mf.dispose());
  const call = async (path, body, status = 200) => {
    const response = await mf.dispatchFetch(`http://library/libraries/owner${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
    const text = await response.text(); assert.equal(response.status, status, text);
    return JSON.parse(text);
  };
  const read = () => call('/library');
  const change = async body => call('/library/change', { revision: (await read()).revision, ...body });
  const submit = async (action, photoIds) => {
    const input = { revision: (await read()).revision, requestId: requestId(), action, ...(photoIds ? { photoIds } : {}) };
    await call('/library/actions', input, 202); return input;
  };
  const finish = async (input, state = 'succeeded') => {
    for (let i = 0; i < 1000; i++) {
      const action = (await read()).actions.find(action => action.id === input.requestId);
      if (action?.state === state) return action;
      if (action?.state === 'paused') assert.fail(JSON.stringify(action));
      await delay(25);
    }
    assert.fail('Action did not settle');
  };
  const a = 'a'.repeat(32), b = 'b'.repeat(32), c = 'c'.repeat(32);
  let source = await mf.getR2Bucket('PRIVATE_MEDIA');
  const namespace = await mf.getDurableObjectNamespace('LIBRARIES'), owner = namespace.idFromName('owner').toString();
  const fixtures = [];
  for (const [index, id] of [a, b, c].entries()) {
    const files = [];
    for (const name of ['640.jpg', '1280.jpg', '2560.jpg', ...(id === c ? ['video.mp4'] : [])]) {
      const body = Buffer.from(`${id}/${name}/synthetic bytes`), key = `photos/${owner}/${id}/${name}`;
      await source.put(key, body);
      files.push({ name, key, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), type: name.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg' });
    }
    await source.put(`originals/${owner}/${id}`, `original ${id}`);
    fixtures.push({ id, jobId: requestId(), kind: id === c ? 'video' : 'image', width: 17, height: 11, duration: id === c ? 2 : undefined,
      capturedDate: `2026-12-0${index + 1}`, exif: { Camera: 'Synthetic camera' }, blurhash: 'LKO2?U%2Tw=w]~RBVZRi};RPxuwH', files });
  }
  await mf.dispatchFetch('http://library/libraries/owner/fixture', { method: 'POST', body: JSON.stringify(fixtures) });
  const initial = await read(); assert.equal(initial.photos.length, 3);
  const edit = async (id, values = {}) => {
    const photo = (await read()).photos.find(photo => photo.id === id);
    return change({ ...photo, action: 'photo', photoId: id, albumIds: [], ...values });
  };
  await edit(a, { alt: 'Public image', caption: 'Visible <caption>', published: true, location: 'Melbourne' });
  await call('/library/change', { revision: initial.revision, action: 'order', photoIds: [] }, 409);
  await edit(b, { alt: 'Private only', caption: 'Must not leak' });
  const albumInput = { action: 'album', albumId: '', title: 'Private set', slug: 'private-set', description: 'Secret description',
    photoIds: [b, c], coverId: c, access: 'link', published: true, password: '', regenerateLink: false };
  const { albumId } = await change(albumInput);
  const publicAlbum = await change({ ...albumInput, title: 'Public set', slug: 'public-set', description: 'Public description', access: 'public', photoIds: [a], coverId: a });
  const publicBucket = await mf.getR2Bucket('PUBLIC_DELIVERY'), protectedBucket = await mf.getR2Bucket('PROTECTED_DELIVERY');
  assert.equal(await publicBucket.get('index.json'), null, 'private saves must never publish');
  assert.equal((await call('/library/actions', { revision: (await read()).revision, requestId: requestId(), action: 'republish' }, 409)).error, 'pending_changes');
  assert.equal((await read()).actions.length, 0, 'rejected republish must not lock the library');
  let publish = await submit('publish');
  await mf.dispose(); await start(); // Restart immediately after durable acceptance.
  await finish(publish);
  const live = async () => (await (await mf.getR2Bucket('PUBLIC_DELIVERY')).get('index.json')).json();
  let index = await live();
  assert.deepEqual(index.photos.map(photo => photo.id), [a]);
  assert.deepEqual(index.albums.map(album => album.id), [publicAlbum.albumId]);
  assert.equal(index.photos[0].blurhash, fixtures[0].blurhash);
  assert.equal(index.photos[0].location, 'Melbourne');
  assert.equal(index.photos[0].caption, 'Visible <caption>');
  assert.equal(index.photos[0].filename, undefined);
  assert.ok(!JSON.stringify(index).includes('Secret') && !JSON.stringify(index).includes('linkToken'));
  let protectedIndex = await (await (await mf.getR2Bucket('PROTECTED_DELIVERY')).get(`releases/${index.protectedRelease}.json`)).json();
  assert.deepEqual(protectedIndex.photos.map(photo => photo.id).sort(), [b, c]);
  assert.deepEqual(protectedIndex.albums[0].photoIds, [b, c]); assert.equal(protectedIndex.albums[0].coverId, c);
  assert.ok(!JSON.stringify(protectedIndex).includes('linkToken'));
  assert.equal((await read()).albums.find(album => album.id === albumId).passwordHash, undefined);
  const service = { fetch: (url, options) => mf.dispatchFetch(url, options) };
  const env = { PUBLIC_PHOTOS: deliveryBucket(service, 'public'), PROTECTED_PHOTOS: deliveryBucket(service, 'protected'),
    ALBUM_SESSION_SECRET: 'synthetic-library-test-secret-long-enough' };
  const visitor = (path, options = {}) => gateway({ request: new Request(`https://gallery.example.test/photos/private/${albumId}/${path}`, options), env });
  assert.equal((await visitor('catalog')).status, 401);
  const link = (await read()).albums.find(album => album.id === albumId).linkToken;
  const login = await visitor('login', { method: 'POST', headers: { Origin: 'https://gallery.example.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ key: link }) });
  assert.equal(login.status, 200); const cookie = login.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await visitor('catalog', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await visitor(`media/${a}/640.jpg`, { headers: { Cookie: cookie } })).status, 404);
  const range = await visitor(`media/${c}/video.mp4`, { headers: { Cookie: cookie, Range: 'bytes=2-7' } });
  assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 6);
  await change({ ...albumInput, albumId, regenerateLink: true });
  assert.equal((await visitor('catalog', { headers: { Cookie: cookie } })).status, 200, 'draft link edits do not revoke live access');
  await mf.dispatchFetch('http://library/libraries/owner/lose-index');
  publish = await submit('publish');
  await finish(publish, 'paused');
  // The index PUT committed even though its acknowledgement was lost.
  assert.equal((await visitor('catalog', { headers: { Cookie: cookie } })).status, 401);
  await mf.dispose(); await start();
  await call('/library/control', { requestId: publish.requestId, action: 'retry' });
  await finish(publish);
  await call('/library/actions', publish, 202); // Exact receipt survives later edits.
  await edit(a, { caption: 'Unpublished edit', published: false });
  const archive = await submit('archive', [a]); await finish(archive);
  index = await live(); assert.equal(index.photos.length, 0); assert.equal(index.albums[0].coverId, '');
  const privateSource = await mf.getR2Bucket('PRIVATE_MEDIA');
  assert.ok(await privateSource.get(`originals/${owner}/${a}`), 'archive keeps originals');
  for (const object of (await (await mf.getR2Bucket('PUBLIC_DELIVERY')).list({ prefix: 'releases/' })).objects)
    assert.ok(!(await (await (await mf.getR2Bucket('PUBLIC_DELIVERY')).get(object.key)).text()).includes(a), 'history redacted');
  await finish(await submit('restore', [a]));
  assert.equal((await live()).photos.length, 0, 'restore does not republish');
  const deletion = await submit('delete', [b]); await mf.dispose(); await start(); await finish(deletion);
  assert.equal((await read()).photos.some(photo => photo.id === b), false);
  assert.equal(await (await mf.getR2Bucket('PRIVATE_MEDIA')).get(`originals/${owner}/${b}`), null);
  assert.equal(await (await mf.getR2Bucket('PROTECTED_DELIVERY')).get(`photos/${b}/640.jpg`), null);
  assert.equal((await read()).photos.find(photo => photo.id === a).caption, 'Unpublished edit');
  const feed = await (await (await mf.getR2Bucket('PUBLIC_DELIVERY')).get('index.xml')).text();
  assert.ok(!feed.includes(b) && !feed.includes(c) && !feed.includes('Unpublished edit'));
  // Password hashing remains compatible with the unmodified visitor gateway.
  await change({ ...albumInput, albumId, photoIds: [c], coverId: c, access: 'password', password: 'synthetic password for testing' });
  await finish(await submit('publish'));
  const passwordLogin = await visitor('login', { method: 'POST', headers: { Origin: 'https://gallery.example.test', 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' }, body: JSON.stringify({ password: 'synthetic password for testing' }) });
  assert.equal(passwordLogin.status, 200);
  await finish(await submit('republish'));
  await mf.dispatchFetch('http://library/libraries/owner/lose-index');
  const interrupted = await submit('archive', [a]); await finish(interrupted, 'paused');
  const waiting = { revision: (await read()).revision, requestId: requestId(), action: 'archive', photoIds: [c] };
  await Promise.all(Array.from({ length: 4 }, () => call('/library/actions', waiting, 202)));
  assert.equal((await read()).actions.filter(action => action.id === waiting.requestId).length, 1);
  await call('/library/actions', { ...waiting, requestId: requestId() }, 409);
  await call('/library/control', { requestId: waiting.requestId, action: 'cancel' });
  await call('/library/control', { requestId: interrupted.requestId, action: 'retry' });
  await finish(interrupted);
  assert.equal((await read()).photos.find(photo => photo.id === c).archived, false, 'cancelling a waiting batch never archives it');
});
