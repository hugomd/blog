import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ContentRepository, UserRepository } from 'emdash';
import { sqlite } from 'emdash/db';
import { createDialect } from 'emdash/db/sqlite';
import { applySeed } from 'emdash/seed';
import { createPlugin } from '../src/ia-writer/plugin.mjs';
import { handleRequest } from '../src/ia-writer/protocol.mjs';
import { metadataFields, tagTaxonomy } from '../src/embeds/metadata.mjs';
import { displayFields } from '../scripts/finalize-metadata.mjs';

// Supply Astro's compile-time constants to the standalone Node runtime.
const hooks = registerHooks({ resolve(specifier, context, next) {
  const modules = { 'virtual:emdash/build': 'export const devServer = false;', 'virtual:emdash/config': 'export default undefined;' };
  return Object.hasOwn(modules, specifier) ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]) } : next(specifier, context);
}, load(url, context, next) {
  const loaded = next(url, context);
  if (url.includes('/emdash/dist/emdash-runtime-') && loaded.source) {
    return { ...loaded, source: 'import.meta.env = { DEV: false, PROD: true };\n' + loaded.source.toString() };
  }
  return loaded;
} });
const { EmDashRuntime, TaxonomyRepository, handlePluginSettingsUpdate, setI18nConfig } = await import('emdash/internal/plugin-test-runtime');
hooks.deregister();

const origin = 'https://writer.example', identity = origin + '/ia-writer/';
const email = 'owner@example.com';
let runtime, owner, plugin;

before(async () => {
  setI18nConfig({ defaultLocale: 'en', locales: ['en'] });
  plugin = createPlugin();
  // Use the production runtime dispatcher and its actual context/storage. Only
  // replace the Astro singleton lookup, unavailable outside an Astro request.
  plugin.routes.dispatch.handler = ctx => handleRequest(ctx, runtime);
  runtime = await EmDashRuntime.create({ config: { database: sqlite({ url: ':memory:' }) },
    createDialect, plugins: [plugin], createStorage: null, sandboxEnabled: false,
    sandboxedPluginEntries: [], createSandboxRunner: null });
  await applySeed(runtime.db, { version: '1', collections: [{ slug: 'posts', label: 'Posts', labelSingular: 'Post',
    supports: ['drafts', 'revisions', 'preview'], fields: [
      { slug: 'title', type: 'string', label: 'Title', required: true },
      { slug: 'description', type: 'text', label: 'Description' },
      { slug: 'content', type: 'portableText', label: 'Content' },
      ...metadataFields, ...displayFields,
    ] }], taxonomies: [tagTaxonomy] });
  owner = await new UserRepository(runtime.db).create({ email, role: 50 });
  const configured = await handlePluginSettingsUpdate(runtime.db, plugin.id, plugin.admin.settingsSchema,
    { enabled: true, origin, ownerEmail: email });
  assert.equal(configured.success, true);
});
after(async () => { await runtime?.db.destroy(); });

async function request(path, { body, user, token, headers = {}, form = false, method = body === undefined ? 'GET' : 'POST' } = {}) {
  const req = new Request(origin + '/ia-writer' + path, { method, headers: {
    'X-IA-Writer-Browser': 'a'.repeat(64),
    ...(body === undefined ? {} : { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' }),
    ...(user ? { 'X-EmDash-Request': '1', Origin: origin } : {}),
    ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers,
  }, ...(body === undefined ? {} : { body: form ? new URLSearchParams(body) : JSON.stringify(body) }) });
  const result = await runtime.handlePluginApiRoute(plugin.id, method, '/dispatch', req, user);
  assert.equal(result.success, true, JSON.stringify(result));
  const raw = result.data;
  let json;
  try { json = JSON.parse(raw.body?.value); } catch { /* HTML or empty response. */ }
  return { status: raw.status, headers: new Headers(raw.headers), json, text: raw.body?.value };
}
async function key() {
  const issued = await request('/admin/tokens', { user: owner, body: { name: 'Test writer' } });
  assert.equal(issued.status, 201, JSON.stringify(issued));
  return issued.json;
}

test('discovery is public; owner-only keys resist bearer and cross-origin requests', async () => {
  const discovered = await request('/');
  assert.equal(discovered.status, 200);
  assert.match(discovered.text, /rel="micropub"/);
  assert.match(discovered.headers.get('Link'), /authorization_endpoint/);
  assert.equal((await request('/admin/tokens')).status, 401);
  assert.equal((await request('/admin/tokens', { user: { ...owner, id: 'other' } })).status, 403);
  assert.equal((await request('/admin/tokens', { user: owner, body: { name: 'Forged' }, headers: { Origin: 'https://evil.example' } })).status, 403);
  const issued = await key();
  assert.equal((await request('/admin/tokens', { user: owner, token: issued.token })).status, 401);
  const listed = await request('/admin/tokens', { user: owner });
  assert.ok(listed.json.tokens.some(token => token.id === issued.info.id));
  assert.ok(!JSON.stringify(listed.json).includes(issued.token));
  assert.equal((await request('/micropub?q=config', { token: issued.token })).status, 200);
  assert.equal((await request('/micropub?q=source', { token: issued.token })).status, 400);
  assert.equal((await request('/admin/revoke', { user: owner, body: { id: issued.info.id } })).status, 200);
  assert.equal((await request('/micropub?q=config', { token: issued.token })).status, 401);
});

test('Micropub creates a private attributed Markdown draft with native tags; retries never overwrite', async () => {
  const { token } = await key();
  const markdown = 'An **asymmetric** paragraph.\n\n{{< sidenote "note" 7 >}}Keep me.{{< /sidenote >}}\n';
  const body = { type: ['h-entry'], properties: { name: ['Ignored title'], content: [{ value: '---\ntitle: Writer draft\ndate: 2026-11-02T10:23:45+11:00\ntags: [Writing, IndieWeb]\ntoc: true\ndraft: false\n---\n' + markdown }] } };
  const created = await request('/micropub', { token, body });
  assert.equal(created.status, 201, JSON.stringify(created));
  const id = created.headers.get('Location').split('/').at(-1);
  const repo = new ContentRepository(runtime.db), entry = await repo.findById('posts', id);
  assert.equal(entry.status, 'draft');
  assert.equal(entry.authorId, owner.id);
  assert.equal(entry.data.title, 'Writer draft');
  assert.equal(new Date(entry.publishedAt).toISOString(), '2026-11-01T23:23:45.000Z');
  assert.equal(entry.data.content[0]._type, 'writerMarkdown');
  assert.equal(entry.data.content[0].source, markdown);
  for (const field of ['date', 'legacy_metadata', 'legacy_source', 'source_key']) assert.ok(!Object.hasOwn(entry.data, field));
  assert.deepEqual(entry.data.tag_order, ['Writing', 'IndieWeb']);
  assert.deepEqual(entry.data.social_images, []);
  assert.equal(Boolean(entry.data.featured_image), false);
  assert.equal(Boolean(entry.data.toc), true);
  const assigned = await new TaxonomyRepository(runtime.db).getTermsForEntry('posts', id, 'tag', 'en');
  assert.deepEqual(assigned.map(term => term.slug).sort(), ['indieweb', 'writing']);
  assert.ok((await repo.findMany('posts', { where: { status: 'published' } })).items.length === 0);
  await repo.updateDraftAware('posts', id, { data: { title: 'Edited in EmDash' } });
  const again = await request('/micropub', { token, body });
  assert.equal(again.headers.get('Location'), created.headers.get('Location'));
  assert.equal((await runtime.handleContentGet('posts', id, 'en')).data.item.data.title, 'Edited in EmDash');
  assert.equal((await repo.findMany('posts')).items.length, 1);
  for (const extra of [{ action: 'update' }, { action: 'delete' }, { properties: { ...body.properties, 'post-status': ['published'] } }, { properties: { ...body.properties, content: [{ html: '<p>HTML</p>' }] } }]) {
    assert.ok((await request('/micropub', { token, body: { ...body, ...extra } })).status >= 400);
  }
  const form = await request('/micropub', { token, form: true, body: { h: 'entry', name: 'Form draft', content: 'Plain Markdown', 'category[]': 'Second tag' } });
  assert.equal(form.status, 201, JSON.stringify(form));
  assert.equal((await repo.findMany('posts')).items.length, 2);
});

test('fixed-client IndieAuth enforces PKCE and consumes codes once', async () => {
  const verifier = 'a'.repeat(43);
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  const params = new URLSearchParams({ me: identity, client_id: 'https://ia.net/writer', redirect_uri: 'https://ia.net/writer/indieauth/redirect',
    response_type: 'code', scope: 'create update', state: 'bound-state', code_challenge: challenge, code_challenge_method: 'S256' });
  assert.equal((await request('/auth?' + params)).status, 503);
  const started = await request('/auth?' + params, { headers: { 'CF-Connecting-IP': '192.0.2.11' } });
  assert.equal(started.status, 303, JSON.stringify(started));
  const pending = new URL(started.headers.get('Location')).searchParams.get('request');
  assert.equal((await request('/admin/approve', { body: { request: pending } })).status, 401);
  assert.equal((await request('/admin/approve', { user: owner, body: { request: pending } })).status, 403, 'Owner consent requires the browser handoff');
  assert.equal((await request('/connect?request=' + pending)).status, 200);
  assert.equal((await request('/connect?request=' + pending)).status, 200, 'The same browser may reload');
  assert.equal((await request('/connect?request=' + pending, { headers: { 'X-IA-Writer-Browser': 'b'.repeat(64) } })).status, 403);
  assert.equal((await request('/admin/approve', { user: owner, body: { request: pending }, headers: { 'X-IA-Writer-Browser': 'b'.repeat(64) } })).status, 403);
  assert.equal((await request('/connect?request=' + '0'.repeat(64))).status, 400);
  const approved = await request('/admin/approve', { user: owner, body: { request: pending } });
  assert.equal(approved.status, 200, JSON.stringify(approved));
  const callback = new URL(approved.json.redirect);
  assert.equal(callback.origin + callback.pathname, 'https://ia.net/writer/indieauth/redirect');
  assert.equal(callback.searchParams.get('state'), 'bound-state');
  const grant = { grant_type: 'authorization_code', client_id: 'https://ia.net/writer', redirect_uri: 'https://ia.net/writer/indieauth/redirect',
    code: callback.searchParams.get('code'), code_verifier: 'b'.repeat(43) };
  assert.equal((await request('/token', { body: grant, form: true })).status, 400);
  grant.code_verifier = verifier;
  const issued = await request('/token', { body: grant, form: true });
  assert.equal(issued.status, 200, JSON.stringify(issued));
  assert.equal(issued.json.scope, 'create');
  assert.equal(issued.json.expires_in, 90 * 86400);
  assert.equal((await request('/token', { body: grant, form: true })).status, 400);
  assert.equal((await request('/admin/approve', { user: owner, body: { request: pending } })).status, 400);
  params.set('redirect_uri', 'https://evil.example/callback');
  assert.equal((await request('/auth?' + params, { headers: { 'CF-Connecting-IP': '192.0.2.11' } })).status, 400);
});

test('parallel captures reserve one draft', async () => {
  const { token } = await key(), repo = new ContentRepository(runtime.db);
  const count = (await repo.findMany('posts')).items.length;
  const body = { name: 'Simultaneous send', content: 'Two deliveries, one private draft.' };
  const replies = await Promise.all([request('/micropub', { token, body }), request('/micropub', { token, body })]);
  assert.ok(replies.some(reply => reply.status === 201));
  assert.ok(replies.every(reply => [201, 503].includes(reply.status)));
  const retry = await request('/micropub', { token, body });
  assert.equal(retry.status, 201);
  for (const reply of replies.filter(reply => reply.status === 201)) assert.equal(reply.headers.get('Location'), retry.headers.get('Location'));
  assert.equal((await repo.findMany('posts')).items.length, count + 1);
});

test('uncertain saved and unsaved captures never create duplicates or depend on mutable slugs', async () => {
  const { token } = await key(), repo = new ContentRepository(runtime.db);
  const create = runtime.handleContentCreate.bind(runtime);
  const body = { name: 'Lost confirmation', content: 'Save succeeded before the response was lost.' };
  const count = (await repo.findMany('posts')).items.length;
  let saved;
  runtime.handleContentCreate = async (...args) => { saved = await create(...args); throw new Error('Connection lost'); };
  try { assert.equal((await request('/micropub', { token, body })).status, 503); }
  finally { runtime.handleContentCreate = create; }
  assert.equal(saved.success, true);
  const entry = await repo.findById('posts', saved.data.item.id);
  assert.equal(entry.data.title, 'Lost confirmation');
  await repo.updateDraftAware('posts', entry.id, { slug: 'renamed-after-interruption' });
  assert.equal((await request('/micropub', { token, body })).status, 503);
  assert.equal((await repo.findMany('posts')).items.length, count + 1);
  runtime.handleContentCreate = async () => { throw new Error('Unknown save outcome'); };
  const uncertain = { name: 'Uncertain', content: 'Do not retry an unconfirmed write.' };
  try { assert.equal((await request('/micropub', { token, body: uncertain })).status, 503); }
  finally { runtime.handleContentCreate = create; }
  assert.equal((await request('/micropub', { token, body: uncertain })).status, 503);
  assert.equal((await repo.findMany('posts')).items.length, count + 1);
});

test('legacy iA without PKCE still needs owner consent; keys expire and disabled owners lose access', async () => {
  const params = new URLSearchParams({ client_id: 'https://ia.net/writer', redirect_uri: 'https://ia.net/writer/indieauth/redirect',
    response_type: 'code', scope: 'create', state: 'legacy' });
  const started = await request('/auth?' + params, { headers: { 'CF-Connecting-IP': '192.0.2.22' } });
  assert.equal(started.status, 303);
  assert.equal((await request('/connect' + new URL(started.headers.get('Location')).search)).status, 200);
  const approved = await request('/admin/approve', { user: owner, body: { request: new URL(started.headers.get('Location')).searchParams.get('request') } });
  const code = new URL(approved.json.redirect).searchParams.get('code');
  const grant = { grant_type: 'authorization_code', client_id: 'https://ia.net/writer', redirect_uri: 'https://ia.net/writer/indieauth/redirect', code };
  const issued = await request('/token', { body: grant, form: true });
  assert.equal(issued.status, 200);
  const token = issued.json.access_token, clock = Date.now;
  try {
    Date.now = () => clock() + 91 * 86400_000;
    assert.equal((await request('/micropub?q=config', { token })).status, 401);
  } finally { Date.now = clock; }
  await runtime.db.updateTable('users').set({ disabled: 1 }).where('id', '=', owner.id).execute();
  try { assert.equal((await request('/micropub?q=config', { token })).status, 403); }
  finally { await runtime.db.updateTable('users').set({ disabled: 0 }).where('id', '=', owner.id).execute(); }
});

test('capture admission bounds new writes without blocking confirmed retries or reserving rejected drafts', async () => {
  const clock = Date.now;
  try {
    Date.now = () => clock() + 600_000;
    const { token } = await key();
    const bodies = Array.from({ length: 21 }, (_, i) => ({ name: `Rate contract ${i}`, content: `Private source ${i}` }));
    let first;
    for (const body of bodies.slice(0, 20)) {
      const reply = await request('/micropub', { token, body });
      assert.equal(reply.status, 201, JSON.stringify(reply));
      first ??= reply.headers.get('Location');
    }
    assert.equal((await request('/micropub', { token, body: bodies[20] })).status, 429);
    assert.equal((await request('/micropub', { token, body: bodies[0] })).headers.get('Location'), first);
    Date.now = () => clock() + 901_000;
    assert.equal((await request('/micropub', { token, body: bodies[20] })).status, 201);
  } finally { Date.now = clock; }
});
