import { DurableObject } from 'cloudflare:workers';
import revision from '../generated/render-revision.json';

// Private service binding only: no routes, workers.dev or preview URLs.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && /^\/assets\/[a-f0-9]{64}\//.test(url.pathname)) {
      const asset = await env.RENDERS.get(decodeURIComponent(url.pathname.slice(1)));
      if (!asset) return new Response('Not found', { status: 404 });
      const headers = new Headers({ 'X-Content-Type-Options': 'nosniff' });
      asset.writeHttpMetadata(headers);
      return new Response(asset.body, { headers });
    }
    if (request.method !== 'POST' || url.pathname !== '/render') return new Response('Not found', { status: 404 });
    const body = await request.text();
    if (body.length > 1_000_000) return new Response('Too large', { status: 413 });
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(revision + body));
    const key = 'renders/' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('') + '.json';
    const cached = await env.RENDERS.get(key);
    if (cached) return new Response(cached.body, { headers: { 'Content-Type': 'application/json' } });
    // A new image must never reuse a still-running container from an older
    // template revision. Old instances expire after their inactivity timeout.
    const container = env.HUGO.getByName(revision);
    const response = await container.fetch(new Request('http://renderer/render', { method: 'POST', body }));
    if (!response.ok) return response;
    const result = await response.json<{ html: string; toc: string; key: string; assets: string[] }>();
    // Persist every asset before publishing its HTML. A failed upload leaves
    // no cached HTML pointing at missing assets; a retry can finish safely.
    for (let i = 0; i < result.assets.length; i += 5) {
      await Promise.all(result.assets.slice(i, i + 5).map(async path => {
        const assetKey = `assets/${result.key}/${path}`;
        const asset = await container.fetch(new Request('http://renderer/' + assetKey.split('/').map(encodeURIComponent).join('/')));
        if (!asset.ok) throw Error('Renderer asset unavailable');
        // A stream forwarded through a DO loses its known-length annotation.
        // Restore it without buffering whole image bundles in Worker memory.
        const stream = new FixedLengthStream(Number(asset.headers.get('Content-Length')));
        await Promise.all([
          asset.body!.pipeTo(stream.writable),
          env.RENDERS.put(assetKey, stream.readable, { httpMetadata: { contentType: asset.headers.get('Content-Type') || 'application/octet-stream' } }),
        ]);
      }));
    }
    const json = JSON.stringify(result);
    await env.RENDERS.put(key, json, { httpMetadata: { contentType: 'application/json' } });
    return new Response(json, { headers: { 'Content-Type': 'application/json' } });
  },
};

export class HugoContainer extends DurableObject<Env> {
  private starting?: Promise<void>;
  private monitoring?: Promise<void>;

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.ready().finally(() => { this.starting = undefined; });
    await this.starting;
    return this.ctx.container!.getTcpPort(8080).fetch(request);
  }

  private async ready(): Promise<void> {
    const container = this.ctx.container!;
    if (!container.running) container.start({ image: container.images.base, instance: 'basic', enableInternet: true });
    if (!this.monitoring) {
      this.monitoring = container.monitor().catch(() => console.error('Hugo container exited')).finally(() => { this.monitoring = undefined; });
      this.ctx.waitUntil(this.monitoring);
    }
    await container.setInactivityTimeout(120_000);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await container.getTcpPort(8080).fetch('http://renderer/health', { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        if (response.ok) return;
      } catch { /* Retry readiness probes, never a content write. */ }
      await scheduler.wait(200);
    }
    throw Error('Hugo container did not become ready');
  }
}
