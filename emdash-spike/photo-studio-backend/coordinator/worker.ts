import { DurableObject } from 'cloudflare:workers';
import { Library } from './library.mjs';
import { CatalogError } from './catalog.mjs';
import { delivery } from './delivery.mjs';
import { backupGaps, snapshotStudio } from './backup.mjs';

type Kind = 'image' | 'video';
type File = { name: string; bytes: number; sha256: string; type: string };
type Manifest = {
  version: 1; attemptId: string; kind: Kind; sourceSha256: string;
  width: number; height: number; blurhash: string; exif: Record<string, string>; capturedDate: string;
  duration?: number; codecs: { sharp: string; vips: string; ffmpeg: string }; files: File[];
};
type Submission = {
  requestId: string; photoId: string; kind: Kind;
  sourceSha256: string; sourceBytes: number; sourceEtag: string;
};
type Job = {
  seq: number; id: string; photo_id: string; fingerprint: string; kind: Kind;
  source_sha256: string; source_bytes: number; source_etag: string; state: string;
  attempt_id: string | null; generation: number; retry_until: number;
  prepared: string | null; promoted: number; failures: number; error: string | null;
  created_at: number; updated_at: number;
};
type Attempt = { id: string; job_id: string; deadline: number; descriptor: string | null; state: string };
type Upload = { id: string; photo_id: string; fingerprint: string; kind: Kind; filename: string;
  source_bytes: number; source_sha256: string; multipart_id: string | null; expires_at: number };

const day = 86_400_000;
const partSize = 8 * 1024 * 1024;
const outputNames = (kind: Kind) => ['640.jpg', '1280.jpg', '2560.jpg', ...(kind === 'video' ? ['video.mp4'] : [])];
const shaPattern = /^[a-f0-9]{64}$/;
class Problem extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
const json = (value: unknown, status = 200) => Response.json(value, { status,
  headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const hex = (value: ArrayBuffer) => [...new Uint8Array(value)].map(b => b.toString(16).padStart(2, '0')).join('');
async function boundedJson(body: ReadableStream<Uint8Array> | null, limit = 16_384): Promise<unknown> {
  let size = 0;
  return new Response(body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > limit) throw new Problem(413, 'body_too_large');
      controller.enqueue(chunk);
    },
  }))).json();
}

// Private control API: only an owner-authenticated backend may call it.
export default {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    console.log('[backup]', JSON.stringify(await backupGaps(env)));
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/delivery/')) return delivery(request, env);
    const match = /^\/libraries\/([a-zA-Z0-9_-]{1,64})(\/.*)$/.exec(url.pathname);
    if (!match) return json({ error: 'not_found' }, 404);
    url.pathname = match[2];
    return env.LIBRARIES.getByName(match[1]).fetch(new Request(url, request));
  },
};

export class PhotoLibrary extends DurableObject<Env> {
  #library: Library;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, photo_id TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL, kind TEXT NOT NULL, source_sha256 TEXT NOT NULL,
        source_bytes INTEGER NOT NULL, source_etag TEXT NOT NULL, state TEXT NOT NULL,
        attempt_id TEXT, generation INTEGER NOT NULL DEFAULT 0, retry_until INTEGER NOT NULL DEFAULT 3,
        prepared TEXT, promoted INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, deadline INTEGER NOT NULL, descriptor TEXT, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS photos (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY, photo_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
        kind TEXT NOT NULL, filename TEXT NOT NULL, source_bytes INTEGER NOT NULL,
        source_sha256 TEXT NOT NULL, multipart_id TEXT, expires_at INTEGER NOT NULL
      );
    `);
    this.#library = new Library(ctx, env);
  }

  // Binding-only RPC, deliberately absent from the HTTP control API.
  backupSnapshot() {
    return snapshotStudio(this.ctx.storage.sql);
  }

  #job(id: string): Job | undefined {
    return this.ctx.storage.sql.exec<Job>('SELECT * FROM jobs WHERE id = ?', id).toArray()[0];
  }

  #first(): Job | undefined {
    // A paused write intentionally blocks later work; terminal conversion rejections do not.
    return this.ctx.storage.sql.exec<Job>(
      "SELECT * FROM jobs WHERE state IN ('queued', 'running', 'committing', 'paused') ORDER BY seq LIMIT 1").toArray()[0];
  }

  #view(job: Job) {
    return { id: job.id, photoId: job.photo_id, kind: job.kind, state: job.state, attemptId: job.attempt_id,
      attemptNumber: job.generation, promoted: job.promoted, error: job.error, createdAt: job.created_at, updatedAt: job.updated_at };
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/library' && request.method === 'GET') return json(await this.#library.read(Number(url.searchParams.get('offset') || 0)));
      if (request.method === 'POST' && ['/library/change', '/library/actions', '/library/control'].includes(url.pathname)) {
        const input = await boundedJson(request.body, 65_536);
        if (url.pathname === '/library/change') return json(this.#library.change(input));
        if (url.pathname === '/library/control') return json(await this.#library.control(input));
        return json(await this.#library.submit(input), 202);
      }
      if (request.method === 'POST' && url.pathname === '/uploads') return await this.#createUpload(await boundedJson(request.body));
      const uploadRoute = /^\/uploads\/(\d{13}-[a-f0-9]{32})(?:\/(parts\/([1-9]\d?)|finalize))?$/.exec(url.pathname);
      if (uploadRoute) {
        const upload = this.#upload(uploadRoute[1]);
        if (request.method === 'POST' && uploadRoute[2] === 'finalize') {
          // A retained job is authoritative even after transfer-plan retention ends.
          const job = this.#job(uploadRoute[1]);
          if (job) return json(this.#view(job), 202);
          if (!upload) throw new Problem(404, 'upload_not_found');
          return await this.#finalize(upload, await boundedJson(request.body));
        }
        if (!upload) throw new Problem(404, 'upload_not_found');
        if (request.method === 'GET' && !uploadRoute[2]) return this.#uploadView(upload);
        if (request.method === 'POST' && uploadRoute[3]) return await this.#part(upload, Number(uploadRoute[3]));
      }
      if (request.method === 'POST' && url.pathname === '/jobs') return await this.#accept(await boundedJson(request.body));
      if (request.method === 'GET' && url.pathname === '/jobs') {
        const after = Number(url.searchParams.get('after') || 0);
        if (!Number.isSafeInteger(after) || after < 0) throw new Problem(400, 'invalid_cursor');
        const rows = this.ctx.storage.sql.exec<Job>('SELECT * FROM jobs WHERE seq > ? ORDER BY seq LIMIT 25', after).toArray();
        return json({ jobs: rows.map(row => this.#view(row)), nextCursor: rows.at(-1)?.seq ?? after });
      }
      const photo = /^\/photos\/([a-f0-9]{32})$/.exec(url.pathname);
      if (request.method === 'GET' && photo) {
        const row = this.ctx.storage.sql.exec<{ result: string }>('SELECT result FROM photos WHERE id = ?', photo[1]).toArray()[0];
        if (!row) throw new Problem(404, 'not_found');
        return json(JSON.parse(row.result));
      }
      const preview = /^\/photos\/([a-f0-9]{32})\/preview$/.exec(url.pathname);
      if (request.method === 'POST' && preview) {
        if (this.#library.deleting(preview[1])) throw new Problem(404, 'not_found');
        const input = await boundedJson(request.body) as { variant?: string } | null;
        if (!input || typeof input.variant !== 'string' || !['640.jpg', '1280.jpg', '2560.jpg', 'video.mp4'].includes(input.variant)
          || Object.keys(input).join() !== 'variant') throw new Problem(400, 'invalid_preview');
        // Only committed private drafts can mint capabilities. Never trust a caller's key.
        const row = this.ctx.storage.sql.exec<{ result: string }>('SELECT result FROM photos WHERE id = ?', preview[1]).toArray()[0];
        const file = row && (JSON.parse(row.result).files as (File & { key: string })[]).find(file => file.name === input.variant);
        if (!file) throw new Problem(404, 'not_found');
        const key = file.key, expiresAt = Date.now() + 60_000;
        const response = await this.env.SIGNER.fetch('http://signer/previews', { method: 'POST', signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ key, expiresAt }) });
        if (!response.ok) throw new Error('Signer unavailable');
        const signed = await boundedJson(response.body) as { url: string; expiresAt: number };
        if (!Number.isFinite(signed.expiresAt) || signed.expiresAt > expiresAt || signed.expiresAt <= Date.now()
          || !this.#allowedUrl(signed.url, key)) throw new Problem(409, 'invalid_capabilities');
        return json({ ...signed, type: file.type });
      }
      const match = /^\/jobs\/(\d{13}-[a-f0-9]{32})(\/retry)?$/.exec(url.pathname);
      const job = match && this.#job(match[1]);
      if (!job) throw new Problem(404, 'not_found');
      if (request.method === 'GET' && !match[2]) return json(this.#view(job));
      if (request.method === 'POST' && match[2]) {
        if (!['paused', 'rejected'].includes(job.state)) throw new Problem(409, 'not_retryable');
        await this.ctx.storage.transaction(async () => {
          this.ctx.storage.sql.exec(`UPDATE jobs SET state = ?, attempt_id = ?, failures = 0, error = NULL,
            retry_until = generation + 3, updated_at = ? WHERE id = ?`,
          job.prepared ? 'committing' : job.attempt_id && job.state !== 'rejected' ? 'running' : 'queued',
          job.state === 'rejected' ? null : job.attempt_id, Date.now(), job.id);
          await this.#wake();
        });
        return json(this.#view(this.#job(job.id)!), 202);
      }
      throw new Problem(404, 'not_found');
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: 'invalid_json' }, 400);
      if (error instanceof CatalogError) return json({ error: error.message }, error.status);
      return json({ error: error instanceof Problem ? error.code : 'storage_unavailable' }, error instanceof Problem ? error.status : 503);
    }
  }

  get #interval() { return Number(this.env.ALARM_INTERVAL_MS); }

  #key(prefix: string, photoId: string) { return `${prefix}/${this.ctx.id.toString()}/${photoId}`; }

  #upload(id: string): Upload | undefined {
    return this.ctx.storage.sql.exec<Upload>('SELECT * FROM uploads WHERE id = ?', id).toArray()[0];
  }

  #uploadView(upload: Upload) {
    return json({ requestId: upload.id, photoId: upload.photo_id, filename: upload.filename, kind: upload.kind,
      sourceBytes: upload.source_bytes, sourceSha256: upload.source_sha256, expiresAt: upload.expires_at,
      partSize, partCount: Math.ceil(upload.source_bytes / partSize), initialized: !!upload.multipart_id,
      job: this.#job(upload.id) ? this.#view(this.#job(upload.id)!) : null });
  }

  async #createUpload(input: unknown) {
    const s = input as { requestId: string; filename: string; sourceBytes: number; sourceSha256: string } | null;
    if (!s || typeof s.requestId !== 'string' || !/^\d{13}-[a-f0-9]{32}$/.test(s.requestId)
      || typeof s.filename !== 'string' || s.filename.length > 255 || /[\/\\\0-\x1f]/.test(s.filename)
      || !/\.(jpe?g|png|mp4|mov)$/i.test(s.filename) || typeof s.sourceSha256 !== 'string' || !shaPattern.test(s.sourceSha256)
      || !Number.isSafeInteger(s.sourceBytes) || s.sourceBytes <= 0) throw new Problem(400, 'invalid_upload');
    const kind: Kind = /\.(mp4|mov)$/i.test(s.filename) ? 'video' : 'image';
    if (s.sourceBytes > (kind === 'image' ? 30 : 512) * 1024 * 1024) throw new Problem(413, 'upload_too_large');
    const fingerprint = JSON.stringify([s.filename, s.sourceBytes, s.sourceSha256]);
    let upload = this.#upload(s.requestId);
    if (upload && upload.fingerprint !== fingerprint) throw new Problem(409, 'request_conflict');
    if (!upload) {
      if (this.#job(s.requestId)) throw new Problem(409, 'request_conflict');
      const now = Date.now(), timestamp = Number(s.requestId.slice(0, 13));
      if (timestamp < now - 300_000 || timestamp > now + 300_000) throw new Problem(409, 'request_expired');
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('DELETE FROM uploads WHERE expires_at < ?', now - day);
        if (this.ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM uploads').one().n >= 1000) throw new Problem(429, 'upload_limit');
        this.ctx.storage.sql.exec('INSERT INTO uploads VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)', s.requestId,
          crypto.randomUUID().replaceAll('-', ''), fingerprint, kind, s.filename, s.sourceBytes, s.sourceSha256, now + 3_600_000);
      });
      upload = this.#upload(s.requestId)!;
    }
    if (!upload.multipart_id) {
      if (upload.expires_at <= Date.now()) throw new Problem(410, 'upload_expired');
      // A crash between R2 creation and this CAS leaves an unreferenced MPU, not an original.
      // Concurrent/retried initialization selects one winner and aborts any known loser.
      const created = await this.env.PRIVATE_MEDIA.createMultipartUpload(this.#key('originals', upload.photo_id),
        { httpMetadata: { contentType: 'application/octet-stream', cacheControl: 'private, no-store' } });
      this.ctx.storage.sql.exec('UPDATE uploads SET multipart_id = ? WHERE id = ? AND multipart_id IS NULL', created.uploadId, upload.id);
      upload = this.#upload(upload.id)!;
      if (upload.multipart_id !== created.uploadId) await created.abort();
    }
    return this.#uploadView(upload);
  }

  #allowedUrl(value: string, key: string) {
    const endpoint = new URL(this.env.STORAGE_ENDPOINT), url = new URL(value);
    return url.origin === endpoint.origin && !url.username && !url.password && !url.hash
      && url.pathname === `${endpoint.pathname.replace(/\/$/, '')}/${this.env.STORAGE_BUCKET}/${key}`;
  }

  async #part(upload: Upload, number: number) {
    if (!upload.multipart_id) throw new Problem(409, 'upload_not_initialized');
    if (upload.expires_at <= Date.now()) throw new Problem(410, 'upload_expired');
    if (number > Math.ceil(upload.source_bytes / partSize)) throw new Problem(400, 'invalid_part');
    const sourceKey = this.#key('originals', upload.photo_id);
    if (this.#job(upload.id) || await this.env.PRIVATE_MEDIA.head(sourceKey)) throw new Problem(409, 'upload_completed');
    const expiresAt = Math.min(upload.expires_at, Date.now() + 600_000);
    const bytes = Math.min(partSize, upload.source_bytes - (number - 1) * partSize);
    const response = await this.env.SIGNER.fetch('http://signer/upload-parts', { method: 'POST', signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ sourceKey, uploadId: upload.multipart_id, partNumber: number, partBytes: bytes, expiresAt }) });
    if (!response.ok) throw new Error('Signer unavailable');
    const signed = await boundedJson(response.body) as { url: string; expiresAt: number };
    if (!Number.isFinite(signed.expiresAt) || !this.#allowedUrl(signed.url, sourceKey)
      || signed.expiresAt > expiresAt || signed.expiresAt <= Date.now()) throw new Problem(409, 'invalid_capabilities');
    const url = new URL(signed.url);
    if (url.searchParams.get('uploadId') !== upload.multipart_id || url.searchParams.get('partNumber') !== String(number)) throw new Problem(409, 'invalid_capabilities');
    return json({ ...signed, partNumber: number, bytes });
  }

  async #finalize(upload: Upload, input: unknown) {
    const key = this.#key('originals', upload.photo_id);
    let original = await this.env.PRIVATE_MEDIA.head(key);
    if (!original) {
      if (upload.expires_at <= Date.now()) throw new Problem(410, 'upload_expired');
      if (!upload.multipart_id) throw new Problem(409, 'upload_not_initialized');
      const parts = (input as { parts?: R2UploadedPart[] } | null)?.parts;
      if (!Array.isArray(parts) || parts.length !== Math.ceil(upload.source_bytes / partSize)
        || parts.some((part, i) => !part || part.partNumber !== i + 1 || typeof part.etag !== 'string'
          || !part.etag.length || part.etag.length > 200 || /[\r\n\0]/.test(part.etag))) throw new Problem(400, 'invalid_parts');
      try { await this.env.PRIVATE_MEDIA.resumeMultipartUpload(key, upload.multipart_id).complete(parts); }
      catch {
        // A completed original recovers both concurrent completion and a lost R2 acknowledgement.
        original = await this.env.PRIVATE_MEDIA.head(key);
        if (!original) throw new Problem(409, 'upload_incomplete');
      }
      original ??= await this.env.PRIVATE_MEDIA.head(key);
    }
    if (!original || original.size !== upload.source_bytes) throw new Problem(409, 'original_size_mismatch');
    // Multipart ETags aren't SHA-256. Processing verifies the accepted digest before committing a draft.
    // Queue saturation leaves this immutable original retryable, even after the transfer expires.
    return this.#accept({ requestId: upload.id, photoId: upload.photo_id, kind: upload.kind,
      sourceSha256: upload.source_sha256, sourceBytes: upload.source_bytes, sourceEtag: original.etag });
  }

  async #wake() {
    const next = Date.now() + this.#interval, alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > next) await this.ctx.storage.setAlarm(next);
  }

  async #accept(input: unknown): Promise<Response> {
    const s = input as Submission | null;
    if (!s || typeof s.requestId !== 'string' || !/^\d{13}-[a-f0-9]{32}$/.test(s.requestId)
      || typeof s.photoId !== 'string' || !/^[a-f0-9]{32}$/.test(s.photoId) || !['image', 'video'].includes(s.kind)
      || typeof s.sourceSha256 !== 'string' || !shaPattern.test(s.sourceSha256)
      || !Number.isSafeInteger(s.sourceBytes) || s.sourceBytes <= 0 || s.sourceBytes > (s.kind === 'image' ? 30 : 512) * 1024 * 1024
      || typeof s.sourceEtag !== 'string' || !s.sourceEtag.length || s.sourceEtag.length > 200 || /[\r\n\0]/.test(s.sourceEtag)) {
      throw new Problem(400, 'invalid_submission');
    }
    const fingerprint = JSON.stringify([s.photoId, s.kind, s.sourceSha256, s.sourceBytes, s.sourceEtag]);
    const duplicate = this.#job(s.requestId);
    if (duplicate) {
      if (duplicate.fingerprint !== fingerprint) throw new Problem(409, 'request_conflict');
      return json(this.#view(duplicate), 202);
    }
    const timestamp = Number(s.requestId.slice(0, 13)), now = Date.now();
    if (timestamp < now - day || timestamp > now + 300_000) throw new Problem(409, 'request_expired');
    const original = await this.env.PRIVATE_MEDIA.head(this.#key('originals', s.photoId));
    if (!original || original.size !== s.sourceBytes || original.etag !== s.sourceEtag) throw new Problem(409, 'original_changed');
    await this.ctx.storage.transaction(async () => {
      // Recheck after the R2 await: simultaneous finalizations must not create two receipts.
      const prior = this.#job(s.requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Problem(409, 'request_conflict');
        return;
      }
      this.ctx.storage.sql.exec(`DELETE FROM attempts WHERE job_id IN (
        SELECT id FROM jobs WHERE state IN ('succeeded', 'rejected') AND updated_at < ?)`, now - day);
      this.ctx.storage.sql.exec("DELETE FROM jobs WHERE state IN ('succeeded', 'rejected') AND updated_at < ?", now - day);
      if (this.ctx.storage.sql.exec('SELECT id FROM jobs WHERE photo_id = ?', s.photoId).toArray().length
        || this.ctx.storage.sql.exec('SELECT id FROM photos WHERE id = ?', s.photoId).toArray().length) throw new Problem(409, 'photo_reserved');
      const count = this.ctx.storage.sql.exec<{ pending: number; total: number }>(`SELECT count(*) AS total,
        coalesce(sum(state IN ('queued', 'running', 'committing', 'paused')), 0) AS pending FROM jobs`).one();
      if (count.pending >= 100 || count.total >= 1000) throw new Problem(429, 'queue_full');
      this.ctx.storage.sql.exec(`INSERT INTO jobs
        (id, photo_id, fingerprint, kind, source_sha256, source_bytes, source_etag, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      s.requestId, s.photoId, fingerprint, s.kind, s.sourceSha256, s.sourceBytes, s.sourceEtag, now, now);
      await this.#wake();
    });
    // The receipt and its wake-up share a transaction; output gates flush it before 202.
    return json(this.#view(this.#job(s.requestId)!), 202);
  }

  async alarm(): Promise<void> {
    if (await this.#library.tick()) return;
    const job = this.#first();
    if (!job || job.state === 'paused') return;
    // Persist a watchdog before any external I/O. Handled outages must not consume the alarm forever.
    await this.ctx.storage.setAlarm(Date.now() + this.#interval);
    try {
      if (job.state === 'queued') this.#begin(job);
      else if (job.state === 'running') await this.#run(job);
      else await this.#promote(job);
      this.ctx.storage.sql.exec('UPDATE jobs SET failures = 0 WHERE id = ?', job.id);
    } catch (error) {
      // Never save exception text, signed URLs, processor diagnostics or source metadata.
      const current = this.#job(job.id)!;
      const pause = error instanceof Problem || current.failures >= 5;
      this.ctx.storage.sql.exec(`UPDATE jobs SET state = ?, failures = failures + 1, error = ?, updated_at = ? WHERE id = ?`,
        pause ? 'paused' : current.state, error instanceof Problem ? error.code : 'temporary_failure', Date.now(), job.id);
    }
    const next = this.#first();
    if (next && next.state !== 'paused') await this.ctx.storage.setAlarm(Date.now() + this.#interval);
    else await this.ctx.storage.deleteAlarm();
  }

  #begin(job: Job) {
    const id = crypto.randomUUID(), deadline = Date.now() + Number(this.env.ATTEMPT_TIMEOUT_MS);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO attempts VALUES (?, ?, ?, NULL, 'active')", id, job.id, deadline);
      this.ctx.storage.sql.exec(`UPDATE jobs SET state = 'running', attempt_id = ?, generation = generation + 1,
        updated_at = ? WHERE id = ? AND state = 'queued'`, id, Date.now(), job.id);
    });
  }

  async #run(job: Job) {
    const attempt = this.ctx.storage.sql.exec<Attempt>('SELECT * FROM attempts WHERE id = ?', job.attempt_id!).one();
    if (await this.#reconcile(job)) return;
    if (Date.now() >= attempt.deadline) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("UPDATE attempts SET state = 'abandoned', descriptor = NULL WHERE id = ?", attempt.id);
        this.ctx.storage.sql.exec(`UPDATE jobs SET state = ?, attempt_id = NULL, error = ?, updated_at = ? WHERE id = ? AND attempt_id = ?`,
          job.generation >= job.retry_until ? 'paused' : 'queued',
          job.generation >= job.retry_until ? 'attempts_exhausted' : null, Date.now(), job.id, attempt.id);
      });
      return;
    }
    if (!attempt.descriptor) {
      const original = await this.env.PRIVATE_MEDIA.head(this.#key('originals', job.photo_id));
      if (!original || original.size !== job.source_bytes || original.etag !== job.source_etag) throw new Problem(409, 'original_changed');
      const outputs = Object.fromEntries([...outputNames(job.kind), 'complete.json'].map(name => [name, `attempts/${attempt.id}/${name}`]));
      const response = await this.env.SIGNER.fetch('http://signer/attempts', { method: 'POST',
        signal: AbortSignal.timeout(10_000), body: JSON.stringify({ attemptId: attempt.id,
          sourceKey: this.#key('originals', job.photo_id), sourceEtag: job.source_etag, outputs, expiresAt: attempt.deadline + 120_000 }) });
      if (!response.ok) throw new Error('Signer unavailable');
      const signed = await boundedJson(response.body) as { sourceUrl: string; outputs: Record<string, string>; expiresAt: number };
      if (!signed || !Number.isFinite(signed.expiresAt) || signed.expiresAt < attempt.deadline + 60_000
        || !this.#allowedUrl(signed.sourceUrl, this.#key('originals', job.photo_id))
        || !signed.outputs || Object.keys(signed.outputs).sort().join() !== Object.keys(outputs).sort().join()
        || !Object.entries(outputs).every(([name, key]) => this.#allowedUrl(signed.outputs[name], key))) throw new Problem(409, 'invalid_capabilities');
      const descriptor = JSON.stringify({ attemptId: attempt.id, kind: job.kind, sourceSha256: job.source_sha256,
        sourceUrl: signed.sourceUrl, outputs: signed.outputs });
      this.ctx.storage.sql.exec('UPDATE attempts SET descriptor = ? WHERE id = ? AND descriptor IS NULL', descriptor, attempt.id);
      return; // The descriptor is durable before a later alarm can dispatch it.
    }
    const status = await this.env.PROCESSOR.fetch(`http://processor/jobs/${attempt.id}`, { signal: AbortSignal.timeout(10_000) });
    if (status.status === 404) {
      await status.body?.cancel();
      const started = await this.env.PROCESSOR.fetch('http://processor/jobs', { method: 'POST', body: attempt.descriptor,
        signal: AbortSignal.timeout(10_000) });
      await started.body?.cancel();
      if (started.status === 503) return; // Another private caller may be using the serial processor.
      if (started.status === 400 || started.status === 409) throw new Problem(409, 'processor_conflict');
      if (started.status !== 202) throw new Error('Processor unavailable');
      return;
    }
    if (!status.ok) { await status.body?.cancel(); throw new Error('Processor unavailable'); }
    const result = await boundedJson(status.body) as { attemptId: string; state: string };
    if (result.attemptId !== attempt.id) throw new Problem(409, 'processor_conflict');
    if (result.state === 'running') return;
    // Completion may race the first read or have succeeded with a lost PUT response.
    if (await this.#reconcile(job)) return;
    if (result.state === 'rejected') {
      this.ctx.storage.sql.exec("UPDATE jobs SET state = 'rejected', error = 'invalid_media', updated_at = ? WHERE id = ? AND attempt_id = ?",
        Date.now(), job.id, attempt.id);
      this.ctx.storage.sql.exec("UPDATE attempts SET state = 'rejected', descriptor = NULL WHERE id = ?", attempt.id);
      return;
    }
    if (result.state !== 'failed') throw new Problem(409, 'missing_completion');
    // A transient storage failure may have left partial outputs. Wait until the fenced lease expires.
  }

  #manifest(input: unknown, job: Job): Manifest {
    const m = input as Manifest;
    const names = outputNames(job.kind);
    if (!m || m.version !== 1 || m.attemptId !== job.attempt_id || m.kind !== job.kind || m.sourceSha256 !== job.source_sha256
      || !Number.isInteger(m.width) || !Number.isInteger(m.height) || m.width < 1 || m.height < 1
      || m.width > 16000 || m.height > 16000 || m.width * m.height > 40_000_000
      || typeof m.blurhash !== 'string' || !/^[!-~]{28}$/.test(m.blurhash)
      || typeof m.capturedDate !== 'string' || !/^(?:\d{4}-\d{2}-\d{2})?$/.test(m.capturedDate)
      || !m.exif || typeof m.exif !== 'object' || Array.isArray(m.exif) || Object.entries(m.exif).some(([key, value]) =>
        !['Make', 'Camera', 'Lens', 'ISO', 'Aperture', 'Focal length', 'Shutter'].includes(key) || typeof value !== 'string' || value.length > 300)
      || !m.codecs || !['sharp', 'vips', 'ffmpeg'].every(key => typeof m.codecs[key as keyof Manifest['codecs']] === 'string'
        && m.codecs[key as keyof Manifest['codecs']].length <= 256)
      || (job.kind === 'video' && (!Number.isFinite(m.duration) || !(m.duration! > 0 && m.duration! <= 600)
        || Math.min(m.width, m.height) > 1080 || Math.max(m.width, m.height) > 1920))
      || !Array.isArray(m.files) || m.files.length !== names.length
      || m.files.map(f => f?.name).sort().join() !== [...names].sort().join()
      || m.files.some(f => !Number.isSafeInteger(f.bytes) || f.bytes <= 0 || f.bytes > (f.name === 'video.mp4' ? 512 : 30) * 1024 * 1024
        || typeof f.sha256 !== 'string' || !shaPattern.test(f.sha256) || f.type !== (f.name === 'video.mp4' ? 'video/mp4' : 'image/jpeg'))) {
      throw new Problem(409, 'invalid_completion');
    }
    // Do not retain arbitrary processor-supplied fields in a photo or receipt.
    return { version: 1, attemptId: m.attemptId, kind: m.kind, sourceSha256: m.sourceSha256,
      width: m.width, height: m.height, blurhash: m.blurhash, exif: m.exif, capturedDate: m.capturedDate,
      ...(job.kind === 'video' ? { duration: m.duration } : {}),
      codecs: { sharp: m.codecs.sharp, vips: m.codecs.vips, ffmpeg: m.codecs.ffmpeg },
      files: names.map(name => { const f = m.files.find(f => f.name === name)!; return { name, bytes: f.bytes, sha256: f.sha256, type: f.type }; }) };
  }

  async #matches(key: string, file: File, conflict: string): Promise<boolean> {
    const object = await this.env.PRIVATE_MEDIA.get(key);
    if (!object) return false;
    if (object.size !== file.bytes) { await object.body.cancel(); throw new Problem(409, conflict); }
    const digest = new crypto.DigestStream('SHA-256');
    await object.body.pipeTo(digest);
    if (hex(await digest.digest) !== file.sha256) throw new Problem(409, conflict);
    return true;
  }

  async #reconcile(job: Job): Promise<boolean> {
    const object = await this.env.PRIVATE_MEDIA.get(`attempts/${job.attempt_id}/complete.json`);
    if (!object) return false;
    if (object.size > 16_384) { await object.body.cancel(); throw new Problem(409, 'invalid_completion'); }
    let manifest: Manifest;
    try { manifest = this.#manifest(await object.json(), job); }
    catch { throw new Problem(409, 'invalid_completion'); }
    for (const file of manifest.files) {
      if (!await this.#matches(`attempts/${job.attempt_id}/${file.name}`, file, 'invalid_completion')) throw new Problem(409, 'invalid_completion');
    }
    // Fence after every network wait: a retired attempt can never prepare a newer job.
    this.ctx.storage.sql.exec(`UPDATE jobs SET prepared = ?, state = 'committing', updated_at = ?
      WHERE id = ? AND attempt_id = ? AND state = 'running'`, JSON.stringify(manifest), Date.now(), job.id, job.attempt_id!);
    return true;
  }

  async #promote(job: Job) {
    const manifest = JSON.parse(job.prepared!) as Manifest;
    const file = manifest.files[job.promoted];
    if (file) {
      const key = `${this.#key('photos', job.photo_id)}/${file.name}`;
      if (!await this.#matches(key, file, 'conflicting_derivative')) {
        const source = await this.env.PRIVATE_MEDIA.get(`attempts/${job.attempt_id}/${file.name}`);
        if (!source || source.size !== file.bytes) { await source?.body.cancel(); throw new Problem(409, 'invalid_completion'); }
        const stream = new FixedLengthStream(file.bytes);
        const [, stored] = await Promise.all([source.body.pipeTo(stream.writable), this.env.PRIVATE_MEDIA.put(key, stream.readable,
          { onlyIf: { etagDoesNotMatch: '*' }, sha256: file.sha256, httpMetadata: { contentType: file.type, cacheControl: 'private, no-store' } })]);
        if (!stored) return; // A conditional race is reconciled by content, never overwritten.
      }
      this.ctx.storage.sql.exec(`UPDATE jobs SET promoted = promoted + 1, updated_at = ?
        WHERE id = ? AND attempt_id = ? AND state = 'committing' AND promoted = ?`, Date.now(), job.id, job.attempt_id!, job.promoted);
      return;
    }
    this.ctx.storage.transactionSync(() => {
      const current = this.#job(job.id)!;
      if (current.state !== 'committing' || current.attempt_id !== job.attempt_id) return;
      const filename = this.ctx.storage.sql.exec<{ filename: string }>('SELECT filename FROM uploads WHERE id=?', job.id).toArray()[0]?.filename;
      const photo = { id: job.photo_id, jobId: job.id, filename: filename || job.photo_id, uploadedAt: new Date(job.created_at).toISOString(), ...manifest,
        files: manifest.files.map(f => ({ ...f, key: `${this.#key('photos', job.photo_id)}/${f.name}` })) };
      // The photo, idempotency receipt and terminal job outcome share one SQLite commit.
      this.ctx.storage.sql.exec('INSERT INTO photos VALUES (?, ?, ?)', job.photo_id, job.id, JSON.stringify(photo));
      this.ctx.storage.sql.exec("UPDATE jobs SET state = 'succeeded', error = NULL, updated_at = ? WHERE id = ?", Date.now(), job.id);
      this.ctx.storage.sql.exec("UPDATE attempts SET state = 'succeeded', descriptor = NULL WHERE id = ?", job.attempt_id!);
    });
  }
}
