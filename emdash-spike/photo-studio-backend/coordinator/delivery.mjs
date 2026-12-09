// Internal service binding only. Private originals are deliberately not addressable.
// The EmDash visitor gateway, not this storage endpoint, authorizes private viewers.
export async function delivery(request, env) {
  const match = /^\/delivery\/(public|protected)\/(.+)$/.exec(new URL(request.url).pathname);
  if (!match) return new Response(null, { status: 404 });
  const [, audience, key] = match;
  const media = /^photos\/[a-f0-9]{32}\/(640\.jpg|1280\.jpg|2560\.jpg|video\.mp4)$/.test(key);
  const release = /^releases\/[a-f0-9]{32}\.json$/.test(key);
  const limiter = /^auth-attempts\/[a-f0-9]{32}\/(global|ip-[a-f0-9]{64})\.json$/.test(key);
  if (!(media || release || (audience === 'public' && ['index.json', 'index.xml'].includes(key)) || (audience === 'protected' && limiter)))
    return new Response(null, { status: 404 });
  const bucket = audience === 'public' ? env.PUBLIC_DELIVERY : env.PROTECTED_DELIVERY;
  if (!bucket) return new Response(null, { status: 503 });
  if (request.method === 'POST' && audience === 'protected' && limiter) {
    const body = await request.text();
    if (body.length > 1024) return new Response(null, { status: 413 });
    const etag = request.headers.get('X-Photo-Match');
    const result = await bucket.put(key, body, { onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' } });
    return new Response(null, { status: result ? 200 : 412 });
  }
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  let range;
  if (request.headers.has('X-Photo-Range')) {
    try { range = JSON.parse(request.headers.get('X-Photo-Range')); } catch { return new Response(null, { status: 400 }); }
    if (!Number.isSafeInteger(range.offset) || range.offset < 0 || !Number.isSafeInteger(range.length) || range.length < 1)
      return new Response(null, { status: 400 });
  }
  const object = request.method === 'HEAD' ? await bucket.head(key) : await bucket.get(key, range ? { range } : undefined);
  if (!object) return new Response(null, { status: 404 });
  return new Response(request.method === 'HEAD' ? null : object.body, { headers: {
    'X-Photo-Size': String(object.size), 'X-Photo-ETag': object.etag, 'Cache-Control': 'private, no-store',
  } });
}
