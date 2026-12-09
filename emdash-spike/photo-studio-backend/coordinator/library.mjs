import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CatalogError, emptyCatalog, changeCatalog, project, redact, changes, rss } from './catalog.mjs';

const json = value => JSON.stringify(value);
const uuid = () => randomBytes(16).toString('hex');

// One instance belongs to one PhotoLibrary DO. SQL holds authority; R2 holds only
// immutable media and explicit publication projections. No canonical state lives in a container.
export class Library {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS library (id INTEGER PRIMARY KEY CHECK(id=1), catalog TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS library_actions (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      kind TEXT NOT NULL, state TEXT NOT NULL, input TEXT NOT NULL, snapshot TEXT, plan TEXT, error TEXT, created_at INTEGER NOT NULL);`);
  }
  rows(sql, ...args) { return this.ctx.storage.sql.exec(sql, ...args).toArray(); }
  catalog() {
    const row = this.rows('SELECT catalog FROM library WHERE id=1')[0];
    const catalog = row ? JSON.parse(row.catalog) : emptyCatalog();
    // Adopt the already-verified upload slice without rewriting originals or IDs.
    const known = new Set(catalog.photos.map(photo => photo.id));
    for (const row of this.rows(`SELECT photos.id, photos.result, uploads.filename, jobs.created_at
      FROM photos LEFT JOIN jobs ON photos.job_id=jobs.id LEFT JOIN uploads ON uploads.id=photos.job_id`)) {
      if (known.has(row.id)) continue;
      const result = JSON.parse(row.result);
      catalog.photos.push({ id: row.id, filename: result.filename || row.filename || row.id,
        uploadedAt: result.uploadedAt || new Date(row.created_at || Date.now()).toISOString(),
        alt: '', caption: '', location: '', tags: [], published: false, archived: false,
        capturedDate: result.capturedDate, exif: result.exif, width: result.width, height: result.height,
        kind: result.kind, ...(result.duration ? { duration: result.duration } : {}), blurhash: result.blurhash });
      catalog.revision++;
    }
    this.save(catalog);
    return catalog;
  }
  save(catalog) {
    this.ctx.storage.sql.exec('INSERT INTO library VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET catalog=excluded.catalog', json(catalog));
  }
  first() { return this.rows("SELECT * FROM library_actions WHERE state IN ('queued','running','paused') ORDER BY seq LIMIT 1")[0]; }
  busy() { return !!this.first(); }
  deleting(photoId) {
    const row = this.rows('SELECT catalog FROM library WHERE id=1')[0];
    return row && JSON.parse(row.catalog).photos.some(photo => photo.id === photoId && photo.deleting);
  }
  configuration() {
    if (!this.env.PUBLIC_DELIVERY || !this.env.PROTECTED_DELIVERY || !this.env.MEDIA_URL || !this.env.GALLERY_URL)
      throw new CatalogError('delivery_unavailable', 503);
  }
  async live() {
    const object = await this.env.PUBLIC_DELIVERY.get('index.json');
    const publicCatalog = object ? await object.json() : { version: 1, photos: [], albums: [] };
    const protectedObject = publicCatalog.protectedRelease
      ? await this.env.PROTECTED_DELIVERY.get(`releases/${publicCatalog.protectedRelease}.json`) : null;
    if (publicCatalog.protectedRelease && !protectedObject) throw new CatalogError('delivery_unavailable', 503);
    return { publicCatalog, protectedCatalog: protectedObject ? await protectedObject.json() : { version: 1, photos: [], albums: [] }, etag: object?.etag || '' };
  }
  async read(offset = 0) {
    this.configuration();
    if (!Number.isSafeInteger(offset) || offset < 0) throw new CatalogError('invalid_cursor');
    const live = await this.live(), catalog = this.catalog();
    // Catalog and action state are read synchronously from the same SQL snapshot.
    const actions = this.rows('SELECT id, kind, state, error, created_at, plan FROM library_actions ORDER BY seq DESC LIMIT 100')
      .map(({ plan, ...action }) => ({ ...action, completed: plan ? JSON.parse(plan).step : 0, total: plan ? JSON.parse(plan).tasks.length : 0 }));
    return { revision: catalog.revision, photos: catalog.photos.slice(offset, offset + 60), total: catalog.photos.length,
      albums: catalog.albums.map(({ passwordHash, linkHash, accessVersion, ...album }) => ({ ...album, passwordSet: !!passwordHash })),
      photostreamOrder: catalog.photostreamOrder, actions,
      publication: { public: changes(project(catalog, this.env.MEDIA_URL), live.publicCatalog),
        protected: changes(project(catalog, this.env.MEDIA_URL, true), live.protectedCatalog) },
      galleryURL: this.env.GALLERY_URL, liveRevision: live.publicCatalog.revision ?? null };
  }
  assertRevision(input, catalog) {
    if (!Number.isSafeInteger(input?.revision) || input.revision !== catalog.revision) throw new CatalogError('revision_conflict', 409);
  }
  change(input) {
    this.configuration();
    if (this.busy()) throw new CatalogError('library_busy', 409);
    const catalog = this.catalog();
    this.assertRevision(input, catalog);
    const albumId = changeCatalog(catalog, input.action, input);
    catalog.revision++; this.save(catalog);
    return { revision: catalog.revision, ...(albumId ? { albumId } : {}) };
  }
  async submit(input) {
    this.configuration();
    if (!input || !/^\d{13}-[a-f0-9]{32}$/.test(input.requestId || '')
      || !['publish', 'republish', 'archive', 'restore', 'delete'].includes(input.action)) throw new CatalogError('invalid_action');
    const prior = this.rows('SELECT * FROM library_actions WHERE id=?', input.requestId)[0];
    if (prior) {
      if (prior.input !== json(input)) throw new CatalogError('request_conflict', 409);
      return { id: prior.id, state: prior.state };
    }
    const age = Date.now() - Number(input.requestId.slice(0, 13));
    if (age > 86400_000 || age < -300_000) throw new CatalogError('request_expired', 409);
    const catalog = this.catalog(); this.assertRevision(input, catalog);
    const publication = ['publish', 'republish'].includes(input.action);
    if (!publication) {
      if (!Array.isArray(input.photoIds) || !input.photoIds.length || input.photoIds.length > 1000
        || new Set(input.photoIds).size !== input.photoIds.length
        || input.photoIds.some(value => !catalog.photos.some(photo => photo.id === value && !photo.deleting
          && (input.action === 'delete' || (input.action === 'restore' ? photo.archived : !photo.archived))))) throw new CatalogError('invalid_membership');
    }
    if (input.action === 'republish') {
      const live = await this.live();
      const differs = (a, b) => !isDeepStrictEqual(a.photos, b.photos) || !isDeepStrictEqual(a.albums, b.albums);
      if (differs(project(catalog, this.env.MEDIA_URL), live.publicCatalog)
        || differs(project(catalog, this.env.MEDIA_URL, true), live.protectedCatalog)) throw new CatalogError('pending_changes', 409);
    }
    await this.ctx.storage.transaction(async () => {
      // Recheck inside the transaction: simultaneous retries must share one receipt.
      const existing = this.rows('SELECT input FROM library_actions WHERE id=?', input.requestId)[0];
      if (existing) {
        if (existing.input !== json(input)) throw new CatalogError('request_conflict', 409);
        return;
      }
      this.assertRevision(input, this.catalog());
      this.ctx.storage.sql.exec("DELETE FROM library_actions WHERE state IN ('succeeded','cancelled') AND created_at < ?", Date.now() - 86400_000);
      const active = this.rows("SELECT * FROM library_actions WHERE state IN ('queued','running','paused')");
      if (active.length >= 100 || this.rows('SELECT COUNT(*) AS count FROM library_actions')[0].count >= 1000) throw new CatalogError('queue_full', 429);
      if (active.some(action => publication || input.action === 'delete' || ['publish', 'republish', 'delete'].includes(action.kind)
        || JSON.parse(action.input).photoIds.some(value => input.photoIds.includes(value)))) throw new CatalogError('library_busy', 409);
      const snapshot = publication
        ? json({ public: project(catalog, this.env.MEDIA_URL), protected: project(catalog, this.env.MEDIA_URL, true) }) : null;
      this.ctx.storage.sql.exec("INSERT INTO library_actions(id,kind,state,input,snapshot,created_at) VALUES (?,?,'queued',?,?,?)",
        input.requestId, input.action, json(input), snapshot, Date.now());
      await this.ctx.storage.setAlarm(Date.now() + 10);
    });
    return { id: input.requestId, state: 'queued' };
  }
  async control(input) {
    const action = this.rows('SELECT * FROM library_actions WHERE id=?', input.requestId)[0];
    if (!action) throw new CatalogError('not_found', 404);
    if (input.action === 'cancel' && action.state === 'queued') {
      this.ctx.storage.sql.exec("UPDATE library_actions SET state='cancelled' WHERE id=?", action.id);
    } else if (input.action === 'retry' && action.state === 'paused') {
      this.ctx.storage.sql.exec("UPDATE library_actions SET state='running', error=NULL WHERE id=?", action.id);
    } else throw new CatalogError('not_retryable', 409);
    await this.ctx.storage.setAlarm(Date.now() + 10);
    return { ok: true };
  }
  async tick() {
    const action = this.first();
    if (!action) return false;
    if (action.state === 'paused') return false;
    // Claim synchronously before yielding, so cancellation cannot race effects.
    this.ctx.storage.sql.exec("UPDATE library_actions SET state='running' WHERE id=?", action.id);
    await this.ctx.storage.setAlarm(Date.now() + Number(this.env.ALARM_INTERVAL_MS));
    try {
      let plan = action.plan && JSON.parse(action.plan);
      if (!plan) {
        const catalog = this.catalog(), input = JSON.parse(action.input), live = await this.live();
        plan = { step: 0, tasks: [], completed: 0 };
        const addWrite = (bucket, key, value, etag = '') => plan.tasks.push({ type: 'write', bucket, key, body: json(value), etag });
        if (['publish', 'republish'].includes(action.kind)) {
          const snapshot = JSON.parse(action.snapshot), next = snapshot.public, protectedCatalog = snapshot.protected;
          next.publishedAt = protectedCatalog.publishedAt = new Date().toISOString();
          next.protectedRelease = uuid();
          for (const [bucket, release] of [['public', next], ['protected', protectedCatalog]]) {
            for (const photo of release.photos) {
              const row = this.rows('SELECT result FROM photos WHERE id=?', photo.id)[0];
              if (!row) throw new CatalogError('missing_derivative', 409);
              for (const file of JSON.parse(row.result).files) plan.tasks.push({ type: 'copy', bucket,
                key: `photos/${photo.id}/${file.name}`, source: file.key, sha256: file.sha256, bytes: file.bytes, mime: file.type });
            }
          }
          addWrite('protected', `releases/${next.protectedRelease}.json`, protectedCatalog);
          addWrite('public', `releases/${uuid()}.json`, next);
          addWrite('public', 'index.json', next, live.etag);
          plan.tasks.push({ type: 'feed', catalog: next });
        } else if (action.kind === 'restore') {
          changeCatalog(catalog, 'restore', input); catalog.revision++;
        } else {
          // Archive/delete redacts live and historical releases, never publishes other drafts.
          for (const photo of catalog.photos) if (input.photoIds.includes(photo.id)) {
            photo.archived = true; photo.published = false;
            if (action.kind === 'delete') photo.deleting = true;
          }
          catalog.revision++;
          for (const bucket of ['public', 'protected']) {
            let cursor;
            do {
              const page = await this.bucket(bucket).list({ prefix: 'releases/', limit: 1000, ...(cursor ? { cursor } : {}) });
              for (const object of page.objects) plan.tasks.push({ type: 'redact', bucket, key: object.key, ids: input.photoIds });
              cursor = page.truncated ? page.cursor : undefined;
            } while (cursor);
          }
          // Index last, then RSS, so completion means every discoverable representation is redacted.
          plan.tasks.push({ type: 'redact', bucket: 'public', key: 'index.json', ids: input.photoIds });
          plan.tasks.push({ type: 'feed' });
          if (action.kind === 'delete') {
            for (const photoId of input.photoIds) {
              const row = this.rows('SELECT result FROM photos WHERE id=?', photoId)[0];
              if (!row) continue;
              const result = JSON.parse(row.result);
              for (const file of result.files) {
                for (const bucket of ['public', 'protected']) plan.tasks.push({ type: 'delete', bucket, key: `photos/${photoId}/${file.name}` });
                plan.tasks.push({ type: 'delete', bucket: 'private', key: file.key });
              }
              plan.tasks.push({ type: 'delete', bucket: 'private', key: result.originalKey || `originals/${this.ctx.id}/${photoId}` });
              for (const attempt of this.rows('SELECT id FROM attempts WHERE job_id=?', result.jobId)) {
                for (const name of [...result.files.map(file => file.name), 'complete.json'])
                  plan.tasks.push({ type: 'delete', bucket: 'private', key: `attempts/${attempt.id}/${name}` });
              }
            }
          }
        }
        this.ctx.storage.transactionSync(() => {
          if (!['publish', 'republish'].includes(action.kind)) this.save(catalog);
          this.ctx.storage.sql.exec("UPDATE library_actions SET plan=?, state='running' WHERE id=?", json(plan), action.id);
        });
        return true; // Save the frozen intent before the first external side effect.
      }
      const task = plan.tasks[plan.step];
      if (task) {
        await this.execute(task);
        plan.step++;
        this.ctx.storage.sql.exec('UPDATE library_actions SET plan=? WHERE id=?', json(plan), action.id);
      } else {
        this.ctx.storage.transactionSync(() => {
          if (action.kind === 'delete') {
            const input = JSON.parse(action.input), catalog = redact(this.catalog(), input.photoIds);
            for (const photoId of input.photoIds) this.ctx.storage.sql.exec('DELETE FROM photos WHERE id=?', photoId);
            catalog.revision++; this.save(catalog);
          }
          this.ctx.storage.sql.exec("UPDATE library_actions SET state='succeeded', plan=NULL, snapshot=NULL, error=NULL WHERE id=?", action.id);
        });
      }
    } catch (error) {
      this.ctx.storage.sql.exec("UPDATE library_actions SET state='paused', error=? WHERE id=?",
        error instanceof CatalogError ? error.message : 'storage_unavailable', action.id);
    }
    return true;
  }
  bucket(name) { return { public: this.env.PUBLIC_DELIVERY, protected: this.env.PROTECTED_DELIVERY, private: this.env.PRIVATE_MEDIA }[name]; }
  async write(bucket, key, body, etag, mime = 'application/json') {
    const previous = await bucket.get(key);
    if (previous) {
      if (await previous.text() === body) return; // Lost acknowledgement of this exact intent.
      if (previous.etag !== etag) throw new CatalogError('publication_conflict', 409);
    } else if (etag) throw new CatalogError('publication_conflict', 409);
    const result = await bucket.put(key, body, { onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: mime, cacheControl: 'no-store' } });
    if (!result) throw new CatalogError('publication_conflict', 409);
  }
  async execute(task) {
    const bucket = this.bucket(task.bucket);
    if (task.type === 'write') return this.write(bucket, task.key, task.body, task.etag);
    if (task.type === 'delete') return bucket.delete(task.key);
    if (task.type === 'copy') {
      const existing = await bucket.get(task.key);
      if (existing) {
        const digest = new crypto.DigestStream('SHA-256'); await existing.body.pipeTo(digest);
        if (Buffer.from(await digest.digest).toString('hex') !== task.sha256) throw new CatalogError('publication_conflict', 409);
        return;
      }
      const source = await this.env.PRIVATE_MEDIA.get(task.source);
      if (!source || source.size !== task.bytes) throw new CatalogError('missing_derivative', 409);
      const result = await bucket.put(task.key, source.body, { onlyIf: { etagDoesNotMatch: '*' }, sha256: task.sha256,
        httpMetadata: { contentType: task.mime, cacheControl: task.bucket === 'public' ? 'public, max-age=31536000, immutable' : 'private, no-store' } });
      if (!result) throw new CatalogError('publication_conflict', 409);
    } else if (task.type === 'redact') {
      const previous = await bucket.get(task.key);
      if (previous) {
        const body = json(redact(await previous.json(), task.ids));
        await this.write(bucket, task.key, body, previous.etag);
      }
    } else if (task.type === 'feed') {
      const live = task.catalog || (await this.live()).publicCatalog;
      const previous = await this.env.PUBLIC_DELIVERY.head('index.xml');
      await this.write(this.env.PUBLIC_DELIVERY, 'index.xml', rss(live, this.env.GALLERY_URL, this.env.MEDIA_URL), previous?.etag || '', 'application/rss+xml');
    }
  }
}
