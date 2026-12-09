import { rendererFetch } from '../../embeds/renderer';

export async function GET({ params }) {
  if (!/^[a-f0-9]{64}\//.test(params.path || '')) return new Response('Not found', { status: 404 });
  const response = await rendererFetch(`/assets/${params.path}`);
  return new Response(response.body, { status: response.status, headers: {
    'Content-Type': response.headers.get('Content-Type') || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
  } });
}
