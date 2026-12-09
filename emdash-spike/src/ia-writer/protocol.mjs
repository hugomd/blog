import { pluginResponse } from 'emdash/plugin';
import { parseDocument } from 'yaml';

const CLIENT = 'https://ia.net/writer';
const CALLBACK = `${CLIENT}/indieauth/redirect`;
const MOUNT = '/ia-writer';
const TTL = 90 * 86400;
const now = () => Math.floor(Date.now() / 1000);
const hex = bytes => [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const digest = async value => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const first = value => Array.isArray(value) ? value[0] : value;
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function response(status, body, headers = {}) {
  return pluginResponse({ status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    ...headers,
  }, body: body === null ? null : { kind: 'text', value: typeof body === 'string' ? body : JSON.stringify(body) } });
}

function payload(ctx) {
  const type = ctx.request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(ctx.input); }
  catch { fail(400, 'Use UTF-8 text.'); }
  if (type === 'application/json') {
    try { const value = JSON.parse(text); if (record(value)) return value; } catch { /* Invalid body. */ }
    fail(400, 'Expected a JSON object.');
  }
  if (type === 'application/x-www-form-urlencoded') {
    const value = Object.create(null);
    for (const [key, item] of new URLSearchParams(text)) (value[key.replace(/\[\]$/, '')] ??= []).push(item);
    return value;
  }
  fail(415, 'Send Markdown as JSON or URL-encoded form data. Uploads are not supported.');
}

async function enabledOwner(runtime, email, id) {
  const user = await runtime.db.selectFrom('users').select(['id', 'email', 'role', 'disabled'])
    .where('email', '=', email.toLowerCase()).executeTakeFirst();
  if (!user || user.disabled || user.role !== 50 || id && user.id !== id) fail(403, 'The configured owner is unavailable.');
  return user;
}

async function take(collection, id) {
  const entry = await collection.getVersioned(id);
  if (!entry || entry.value.expiresAt <= now()) fail(400, 'This connection expired. Start again in iA Writer.');
  if (!(await collection.compareAndDelete(id, entry.revision)).applied) fail(400, 'This connection was already used.');
  return entry.value;
}

async function browserHash(ctx) {
  // The Astro route replaces this header with its server-side session value.
  const binding = ctx.request.headers.get('X-IA-Writer-Browser');
  if (!/^[a-f0-9]{64}$/.test(binding || '')) fail(403, 'Start this connection in your browser.');
  return digest(binding);
}

async function connection(ctx, id) {
  if (!/^[a-f0-9]{64}$/.test(id || '')) fail(400, 'Invalid connection request.');
  const pending = await ctx.storage.requests.get(await digest(id));
  if (!pending || pending.expiresAt <= now()) fail(400, 'This connection expired. Start again in iA Writer.');
  if (pending.browserHash !== await browserHash(ctx)) fail(403, 'This connection belongs to another browser.');
  return pending;
}

async function admit(collection, id, limit) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const previous = await collection.getVersioned(id);
    const value = previous?.value.expiresAt > now() ? previous.value : { attempts: 0, expiresAt: now() + 300 };
    if (value.attempts >= limit) fail(429, 'Too many connection attempts. Try again in five minutes.');
    if ((await collection.compareAndSet(id, previous?.revision ?? null, { ...value, attempts: value.attempts + 1 })).applied) return;
  }
  fail(429, 'Connection admission is busy. Try again shortly.');
}

async function issue(ctx, owner, name) {
  const token = `iaw_${random()}`;
  const id = await digest(token);
  const info = { ownerId: owner.id, name: name.slice(0, 100), createdAt: now(), expiresAt: now() + TTL, clientId: CLIENT };
  await ctx.storage.tokens.put(id, info);
  return { token, info: { id, ...info } };
}

async function credential(ctx, data, runtime, email) {
  const header = ctx.request.headers.get('Authorization');
  const bearer = header?.match(/^Bearer (iaw_[a-f0-9]{64})$/)?.[1];
  const form = first(data.access_token);
  if (header && !bearer || bearer && form && bearer !== form) fail(401, 'Invalid app token.');
  const token = bearer || form;
  if (typeof token !== 'string' || !/^iaw_[a-f0-9]{64}$/.test(token)) fail(401, 'Connect iA Writer or enter a draft-only key.');
  const id = await digest(token), stored = await ctx.storage.tokens.get(id);
  if (!stored || stored.expiresAt <= now()) fail(401, 'This key expired or was revoked.');
  const owner = await enabledOwner(runtime, email, stored.ownerId);
  return { id, stored, owner };
}

function draft(data) {
  if (['action', 'url', 'replace', 'add', 'delete'].some(key => Object.hasOwn(data, key))) fail(400, 'Only new private drafts are supported.');
  if (data.properties && Object.keys(data).some(key => !['type', 'properties', 'access_token'].includes(key))) fail(400, 'Unsupported draft property.');
  const props = data.properties || data;
  if (!record(props) || Object.keys(props).some(key => !['name', 'content', 'category', 'post-status', 'h', 'type', 'access_token'].includes(key)))
    fail(400, 'Unsupported draft property.');
  if (['name', 'content', 'post-status', 'h'].some(key => Array.isArray(props[key]) && props[key].length !== 1)) fail(400, 'Send one value per draft property.');
  if (first(props['post-status']) && first(props['post-status']) !== 'draft') fail(400, 'Only private drafts are supported.');
  if (data.type && (!Array.isArray(data.type) || data.type.length !== 1 || data.type[0] !== 'h-entry') || props.h && first(props.h) !== 'entry')
    fail(400, 'Send an h-entry draft.');
  let body = first(props.content);
  if (record(body)) {
    if (typeof body.value !== 'string' || body.html !== undefined) fail(415, 'Choose Markdown in iA Writer publishing options.');
    body = body.value;
  }
  if (typeof body !== 'string' || !body.trim()) fail(400, 'A Markdown body is required.');
  let meta = {};
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body);
  if (front) {
    const document = parseDocument(front[1], { uniqueKeys: true, schema: 'core' });
    if (document.errors.length) fail(400, 'Invalid YAML front matter.');
    try { meta = document.toJS({ maxAliasCount: 0 }); } catch { fail(400, 'YAML aliases are not supported.'); }
    if (!record(meta) || Object.keys(meta).some(key => !['title', 'date', 'slug', 'description', 'tags', 'toc', 'cover', 'draft'].includes(key)))
      fail(400, 'Unsupported front matter.');
    body = body.slice(front[0].length);
  }
  const title = meta.title ?? first(props.name) ?? '';
  const tags = meta.tags ?? (props.category === undefined ? [] : Array.isArray(props.category) ? props.category : [props.category]);
  if (typeof title !== 'string' || !title.trim() || title.length > 200 || !body.trim()
    || !Array.isArray(tags) || tags.length > 50 || tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 80)
    || meta.description !== undefined && (typeof meta.description !== 'string' || meta.description.length > 1000)
    || meta.toc !== undefined && typeof meta.toc !== 'boolean'
    || meta.draft !== undefined && typeof meta.draft !== 'boolean') fail(400, 'Invalid draft metadata.');
  const date = meta.date ?? new Date().toISOString();
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(date) || !Number.isFinite(Date.parse(date)) || Date.parse(date) > Date.now())
    fail(400, 'Use a valid, non-future date with a timezone. Scheduling is not supported.');
  if (meta.cover !== undefined) fail(400, 'Set the cover in EmDash after capture.');
  const slug = meta.slug ?? title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70);
  if (typeof slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 100 || slug === 'index') fail(400, 'Choose a safe draft slug.');
  return { title, body, tags, date, slug, description: meta.description ?? '', toc: meta.toc ?? false };
}

async function capture(ctx, runtime, owner, data, origin) {
  const value = draft(data);
  // Hash client source, not the default capture date, so a retry tomorrow still
  // finds the same receipt. Credential rotation must not duplicate a draft.
  const source = { ...data }; delete source.access_token;
  const sourceHash = await digest(JSON.stringify([owner.id, source]));
  const previous = await ctx.storage.captures.getVersioned(sourceHash);
  if (previous) {
    if (!previous.value.entryId) fail(503, 'Capture is pending reconciliation. Check EmDash before sending again; do not change the text to retry.');
    return `${origin}/_emdash/admin/content/posts/${previous.value.entryId}`;
  }
  await admit(ctx.storage.admissions, `capture:${owner.id}`, 20);
  const receipt = { ownerId: owner.id, title: value.title, originalDate: value.date, createdAt: now(), entryId: null };
  const reserved = await ctx.storage.captures.compareAndSet(sourceHash, null, receipt);
  if (!reserved.applied) return capture(ctx, runtime, owner, data, origin);
  // A pending receipt is deliberately never auto-unlocked: CMS writes may have
  // committed even if the response was lost. EmDash's full create pipeline has
  // no caller-supplied ID or atomic plugin-storage write. Never guess by slug,
  // which the editor can change, or add import fields to editable post data.
  const terms = await ctx.taxonomies.getTerms('tag', { locale: 'en' });
  const slugs = [];
  for (const label of new Set(value.tags)) {
    const slug = encodeURI(label.toLowerCase().replaceAll(' ', '-'));
    if (!terms.some(term => term.slug === slug)) {
      try { terms.push(await ctx.taxonomies.createTerm('tag', { slug, label, locale: 'en' })); }
      catch (error) {
        if (!(await ctx.taxonomies.getTerms('tag', { locale: 'en' })).some(term => term.slug === slug)) throw error;
      }
    }
    slugs.push(slug);
  }
  const result = await runtime.handleContentCreate('posts', {
    status: 'draft', locale: 'en', authorId: owner.id, actor: { id: owner.id, role: owner.role },
    slug: `${value.slug.slice(0, 70)}-${sourceHash.slice(0, 12)}`, publishedAt: value.date, taxonomies: { tag: slugs },
    data: { title: value.title, description: value.description, toc: value.toc,
      tag_order: value.tags, featured_image: null, cover_caption: '', sequence: null, social_images: [],
      content: [{ _type: 'writerMarkdown', _key: 'source', source: value.body }] },
  });
  if (!result.success) fail(503, 'Capture was reserved but EmDash did not confirm the save. Inspect pending captures.');
  if (!(await ctx.storage.captures.compareAndSet(sourceHash, reserved.revision, { ...receipt, entryId: result.data.item.id })).applied)
    fail(503, 'Draft saved but receipt confirmation failed. Inspect pending captures.');
  return `${origin}/_emdash/admin/content/posts/${result.data.item.id}`;
}

export async function handleRequest(ctx, runtime) {
  try {
    const url = new URL(ctx.request.url), method = ctx.request.method === 'HEAD' ? 'GET' : ctx.request.method;
    const configured = await ctx.settings.get('origin'), email = await ctx.settings.get('ownerEmail');
    if (await ctx.settings.get('enabled') !== true || typeof configured !== 'string' || typeof email !== 'string' || !email) fail(503, 'Configure and enable iA Writer in EmDash plugin settings.');
    const origin = new URL(configured);
    if (origin.protocol !== 'https:' || origin.origin !== configured || url.origin !== configured) fail(404, 'Not found.');
    const path = url.pathname.slice(MOUNT.length).replace(/\/$/, '') || '/';
    if (url.pathname !== MOUNT && !url.pathname.startsWith(`${MOUNT}/`)) fail(404, 'Not found.');
    const base = configured + MOUNT, identity = base + '/';
    const data = method === 'POST' ? payload(ctx) : {};
    let owner;
    if (path.startsWith('/admin/')) {
      if (ctx.request.headers.has('Authorization') || !ctx.user || ctx.user.role !== 50 || ctx.user.email.toLowerCase() !== email.toLowerCase()) fail(401, 'Sign in as the owner.');
      owner = await enabledOwner(runtime, email, ctx.user.id);
      if (ctx.request.headers.get('X-EmDash-Request') !== '1' || method === 'POST' && ctx.request.headers.get('Origin') !== configured) fail(403, 'Submit changes from EmDash.');
    }
    if (path === '/admin/pending' && method === 'GET') {
      const id = url.searchParams.get('pending');
      const pending = /^[a-f0-9]{64}$/.test(id || '') && await ctx.storage.requests.get(await digest(id));
      return response(200, { request: pending && pending.expiresAt > now() && pending.browserHash === await browserHash(ctx) ? id : null });
    }
    if (path === '/connect' && method === 'GET') {
      const id = url.searchParams.get('request');
      if (!/^[a-f0-9]{64}$/.test(id || '')) fail(400, 'Invalid connection request.');
      const key = await digest(id), pending = await ctx.storage.requests.getVersioned(key);
      if (!pending || pending.value.expiresAt <= now()) fail(400, 'This connection expired. Start again in iA Writer.');
      const binding = await browserHash(ctx);
      if (pending.value.browserHash) {
        if (pending.value.browserHash !== binding) fail(403, 'This connection belongs to another browser.');
      } else if (!(await ctx.storage.requests.compareAndSet(key, pending.revision, { ...pending.value, browserHash: binding })).applied) {
        fail(409, 'This connection has already been opened. Start again in iA Writer.');
      }
      return response(200, { request: id });
    }
    if (path === '/' && method === 'GET') {
      const links = { micropub: 'micropub', authorization_endpoint: 'auth', token_endpoint: 'token', 'indieauth-metadata': 'metadata' };
      return response(200, '<!doctype html><html><head><meta charset="utf-8">' + Object.entries(links).map(([rel, target]) => `<link rel="${rel}" href="${escape(base + '/' + target)}">`).join('') + '</head><body></body></html>', {
        'Content-Type': 'text/html; charset=utf-8', Link: Object.entries(links).map(([rel, target]) => `<${base}/${target}>; rel="${rel}"`).join(', '),
      });
    }
    if (path === '/metadata' && method === 'GET') return response(200, { issuer: identity,
      authorization_endpoint: base + '/auth', token_endpoint: base + '/token', scopes_supported: ['create'],
      response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true });
    if (path === '/auth' && method === 'GET') {
      const params = url.searchParams, challenge = params.get('code_challenge') || '';
      if (params.get('client_id') !== CLIENT || params.get('redirect_uri') !== CALLBACK || params.get('response_type') !== 'code'
        || !params.get('scope')?.split(' ').includes('create') || !params.get('state') || params.get('state').length > 2048
        || params.has('me') && params.get('me') !== identity
        || challenge && (!/^[\w-]{43}$/.test(challenge) || params.get('code_challenge_method') !== 'S256')
        || !challenge && params.has('code_challenge_method')) fail(400, 'Start the connection from iA Writer.');
      // Legacy iA sends no PKCE. Only this fixed client/callback may omit it.
      const ip = ctx.request.headers.get('CF-Connecting-IP');
      if (!ip || !/^[a-f0-9:.]{1,45}$/i.test(ip)) fail(503, 'Connection admission requires a Cloudflare client address.');
      const global = await ctx.storage.admissions.get('global');
      if (global?.expiresAt > now() && global.attempts >= 100) fail(429, 'Too many connection attempts. Try again in five minutes.');
      await admit(ctx.storage.admissions, await digest(ip), 5);
      await admit(ctx.storage.admissions, 'global', 100);
      for (const collection of [ctx.storage.admissions, ctx.storage.requests, ctx.storage.codes]) {
        const expired = await collection.query({ where: { expiresAt: { lte: now() } }, limit: 100 });
        for (const item of expired.items) {
          const entry = await collection.getVersioned(item.id);
          if (entry && entry.value.expiresAt <= now()) await collection.compareAndDelete(item.id, entry.revision);
        }
      }
      const id = random();
      await ctx.storage.requests.put(await digest(id), { state: params.get('state'), challenge, expiresAt: now() + 300 });
      return response(303, null, { Location: `${base}/connect?request=${id}` });
    }
    if (path === '/admin/connection' && method === 'GET') {
      const id = url.searchParams.get('request');
      await connection(ctx, id);
      return response(200, { client: CLIENT, callback: CALLBACK, scope: 'create' });
    }
    if (path === '/admin/approve' && method === 'POST') {
      await connection(ctx, data.request);
      const pending = await take(ctx.storage.requests, await digest(data.request));
      const code = random();
      await ctx.storage.codes.put(await digest(code), { ...pending, ownerId: owner.id, expiresAt: now() + 60 });
      const callback = new URL(CALLBACK);
      callback.search = new URLSearchParams({ code, state: pending.state, iss: identity }).toString();
      return response(200, { redirect: callback.href });
    }
    if (path === '/token' && method === 'POST' && first(data.code)) {
      const code = first(data.code);
      if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code) || first(data.grant_type) !== 'authorization_code'
        || first(data.client_id) !== CLIENT || first(data.redirect_uri) !== CALLBACK) fail(400, 'Invalid authorization grant.');
      const id = await digest(code), saved = await ctx.storage.codes.get(id);
      if (!saved || saved.expiresAt <= now()) fail(400, 'Authorization code expired or was used.');
      if (saved.challenge) {
        const verifier = first(data.code_verifier);
        if (typeof verifier !== 'string' || !/^[\w.~-]{43,128}$/.test(verifier)) fail(400, 'Invalid PKCE verifier.');
        const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
        if (challenge !== saved.challenge) fail(400, 'Invalid PKCE verifier.');
      }
      const owner = await enabledOwner(runtime, email, saved.ownerId);
      await take(ctx.storage.codes, id);
      const issued = await issue(ctx, owner, 'iA Writer (IndieAuth)');
      return response(200, { access_token: issued.token, token_type: 'Bearer', me: identity, scope: 'create', expires_in: TTL });
    }
    if (path === '/token' && ['GET', 'POST'].includes(method)) {
      const token = await credential(ctx, data, runtime, email);
      if (method === 'POST' && first(data.action) === 'revoke') {
        await ctx.storage.tokens.delete(token.id); return response(200, {});
      }
      return response(200, { me: identity, client_id: CLIENT, scope: 'create', expires_in: token.stored.expiresAt - now() });
    }
    if (path === '/admin/tokens' && method === 'GET') {
      const result = await ctx.storage.tokens.query({ where: { ownerId: owner.id, expiresAt: { gt: now() } }, limit: 100 });
      return response(200, { identity, tokens: result.items.map(item => ({ id: item.id, ...item.data })), hasMore: result.hasMore });
    }
    if (path === '/admin/tokens' && method === 'POST') {
      if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 100) fail(400, 'Name this key.');
      return response(201, await issue(ctx, owner, data.name.trim()));
    }
    if (path === '/admin/revoke' && method === 'POST') {
      if (!/^[a-f0-9]{64}$/.test(data.id || '')) fail(400, 'Invalid key.');
      const stored = await ctx.storage.tokens.get(data.id);
      if (stored?.ownerId !== owner.id) fail(404, 'Key not found.');
      await ctx.storage.tokens.delete(data.id); return response(200, {});
    }
    if (path === '/micropub' && ['GET', 'POST'].includes(method)) {
      const token = await credential(ctx, data, runtime, email);
      const query = url.searchParams.get('q');
      if (method === 'GET' && query === 'config') return response(200, { 'syndicate-to': [], 'post-types': [{ type: 'article', name: 'Private Markdown draft', properties: ['name', 'content', 'category'] }] });
      if (method === 'GET' && query === 'syndicate-to') return response(200, { 'syndicate-to': [] });
      if (method !== 'POST' || query) fail(400, 'Only new private drafts are supported.');
      return response(201, null, { Location: await capture(ctx, runtime, token.owner, data, configured) });
    }
    fail(404, 'Not found.');
  } catch (error) {
    const status = error.status || 503;
    return response(status, { error: status === 401 ? 'invalid_token' : status === 403 ? 'insufficient_scope' : status >= 500 ? 'temporarily_unavailable' : 'invalid_request',
      error_description: error.status ? error.message : 'iA Writer is temporarily unavailable. No publication was requested.' });
  }
}
