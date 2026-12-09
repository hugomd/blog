import { AwsClient } from 'aws4fetch';

// A private service binding, never a browser API. Only this Worker holds S3 credentials.
export default {
  async fetch(request: Request, env: SignerEnv): Promise<Response> {
    const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST' || !['/attempts', '/upload-parts', '/previews'].includes(path)) return reply({ error: 'not_found' }, 404);
    let spec: { sourceKey: string; expiresAt: number; attemptId: string; outputs: Record<string, string>;
      uploadId: string; partNumber: number; partBytes: number; key: string };
    try {
      let size = 0;
      spec = await new Response(request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > 16_384) throw new Error('Oversize');
        controller.enqueue(chunk);
      } }))).json();
      if (!spec || !Number.isSafeInteger(spec.expiresAt) || spec.expiresAt < Date.now() + 1000
        || spec.expiresAt > Date.now() + (path === '/previews' ? 60_000 : 3_600_000)) throw new Error('Scope');
      if (path === '/previews') {
        if (typeof spec.key !== 'string' || !/^photos\/(?:[a-f0-9]{64}\/)?[a-f0-9]{32}\/(640\.jpg|1280\.jpg|2560\.jpg|video\.mp4)$/.test(spec.key)) throw new Error('Preview scope');
      } else if (typeof spec.sourceKey !== 'string' || !/^originals\/[a-f0-9]{64}\/[a-f0-9]{32}$/.test(spec.sourceKey)) throw new Error('Scope');
      if (path === '/upload-parts') {
        if (typeof spec.uploadId !== 'string' || !spec.uploadId.length || spec.uploadId.length > 2048 || /[\r\n\0]/.test(spec.uploadId)
          || !Number.isInteger(spec.partNumber) || spec.partNumber < 1 || spec.partNumber > 64
          || !Number.isSafeInteger(spec.partBytes) || spec.partBytes < 1 || spec.partBytes > 8 * 1024 * 1024) throw new Error('Part scope');
      } else if (path === '/attempts') {
        if (typeof spec.attemptId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(spec.attemptId)
          || !spec.outputs || typeof spec.outputs !== 'object') throw new Error('Attempt scope');
        const names = ['640.jpg', '1280.jpg', '2560.jpg', ...(Object.hasOwn(spec.outputs, 'video.mp4') ? ['video.mp4'] : []), 'complete.json'];
        if (Object.keys(spec.outputs).sort().join() !== names.sort().join()
          || !names.every(name => spec.outputs[name] === `attempts/${spec.attemptId}/${name}`)) throw new Error('Output scope');
      }
    } catch { return reply({ error: 'invalid_scope' }, 400); }

    try {
      const endpoint = new URL(env.STORAGE_ENDPOINT);
      // HTTP is permitted only on loopback for the local S3 proof.
      if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)))
        || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(env.STORAGE_BUCKET)) throw new Error('Configuration');
      const client = new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' });
      const now = Date.now();
      const seconds = Math.floor((spec.expiresAt - now) / 1000);
      if (seconds < 1) return reply({ error: 'invalid_scope' }, 400);
      const datetime = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, '');
      const expiresAt = Math.floor(now / 1000) * 1000 + seconds * 1000;
      const sign = async (method: string, key: string, query: Record<string, string> = {}, headers: Record<string, string> = {}) => {
        const url = new URL(`${endpoint.href.replace(/\/$/, '')}/${env.STORAGE_BUCKET}/${key}`);
        for (const [name, value] of Object.entries({ ...query, 'X-Amz-Expires': String(seconds) })) url.searchParams.set(name, value);
        return (await client.sign(url, { method, headers, aws: { signQuery: true, datetime, allHeaders: true } })).url;
      };
      if (path === '/upload-parts') return reply({ url: await sign('PUT', spec.sourceKey,
        { uploadId: spec.uploadId, partNumber: String(spec.partNumber) }, { 'Content-Length': String(spec.partBytes) }), expiresAt });
      if (path === '/previews') return reply({ url: await sign('GET', spec.key,
        { 'response-cache-control': 'private, no-store' }), expiresAt });
      return reply({ sourceUrl: await sign('GET', spec.sourceKey), expiresAt,
        outputs: Object.fromEntries(await Promise.all(Object.entries(spec.outputs).map(async ([name, key]) => [name, await sign('PUT', key)]))) });
    } catch { return reply({ error: 'signer_unavailable' }, 503); }
  },
};
