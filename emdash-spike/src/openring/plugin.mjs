import { definePlugin } from 'emdash';
import { defaults, parseFeeds, refresh } from './feeds.mjs';

export function createPlugin() {
  return definePlugin({
    id: 'openring', version: '0.0.0', displayName: 'Openring',
    storage: { ring: { indexes: [] } },
    admin: { entry: '@hugomd/emdash-spike/openring/admin', pages: [{ path: '/feeds', label: 'Openring', icon: 'rss' }] },
    hooks: {
      // The site's daily Cloudflare trigger runs due EmDash tasks at 03:17 UTC.
      'plugin:activate': (_, ctx) => ctx.cron.schedule('refresh', { schedule: '0 3 * * *' }),
      'plugin:deactivate': (_, ctx) => ctx.cron.cancel('refresh'),
      cron: { timeout: 50_000, async handler(_, ctx) { await refresh(ctx.storage.ring); } },
    },
    routes: {
      feeds: { permission: 'plugins:manage', methods: ['GET'], async handler(ctx) {
        return await ctx.storage.ring.get('current') ?? { feeds: defaults, failed: [], articles: [] };
      } },
      refresh: { permission: 'plugins:manage', methods: ['POST'], request: { body: 'json', maxBytes: 65_536 },
        async handler(ctx) {
          const feeds = parseFeeds(ctx.input?.feeds);
          if (!feeds) return { error: 'Enter up to 24 public HTTP or HTTPS feed URLs, one per line.' };
          return refresh(ctx.storage.ring, feeds);
        } },
    },
  });
}
