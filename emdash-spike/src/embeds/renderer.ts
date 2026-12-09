import { env } from 'cloudflare:workers';

export function rendererFetch(path: string, options?: RequestInit) {
  // Production must bind a private renderer service backed by a Cloudflare
  // Container. Never accept a renderer URL from post content or a request.
  const renderer = (env as unknown as { HUGO_RENDERER?: Fetcher }).HUGO_RENDERER;
  if (renderer) return renderer.fetch(new Request(`https://renderer.internal${path}`, options));
  if (import.meta.env.DEV) return fetch(`http://127.0.0.1:4322${path}`, options);
  throw Error('HUGO_RENDERER service binding is required; the local Hugo renderer is not a production deployment.');
}
