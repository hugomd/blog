// Public delivery is limited to ready images used by a currently published
// cover. Keep the CMS and the rest of its Media library behind Access.
export async function coverResponse({ request, id, env }) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  const media = await env.DB.prepare(`SELECT m.storage_key, m.mime_type FROM media m
    WHERE m.id = ? AND m.status = 'ready' AND m.mime_type LIKE 'image/%'
    AND EXISTS (SELECT 1 FROM ec_posts p WHERE p.status = 'published' AND p.deleted_at IS NULL
      AND json_extract(p.featured_image, '$.id') = m.id)`).bind(id).first();
  const object = media && await env.MEDIA.get(media.storage_key);
  if (!object) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return new Response(request.method === 'HEAD' ? null : object.body, { headers: {
    'Content-Type': media.mime_type, 'X-Content-Type-Options': 'nosniff',
    // Recheck publication on every request, including after unpublishing.
    'Cache-Control': 'no-store',
  } });
}
