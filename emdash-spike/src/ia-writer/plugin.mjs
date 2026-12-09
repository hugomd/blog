import { definePlugin } from 'emdash';
import { handleRequest } from './protocol.mjs';

export function createPlugin() {
  return definePlugin({
    id: 'ia-writer', version: '0.0.0', displayName: 'iA Writer',
    capabilities: ['content:write', 'taxonomies:write'],
    storage: {
      requests: { indexes: ['expiresAt'] }, codes: { indexes: ['expiresAt'] },
      tokens: { indexes: ['expiresAt', 'ownerId'] }, admissions: { indexes: ['expiresAt'] },
      captures: { indexes: [] },
    },
    admin: {
      entry: '@hugomd/emdash-spike/ia-writer/admin',
      pages: [{ path: '/connections', label: 'iA Writer', icon: 'pencil' }],
      settingsSchema: {
        enabled: { type: 'boolean', label: 'Allow draft capture', default: false },
        origin: { type: 'url', label: 'Public HTTPS origin', description: 'Exact origin, for example https://beta.hugo.md. No trailing path.' },
        ownerEmail: { type: 'email', label: 'Owner email', description: 'An existing enabled EmDash administrator. No account is created.' },
      },
    },
    routes: { dispatch: {
      // The companion Astro integration owns /ia-writer/*, including HTML and
      // IndieAuth headers that the generic plugin HTTP transport disallows.
      // The protocol checks its own fixed mount, owner session and credentials.
      public: true, methods: ['GET', 'HEAD', 'POST'], response: 'raw',
      request: { body: 'bytes', maxBytes: 256 * 1024 },
      async handler(ctx) {
        const { withEmDashRuntime } = await import('emdash/middleware');
        return withEmDashRuntime(runtime => handleRequest(ctx, runtime));
      },
    } },
  });
}

// Native plugins cannot inject Astro routes themselves. Install this alongside
// the EmDash plugin descriptor; it contains no storage, auth or capture logic.
export function iaWriter() {
  return { name: 'ia-writer-protocol', hooks: { 'astro:config:setup': ({ injectRoute }) => {
    injectRoute({ pattern: '/ia-writer/[...path]', entrypoint: new URL('./route.mjs', import.meta.url).pathname, prerender: false });
  } } };
}
