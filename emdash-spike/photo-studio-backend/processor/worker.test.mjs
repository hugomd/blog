import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';

// Node verifies the private service's HTTP policy. Cloudflare lifecycle is a deployment check.
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return { shortCircuit: true,
    url: 'data:text/javascript,export class DurableObject {}' };
  return next(specifier, context);
} });
const { default: worker } = await import('./worker.mjs');
hook.deregister();
const config = JSON.parse(await readFile(new URL('./wrangler.beta.jsonc', import.meta.url)));
const env = { ...config.vars, PROCESSOR: { getByName: () => ({ fetch: async request =>
  Response.json(request.method === 'POST' ? await request.json() : { ok: true }, { status: request.method === 'POST' ? 202 : 200 }) }) } };
const origin = env.STORAGE_ORIGIN;
const descriptor = (kind = 'image') => ({
  attemptId: 'beta_test-1', kind, sourceSha256: 'a'.repeat(64),
  sourceUrl: `${origin}/${env.STORAGE_BUCKET}/originals/synthetic?read=capability`,
  outputs: Object.fromEntries(['640.jpg', '1280.jpg', '2560.jpg', ...(kind === 'video' ? ['video.mp4'] : []), 'complete.json']
    .map(name => [name, `${origin}/${env.STORAGE_BUCKET}/attempts/beta_test-1/${name}?write=capability`])),
});
const submit = body => worker.fetch(new Request('https://private/jobs', { method: 'POST', body: JSON.stringify(body) }), env);

test('beta private service accepts image/video descriptors but rejects other buckets and output attempts', async () => {
  for (const kind of ['image', 'video']) {
    const job = descriptor(kind);
    const accepted = await submit({ ...job, ignored: 'not forwarded' });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), job);
    for (const badUrl of [
      job.sourceUrl.replace(env.STORAGE_BUCKET, 'blog-photos-originals'),
      job.sourceUrl.replace('/originals/', '/attempts/'),
      job.sourceUrl.replace(origin, 'https://untrusted.example'),
      job.sourceUrl.replace('https://', 'https://user:pass@'),
    ]) assert.equal((await submit({ ...job, sourceUrl: badUrl })).status, 400);
    for (const badUrl of [
      job.outputs['640.jpg'].replace(env.STORAGE_BUCKET, 'blog-photos-public'),
      job.outputs['640.jpg'].replace('/beta_test-1/', '/another-attempt/'),
      job.outputs['640.jpg'].replace('/640.jpg', '/index.json'),
    ]) assert.equal((await submit({ ...job, outputs: { ...job.outputs, '640.jpg': badUrl } })).status, 400);
  }
  assert.equal((await submit({ ...descriptor(), ignored: 'x'.repeat(16 * 1024) })).status, 413);
  assert.equal((await submit({ ...descriptor(), attemptId: '../bad' })).status, 400);
  assert.equal((await submit({ ...descriptor(), outputs: {} })).status, 400);
  assert.equal((await submit(null)).status, 400);
  assert.equal((await worker.fetch(new Request('https://private/publish', { method: 'POST' }), env)).status, 404);
  assert.equal((await worker.fetch(new Request('https://private/health'), env)).status, 200);
  assert.equal((await worker.fetch(new Request('https://private/jobs/beta_test-1'), env)).status, 200);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.routes, undefined);
  assert.equal(config.r2_buckets, undefined);
});
