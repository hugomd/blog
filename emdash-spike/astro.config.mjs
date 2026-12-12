import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { cacheCloudflare } from '@astrojs/cloudflare/cache';
import react from '@astrojs/react';
import emdash from 'emdash/astro';
import { access, d1, r2 } from '@emdash-cms/cloudflare';
import { pocketID } from './src/auth/pocket-id.mjs';
import { iaWriter } from './src/ia-writer/plugin.mjs';

const beta = process.env.EMDASH_BETA === '1';
const production = process.env.EMDASH_PRODUCTION === '1';
const deployed = beta || production;
// Opt in only after the owner/client are configured; default beta retains Access.
const pocket = process.env.EMDASH_POCKET_ID === '1';
if (beta && production) throw new Error('Select either beta or production, not both');
if (production && !pocket) throw new Error('Production requires EMDASH_POCKET_ID=1');

export default defineConfig({
  output: 'server',
  cache: { provider: { ...cacheCloudflare(), entrypoint: new URL('./src/route-cache.mjs', import.meta.url) } },
  ...(pocket ? { session: { ttl: 8 * 60 * 60, cookie: { maxAge: 8 * 60 * 60, sameSite: 'lax', secure: deployed } } } : {}),
  vite: { define: { 'import.meta.env.PHOTO_STUDIO_LOCAL': JSON.stringify(!deployed && process.env.PHOTO_STUDIO_LOCAL === '1') } },
  adapter: cloudflare({ imageService: 'passthrough', ...(deployed ? { configPath: production ? './wrangler.production.jsonc' : './wrangler.beta.jsonc' } : {
    auxiliaryWorkers: [{ configPath: process.env.PHOTO_STUDIO_LOCAL === '1'
      ? './photo-studio-backend/coordinator/wrangler.local.jsonc'
      : './photo-studio-backend/coordinator/wrangler.jsonc', devOnly: true }],
  }) }),
  server: { allowedHosts: process.env.SPIKE_HOST ? [process.env.SPIKE_HOST] : [] },
  i18n: { defaultLocale: 'en', locales: ['en', 'fr'] },
  integrations: [react(), iaWriter(), emdash({
    middleware: { outer: './src/request-middleware.ts' },
    database: d1({ binding: 'DB' }),
    storage: r2({ binding: 'MEDIA' }),
    ...(deployed ? {
      siteUrl: production ? 'https://hugo.md' : 'https://beta.hugo.md',
      ...(!pocket ? { auth: access({ teamDomain: 'hugomd.cloudflareaccess.com',
        audience: '1036d3ea68012b51c6c9dc3924776b69dbb4912ea913289b2baca212ad360f52', defaultRole: 50 }) } : {}),
    } : {}),
    ...(pocket ? { authProviders: [pocketID()] } : {}),
    plugins: [{ id: 'blog-embeds', version: '0.0.0', format: 'native',
      entrypoint: '@hugomd/emdash-spike/embeds', componentsEntry: '@hugomd/emdash-spike/components' },
      { id: 'photo-studio', version: '0.0.0', format: 'native',
        entrypoint: '@hugomd/emdash-spike/photo-studio', adminEntry: '@hugomd/emdash-spike/photo-studio/admin' },
      { id: 'openring', version: '0.0.0', format: 'native',
        entrypoint: '@hugomd/emdash-spike/openring', adminEntry: '@hugomd/emdash-spike/openring/admin' },
      { id: 'ia-writer', version: '0.0.0', format: 'native',
        entrypoint: '@hugomd/emdash-spike/ia-writer', adminEntry: '@hugomd/emdash-spike/ia-writer/admin' }],
  })],
  devToolbar: { enabled: false },
});
