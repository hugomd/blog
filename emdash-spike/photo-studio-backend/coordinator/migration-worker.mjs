// Temporary, private operator entrypoint. Deploy only for the import, then
// restore worker.ts. It freezes beta mutations and is never exposed by EmDash.
import worker, { PhotoLibrary as Base } from './worker.ts';

export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/libraries/owner-beta/_migration/bootstrap' && request.method === 'POST') {
      return env.LIBRARIES.getByName('owner-beta').fetch(request);
    }
    if (!['GET', 'HEAD'].includes(request.method)) return Response.json({ error: 'migration_in_progress' }, { status: 503 });
    return worker.fetch(request, env);
  },
};

export class PhotoLibrary extends Base {
  async fetch(request) {
    if (new URL(request.url).pathname !== '/libraries/owner-beta/_migration/bootstrap') return super.fetch(request);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const input = await request.json();
    if (!/^migration-snapshots\/[a-zA-Z0-9-]+$/.test(input.prefix || '') || !/^[a-f0-9]{64}$/.test(input.digest || '')
      || !Number.isSafeInteger(input.expectedRevision)) return new Response(null, { status: 400 });
    const object = await this.env.PRIVATE_MEDIA.get(`${input.prefix}/prepared.json`);
    if (!object) return new Response(null, { status: 404 });
    const text = await object.text();
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
      .map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (digest !== input.digest) return new Response(null, { status: 409 });
    const { catalog, results } = JSON.parse(text);
    if (catalog.version !== 5 || !Array.isArray(catalog.photos) || !Array.isArray(catalog.albums)
      || !Array.isArray(results) || results.length !== catalog.photos.length
      || new Set(results.map(photo => photo.id)).size !== results.length
      || results.some(photo => !catalog.photos.some(item => item.id === photo.id))) return new Response(null, { status: 400 });
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS legacy_imports (id TEXT PRIMARY KEY, digest TEXT NOT NULL)');
    const prior = sql.exec('SELECT digest FROM legacy_imports WHERE id=?', input.prefix).toArray()[0];
    if (prior) return Response.json({ imported: prior.digest === digest }, { status: prior.digest === digest ? 200 : 409 });
    // Object copies are verified by the operator. Check all required keys again
    // before committing the catalog, including originals of archived photos.
    for (const photo of results) {
      if (!await this.env.PRIVATE_MEDIA.head(photo.originalKey)) return new Response(null, { status: 409 });
      for (const file of photo.files) {
        const object = await this.env.PRIVATE_MEDIA.head(file.key);
        if (!object || object.size !== file.bytes) return new Response(null, { status: 409 });
      }
    }
    const imported = this.ctx.storage.transactionSync(() => {
      const previous = sql.exec('SELECT digest FROM legacy_imports WHERE id=?', input.prefix).toArray()[0];
      if (previous) return previous.digest === digest;
      const current = sql.exec('SELECT catalog FROM library WHERE id=1').toArray()[0];
      const old = current ? JSON.parse(current.catalog) : { revision: 0, photos: [], albums: [] };
      if (old.revision !== input.expectedRevision || old.photos.length || old.albums.length
        || sql.exec('SELECT id FROM photos LIMIT 1').toArray().length
        || sql.exec("SELECT id FROM jobs WHERE state IN ('queued','running','committing','paused') LIMIT 1").toArray().length
        || sql.exec("SELECT id FROM library_actions WHERE state IN ('queued','running','paused') LIMIT 1").toArray().length
        || sql.exec('SELECT id FROM uploads WHERE expires_at > ? AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id=uploads.id) LIMIT 1', Date.now()).toArray().length) return false;
      sql.exec('INSERT INTO library VALUES (1,?) ON CONFLICT(id) DO UPDATE SET catalog=excluded.catalog', JSON.stringify(catalog));
      for (const photo of results) sql.exec('INSERT INTO photos VALUES (?,?,?)', photo.id, photo.jobId, JSON.stringify(photo));
      sql.exec('INSERT INTO legacy_imports VALUES (?,?)', input.prefix, digest);
      return true;
    });
    return Response.json({ imported }, { status: imported ? 200 : 409 });
  }
}
