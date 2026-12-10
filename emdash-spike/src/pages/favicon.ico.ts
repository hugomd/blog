import { getSiteSettings } from 'emdash';

export async function GET() {
  const { favicon } = await getSiteSettings();
  return new Response(null, { status: 302, headers: {
    Location: favicon?.url || '/img/favicon.png',
    'Cache-Control': 'no-store',
  } });
}
