import { DurableObject } from 'cloudflare:workers';

// Private service binding only. No public routes, storage bindings or publishing authority.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/jobs') {
      let size = 0, job;
      try {
        const stream = request.body?.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            size += chunk.byteLength;
            if (size > 16 * 1024) throw new RangeError('Descriptor too large');
            controller.enqueue(chunk);
          },
        }));
        job = await new Response(stream).json();
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(job.attemptId) || !['image', 'video'].includes(job.kind)
          || !/^[a-f0-9]{64}$/.test(job.sourceSha256)) throw new Error('Invalid descriptor');
        const names = ['640.jpg', '1280.jpg', '2560.jpg', ...(job.kind === 'video' ? ['video.mp4'] : []), 'complete.json'];
        if (!job.outputs || Object.keys(job.outputs).sort().join() !== names.sort().join()) throw new Error('Invalid outputs');
        const source = new URL(job.sourceUrl);
        const prefix = `/${env.STORAGE_BUCKET}/originals/`;
        if (source.origin !== env.STORAGE_ORIGIN || !source.pathname.startsWith(prefix)
          || source.pathname.length === prefix.length || source.username || source.password || source.hash) throw new Error('Invalid source');
        for (const name of names) {
          const output = new URL(job.outputs[name]);
          if (output.origin !== env.STORAGE_ORIGIN || output.username || output.password || output.hash
            || output.pathname !== `/${env.STORAGE_BUCKET}/attempts/${job.attemptId}/${name}`) throw new Error('Invalid output');
        }
      } catch {
        return Response.json({ error: size > 16 * 1024 ? 'Descriptor too large' : 'Only beta original/staging capabilities are allowed' },
          { status: size > 16 * 1024 ? 413 : 400 });
      }
      request = new Request('http://processor/jobs', { method: 'POST', body: JSON.stringify({
        attemptId: job.attemptId, kind: job.kind, sourceUrl: job.sourceUrl, sourceSha256: job.sourceSha256, outputs: job.outputs,
      }) });
    } else if (!(request.method === 'GET' && (url.pathname === '/health' || /^\/jobs\/[a-zA-Z0-9_-]{1,80}$/.test(url.pathname)))) {
      return new Response('Not found', { status: 404 });
    }
    // One serial beta lane; the image digest prevents new releases reaching an old process.
    return env.PROCESSOR.getByName('beta').fetch(request);
  },
};

export class PhotoProcessorContainer extends DurableObject {
  starting;
  monitoring;

  constructor(ctx, env) {
    super(ctx, env);
    // A DO eviction must not shorten an already running asynchronous job's lifetime.
    if (ctx.container?.running) ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(16 * 60_000));
  }

  async fetch(request) {
    this.starting ??= this.ready().finally(() => { this.starting = undefined; });
    await this.starting;
    return this.ctx.container.getTcpPort(8080).fetch(request);
  }

  async ready() {
    const container = this.ctx.container;
    // Never route a newly deployed Worker to an older codec/server process.
    const running = await container.inspect();
    if (running?.image && running.image !== container.images.base) await container.destroy();
    if (!container.running) container.start({ image: container.images.base, instance: 'basic', enableInternet: true,
      env: { STORAGE_ORIGIN: this.env.STORAGE_ORIGIN } });
    if (!this.monitoring) {
      this.monitoring = container.monitor().catch(() => console.error(JSON.stringify({ event: 'processor-exited' })))
        .finally(() => { this.monitoring = undefined; });
      this.ctx.waitUntil(this.monitoring);
    }
    // The processor's own hard deadline is 15 minutes; it must survive an idle caller.
    await container.setInactivityTimeout(16 * 60_000);
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        const response = await container.getTcpPort(8080).fetch('http://processor/health', { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        if (response.ok) return;
      } catch { /* Readiness probes may retry; job submissions must not retry implicitly. */ }
      await scheduler.wait(500);
    }
    throw new Error('Photo processor did not become ready');
  }
}
