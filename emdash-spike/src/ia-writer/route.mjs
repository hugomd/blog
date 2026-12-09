import { withEmDashRuntime } from 'emdash/middleware';

export async function ALL({ request, locals, redirect, session }) {
  const url = new URL(request.url);
  const connecting = url.pathname === '/ia-writer/connect' && request.method === 'GET';
  if (connecting && !session) return new Response('Browser sessions are unavailable', { status: 503 });
  const binding = await session?.get('iaWriterBrowser') || (connecting
    ? [...crypto.getRandomValues(new Uint8Array(32))].map(n => n.toString(16).padStart(2, '0')).join('') : '');
  const headers = new Headers(request.headers);
  // Never trust a caller-supplied browser binding, even with an owner session.
  headers.set('X-IA-Writer-Browser', binding);
  request = new Request(request, { headers });
  // Only the protocol's owner/session checks may expose a pending request.
  if (url.pathname === '/ia-writer/admin/pending' && request.method === 'GET') {
    url.searchParams.set('pending', await session?.get('iaWriterPending') || '');
    request = new Request(url, request);
  }
  return withEmDashRuntime(async runtime => {
    const result = await runtime.handlePluginApiRoute('ia-writer', request.method, '/dispatch', request, locals.user);
    if (!result.success) return Response.json({ error: 'temporarily_unavailable' }, { status: result.status || 503, headers: { 'Cache-Control': 'private, no-store' } });
    const response = result.data;
    if (connecting && response.status === 200) {
      // Only a live, atomically claimed grant may allocate a persistent session.
      // These values survive Pocket ID's session-ID regeneration.
      session.set('iaWriterBrowser', binding);
      session.set('iaWriterPending', url.searchParams.get('request'));
      const destination = !locals.user ? '/_emdash/admin/login?redirect=' + encodeURIComponent(url.pathname + url.search) : '/_emdash/admin/plugins/ia-writer/connections';
      const result = redirect(destination);
      result.headers.set('Cache-Control', 'private, no-store');
      result.headers.set('Referrer-Policy', 'no-referrer');
      return result;
    }
    if (url.pathname === '/ia-writer/admin/approve' && response.status === 200) session?.delete('iaWriterPending');
    return new Response(request.method === 'HEAD' ? null : response.body?.value ?? null,
      { status: response.status, headers: response.headers });
  });
}
