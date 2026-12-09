import { createRemoteJWKSet, jwtVerify } from 'jose';
import { normalizeDraft, validateDraft, serializePost, slugFromTitle, readPost, readPostMetadata, serializeRevision } from './content.mjs';
import { escape, page, draftPage, deskPage, postsPage, discovery } from './ui.mjs';

const CLIENT = 'https://ia.net/writer';
const CALLBACK = 'https://ia.net/writer/indieauth/redirect';
const PREFIX = '/publishing';
const LIMIT = 256 * 1024;
const encoder = new TextEncoder();
const seconds = () => Math.floor(Date.now() / 1000);
const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('');
const digest = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
const b64 = bytes => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
const b64url = bytes => b64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const first = value => Array.isArray(value) ? value[0] : value;

function response(status, value, type = 'application/json', extra = {}) {
  return new Response(value === null ? null : type === 'application/json' ? JSON.stringify(value) : value, { status, headers: {
    'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'private, no-store',
    'CDN-Cache-Control': 'no-store', 'Cloudflare-CDN-Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin', 'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    ...extra,
  } });
}
const redirect = location => response(303, null, 'text/plain', { Location: location });

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > LIMIT) fail(413, 'Drafts must be smaller than 256 KiB.');
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) { await reader.cancel(); fail(413, 'Drafts must be smaller than 256 KiB.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { fail(400, 'Use UTF-8 text.'); }
}

async function payload(request) {
  const raw = await readBody(request);
  const type = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (type === 'application/json') {
    try { const parsed = JSON.parse(raw); if (record(parsed)) return parsed; } catch { /* Report malformed input without echoing it. */ }
    fail(400, 'Expected a JSON object.');
  }
  if (type === 'application/x-www-form-urlencoded') {
    const values = {};
    for (const [key, value] of new URLSearchParams(raw)) (values[key.replace(/\[\]$/, '')] ??= []).push(value);
    return values;
  }
  fail(415, 'Send text as JSON or URL-encoded form data. Media uploads are not supported yet.');
}

async function owner(request, env) {
  if (!env.PUBLISHING_ACCESS_TEAM || !env.PUBLISHING_ACCESS_AUD || !env.PUBLISHING_OWNER_EMAIL) fail(503, 'Browser login is not configured.');
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.PUBLISHING_ACCESS_TEAM)) fail(503, 'Browser login is not configured.');
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) fail(401, 'Sign in through Cloudflare Access to review your drafts.');
  try {
    const issuer = `https://${env.PUBLISHING_ACCESS_TEAM}`;
    const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    const { payload: claims } = await jwtVerify(token, keys, { issuer, audience: env.PUBLISHING_ACCESS_AUD, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'email'] });
    if (typeof claims.email !== 'string' || claims.email.toLowerCase() !== env.PUBLISHING_OWNER_EMAIL.toLowerCase()) fail(403, 'This writing desk belongs to another account.');
  } catch (error) {
    if (error.status === 403) throw error;
    fail(401, 'Your browser login could not be verified. Sign in again.');
  }
}

async function nativeToken(request, data, db) {
  const token = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1] || first(data.access_token);
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) fail(401, 'Connect your writing app again.');
  const stored = await db.prepare('SELECT * FROM tokens WHERE hash = ? AND expires_at > ?').bind(await digest(token), seconds()).first();
  if (!stored) fail(401, 'The app token expired or was revoked. Connect again.');
  return stored;
}

function publishEnabled(env) {
  return env.PUBLISHING_ALLOW_PUBLISH === 'true' && Boolean(env.PUBLISHING_GITHUB_TOKEN)
    && (!env.CF_PAGES_BRANCH || env.CF_PAGES_BRANCH === (env.PUBLISHING_GITHUB_BRANCH || 'develop'));
}

const postFilename = name => typeof name === 'string' && /^[a-z0-9]+(?:[-.][a-z0-9]+)*\.md$/.test(name) && name !== 'index.md' && name.length <= 150;

function github(env) {
  const repository = env.PUBLISHING_GITHUB_REPOSITORY || 'hugomd/blog';
  const branch = env.PUBLISHING_GITHUB_BRANCH || 'develop';
  if (!env.PUBLISHING_GITHUB_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(repository)) fail(503, 'GitHub access is not configured.');
  const headers = { Authorization: `Bearer ${env.PUBLISHING_GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'hugomd-blog-publishing' };
  return { repository, branch, headers, endpoint: `https://api.github.com/repos/${repository}/contents/content/post` };
}

async function githubPost(api, filename) {
  const result = await fetch(`${api.endpoint}/${filename}?ref=${encodeURIComponent(api.branch)}`, { headers: api.headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  if (result.status === 404) fail(404, 'This post no longer exists on GitHub.');
  if (!result.ok) fail(502, 'GitHub could not load this post. Try again shortly.');
  const data = await result.json();
  if (data.type !== 'file' || data.encoding !== 'base64' || typeof data.content !== 'string' || !/^[a-f0-9]{40}$/.test(data.sha)) fail(502, 'GitHub did not return a supported post file.');
  if (data.size > LIMIT || data.content.length > LIMIT * 1.5) fail(413, 'Post files must be smaller than 256 KiB.');
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(data.content.replace(/\s/g, '')), c => c.charCodeAt(0))); }
  catch { fail(400, 'This post is not valid UTF-8 text.'); }
  return { source, sha: data.sha };
}

function draftInput(data, previous) {
  const body = first(data.body);
  return {
    title: first(data.title) || '', slug: first(data.slug) || '', date: first(data.date) || '',
    description: first(data.description) || '',
    body: typeof body === 'string' && previous && body.replaceAll('\r\n', '\n') === previous.body.replaceAll('\r\n', '\n') ? previous.body : body || '',
    tags: (first(data.tags) || '').split(/\r?\n/).map(tag => tag.trim()).filter(Boolean),
    cover: first(data.cover) || '', toc: first(data.toc) === 'true',
  };
}

async function publish(row, env, db, source) {
  if (!publishEnabled(env)) fail(503, 'GitHub publishing is disabled in this environment.');
  if (row.status === 'published') return;
  const { repository, branch, headers, endpoint: directory } = github(env);
  if (source && (source.repository !== repository || source.branch !== branch || !postFilename(source.path.slice('content/post/'.length)) || !source.path.startsWith('content/post/'))) fail(409, 'This revision belongs to a different repository or branch. No file was changed.');
  const draft = JSON.parse(row.content);
  const file = source ? serializeRevision(draft, source.source, source.path.split('/').at(-1)) : serializePost(draft);
  if (row.status === 'draft') {
    const locked = await db.prepare("UPDATE drafts SET status = 'publishing' WHERE id = ? AND version = ? AND status = 'draft' RETURNING id").bind(row.id, row.version).first();
    if (!locked) fail(409, 'This draft changed in another tab. Reload before publishing.');
  }
  const path = source ? source.path : `content/post/${draft.slug}.md`;
  const endpoint = `${directory}/${path.split('/').at(-1)}`;
  const expected = b64(encoder.encode(file));
  async function conflict() {
    const unlocked = await db.prepare("UPDATE drafts SET status = 'draft' WHERE id = ? AND version = ? AND status = 'publishing' RETURNING id").bind(row.id, row.version).first();
    if (!unlocked) fail(409, 'This draft changed in another tab. Reload to check its publication status.');
    fail(409, source ? 'This post changed or was deleted on GitHub since you opened it. Your revision is saved privately. Compare it with GitHub before updating; no newer work was overwritten.' : 'That filename already exists on GitHub with different content. Choose a different slug; no file was overwritten.');
  }
  async function existing() {
    const result = await fetch(`${endpoint}?ref=${encodeURIComponent(branch)}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (result.status === 404) { if (source) await conflict(); return false; }
    if (!result.ok) fail(502, 'GitHub could not confirm this post. Your draft is saved; retry publication.');
    const data = await result.json();
    if (data.type === 'file' && data.encoding === 'base64' && data.content?.replace(/\s/g, '') === expected) return true;
    if (source && data.type === 'file' && data.encoding === 'base64' && data.sha === source.sha) return false;
    await conflict();
  }
  if (!await existing()) {
    const created = await fetch(endpoint, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ message: `${source ? 'Update' : 'Publish'}: ${draft.title}`, content: expected, branch, ...(source ? { sha: source.sha } : {}) }) });
    if (created.status !== (source ? 200 : 201)) {
      // Only imported revisions send their immutable baseline SHA. A racing
      // retry is successful only if GitHub now contains the exact target file.
      if (![409, 422].includes(created.status) || !await existing()) fail(502, 'GitHub did not confirm publication. Your draft is frozen safely; retry to check for the commit.');
    }
  }
  const githubURL = `https://github.com/${repository}/blob/${encodeURIComponent(branch)}/${path}`;
  const completed = await db.prepare("UPDATE drafts SET status = 'published', github_url = ?, updated_at = ? WHERE id = ? AND version = ? AND status = 'publishing' RETURNING id").bind(githubURL, new Date().toISOString(), row.id, row.version).first();
  if (!completed) fail(409, 'This draft changed in another tab. Reload to check its publication status.');
}

export function createPublishingHandler({ authorizeOwner = owner, captureDraft } = {}) {
return async function onRequest({ request, env }) {
  let base = PREFIX;
  let admin = false;
  try {
    const configured = new URL(env.PUBLISHING_ORIGIN);
    if (configured.protocol !== 'https:' || configured.pathname !== '/' || configured.search || configured.hash || configured.username || configured.password) fail(503, 'Publishing origin is not configured.');
    const url = new URL(request.url);
    if (url.origin !== configured.origin) fail(404, 'Publishing is not available on this hostname.');
    base = `${configured.origin}${PREFIX}`;
    const identity = `${base}/`;
    const path = url.pathname.slice(PREFIX.length) || '/';
    if (!url.pathname.startsWith(`${PREFIX}/`) && url.pathname !== PREFIX) fail(404, 'Not found.');
    admin = path === '/admin' || path.startsWith('/admin/');
    const db = env.PUBLISHING;
    if (!db) fail(503, 'The publishing database is not configured.');
    const Link = `<${base}/micropub>; rel="micropub", <${base}/auth>; rel="authorization_endpoint", <${base}/token>; rel="token_endpoint", <${base}/metadata>; rel="indieauth-metadata"`;
    const html = (title, body, status = 200) => response(status, page(title, body, base), 'text/html', {
      Link,
      // The submitting page's form-action also governs the POST's redirect.
      // Only app approval may leave this origin, and only for the fixed callback.
      ...(path === '/admin/authorize' ? { 'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${CALLBACK}; base-uri 'none'; frame-ancestors 'none'` } : {}),
    });
    if (request.method === 'HEAD') {
      const result = await onRequest({ request: new Request(request.url, { headers: request.headers }), env });
      return new Response(null, { status: result.status, headers: result.headers });
    }
    if (admin) {
      await authorizeOwner(request, env);
      if (request.method === 'POST' && request.headers.get('Origin') !== configured.origin) fail(403, 'Submit changes from this writing desk, not another website.');
    }
    if (path === '/metadata' && request.method === 'GET') return response(200, {
      issuer: identity, authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['create'], authorization_response_iss_parameter_supported: true,
    });
    // iA Writer cannot pass Cloudflare Access, so this URL stays public but
    // carries only machine-readable discovery. Instructions live in the desk.
    if (path === '/' && request.method === 'GET') return response(200, discovery(base), 'text/html', { Link });
    if (path === '/auth' && request.method === 'GET') {
      const params = url.searchParams;
      if (params.get('client_id') !== CLIENT || params.get('redirect_uri') !== CALLBACK || params.get('response_type') !== 'code'
        || !params.get('state') || params.get('state').length > 2048 || !params.get('scope')?.split(' ').includes('create')
        || (params.has('me') && params.get('me') !== identity)) fail(400, 'Start the connection from iA Writer using this publishing website URL.');
      const challenge = params.get('code_challenge') || '';
      const method = params.get('code_challenge_method') || '';
      if ((challenge && (method !== 'S256' || !/^[\w-]{43}$/.test(challenge))) || (!challenge && method)) fail(400, 'Unsupported PKCE challenge.');
      // Cloudflare supplies this header at the edge. Never fall back to a
      // caller-controlled forwarded address or store the raw IP in D1.
      const ip = request.headers.get('CF-Connecting-IP');
      if (!ip || ip.length > 45 || !/^[a-f0-9:.]+$/i.test(ip)) fail(503, 'Connection admission requires a Cloudflare client address.');
      const now = seconds();
      await db.prepare('DELETE FROM auth_admissions WHERE expires_at <= ?').bind(now).run();
      const admitted = await db.prepare(`INSERT INTO auth_admissions (client_hash, attempts, expires_at) VALUES (?, 1, ?)
        ON CONFLICT(client_hash) DO UPDATE SET
          attempts = CASE WHEN expires_at <= ? THEN 1 ELSE attempts + 1 END,
          expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
        WHERE expires_at <= ? OR attempts < 5 RETURNING client_hash`)
        .bind(await digest(`${CLIENT}\n${ip}`), now + 300, now, now, now).first();
      if (!admitted) fail(429, 'Too many connection attempts from this address. Try again in five minutes.');
      const id = random();
      await db.prepare('DELETE FROM auth_requests WHERE expires_at <= ?').bind(now).run();
      const inserted = await db.prepare('INSERT INTO auth_requests (id, state, client_id, redirect_uri, challenge, challenge_method, expires_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM auth_requests) < 100 RETURNING id')
        .bind(await digest(id), params.get('state'), CLIENT, CALLBACK, challenge, method, now + 300).first();
      if (!inserted) fail(429, 'Too many pending connections. Try again in five minutes.');
      return redirect(`${base}/admin/authorize?request=${id}`);
    }
    if (path === '/token' && request.method === 'POST') {
      const data = await payload(request);
      const code = first(data.code);
      if (code) {
        if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code) || first(data.grant_type) !== 'authorization_code') fail(400, 'Invalid authorization grant.');
        const hash = await digest(code);
        const grant = await db.prepare('SELECT * FROM auth_codes WHERE hash = ? AND expires_at > ?').bind(hash, seconds()).first();
        if (!grant || first(data.client_id) !== grant.client_id || first(data.redirect_uri) !== grant.redirect_uri) fail(400, 'Invalid authorization grant.');
        const verifier = first(data.code_verifier);
        if (grant.challenge && (typeof verifier !== 'string' || !/^[\w.~-]{43,128}$/.test(verifier) || b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier)))) !== grant.challenge)) fail(400, 'Invalid PKCE verifier.');
        const consumed = await db.prepare('DELETE FROM auth_codes WHERE hash = ? AND expires_at > ? RETURNING hash').bind(hash, seconds()).first();
        if (!consumed) fail(400, 'This authorization code was already used or expired.');
        const token = random();
        const lifetime = 90 * 24 * 60 * 60;
        await db.prepare('DELETE FROM tokens WHERE expires_at <= ?').bind(seconds()).run();
        await db.prepare('INSERT INTO tokens (hash, client_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await digest(token), grant.client_id, seconds(), seconds() + lifetime).run();
        return response(200, { access_token: token, token_type: 'Bearer', me: identity, scope: 'create', expires_in: lifetime });
      }
      const stored = await nativeToken(request, data, db);
      return response(200, { me: identity, client_id: stored.client_id, scope: 'create', expires_in: stored.expires_at - seconds() });
    }
    if (path === '/token' && request.method === 'GET') {
      const stored = await nativeToken(request, {}, db);
      return response(200, { me: identity, client_id: stored.client_id, scope: 'create', expires_in: stored.expires_at - seconds() });
    }
    if (path === '/micropub' && ['GET', 'POST'].includes(request.method)) {
      const data = request.method === 'POST' ? await payload(request) : {};
      await nativeToken(request, data, db);
      const query = url.searchParams.get('q') || first(data.q);
      if (query === 'config') return response(200, { 'syndicate-to': [], 'post-types': [{ type: 'article', name: 'Private Markdown draft', properties: ['name', 'content', 'category'] }] });
      if (query === 'syndicate-to') return response(200, { 'syndicate-to': [] });
      if (request.method !== 'POST' || query || data.action) fail(400, 'This endpoint accepts new drafts only, not updates or deletes.');
      const props = data.properties || data;
      if (!record(props)) fail(400, 'Expected post properties.');
      const allowed = ['name', 'content', 'category', 'post-status', 'h', 'type', 'access_token'];
      if (Object.keys(props).some(key => !allowed.includes(key))) fail(400, 'Unsupported post property. Send a text-only draft.');
      if (first(props['post-status']) && first(props['post-status']) !== 'draft') fail(400, 'Posts must be submitted as drafts for browser review.');
      let content = first(props.content);
      if (record(content)) {
        if (typeof content.value !== 'string' || content.html !== undefined) fail(415, 'Send Markdown, not an HTML-only post.');
        content = content.value;
      }
      const id = random();
      const source = { title: first(props.name) || '', content, categories: props.category === undefined ? [] : Array.isArray(props.category) ? props.category : [props.category] };
      const draft = normalizeDraft(source, new Date().toISOString(), id.slice(0, 12));
      const hash = await digest(JSON.stringify(source));
      const now = new Date().toISOString();
      await db.prepare('INSERT INTO drafts (id, source_hash, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(source_hash) DO NOTHING').bind(id, hash, JSON.stringify(draft), now, now).run();
      const saved = await db.prepare('SELECT * FROM drafts WHERE source_hash = ?').bind(hash).first();
      const location = captureDraft ? await captureDraft(saved) : `${base}/admin/drafts/${saved.id}`;
      return response(201, null, 'application/json', { Location: location });
    }
    if (path === '/admin/authorize' && ['GET', 'POST'].includes(request.method)) {
      const data = request.method === 'POST' ? await payload(request) : {};
      const id = request.method === 'GET' ? url.searchParams.get('request') : first(data.request);
      if (!/^[a-f0-9]{64}$/.test(id || '')) fail(400, 'Invalid connection request. Start again in iA Writer.');
      const hash = await digest(id);
      const pending = await db.prepare('SELECT * FROM auth_requests WHERE id = ? AND expires_at > ?').bind(hash, seconds()).first();
      if (!pending) fail(400, 'This connection expired. Start again in iA Writer.');
      if (request.method === 'GET') return html('Connect iA Writer', `<p class="eyebrow">App connection</p><h1>Let iA Writer send drafts.</h1><p>It can create private drafts here. It cannot read drafts or publish to GitHub.</p><p>App: <code>${CLIENT}</code><br>Return address: <code>${CALLBACK}</code></p><form method="post" action="${base}/admin/authorize"><input type="hidden" name="request" value="${id}"><button class="primary">Connect and return to iA Writer</button></form>`);
      const consumed = await db.prepare('DELETE FROM auth_requests WHERE id = ? AND expires_at > ? RETURNING id').bind(hash, seconds()).first();
      if (!consumed) fail(400, 'This connection was already approved or expired.');
      const code = random();
      await db.prepare('DELETE FROM auth_codes WHERE expires_at <= ?').bind(seconds()).run();
      await db.prepare('INSERT INTO auth_codes (hash, client_id, redirect_uri, challenge, challenge_method, expires_at) VALUES (?, ?, ?, ?, ?, ?)').bind(await digest(code), pending.client_id, pending.redirect_uri, pending.challenge, pending.challenge_method, seconds() + 60).run();
      const callback = new URL(pending.redirect_uri);
      callback.searchParams.set('code', code); callback.searchParams.set('state', pending.state); callback.searchParams.set('iss', identity);
      return response(303, null, 'text/plain', { Location: callback.href, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" });
    }
    if (path === '/admin/posts' && request.method === 'GET') {
      const api = github(env);
      const result = await fetch(`${api.endpoint}?ref=${encodeURIComponent(api.branch)}`, { headers: api.headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
      if (!result.ok) fail(502, 'GitHub could not list your existing posts. Your private drafts are still available from the desk.');
      const entries = await result.json();
      if (!Array.isArray(entries) || entries.length >= 1000) fail(502, 'GitHub could not return the complete post directory.');
      const files = entries.filter(entry => entry.type === 'file' && postFilename(entry.name));
      const posts = files.map(entry => ({ filename: entry.name, title: entry.name, date: null, tags: [], draft: null }));
      const readable = posts.filter((_, index) => !(files[index].size > LIMIT));
      const [owner, name] = api.repository.split('/');
      // Batch known filenames instead of making one GitHub subrequest per post.
      for (let offset = 0; offset < readable.length; offset += 40) {
        const batch = readable.slice(offset, offset + 40);
        const query = `query($owner: String!, $name: String!${batch.map((_, i) => `, $path${i}: String!`).join('')}) { repository(owner: $owner, name: $name) { ${batch.map((_, i) => `post${i}: object(expression: $path${i}) { ... on Blob { text byteSize } }`).join(' ')} } }`;
        const metadata = await fetch('https://api.github.com/graphql', {
          method: 'POST', headers: { ...api.headers, 'Content-Type': 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ query, variables: { owner, name, ...Object.fromEntries(batch.map((post, i) => [`path${i}`, `${api.branch}:content/post/${post.filename}`])) } }),
        });
        if (!metadata.ok) fail(502, 'GitHub could not load post metadata. Try again shortly.');
        const data = await metadata.json();
        if (!data.data?.repository) fail(502, 'GitHub could not load post metadata. Try again shortly.');
        for (const [i, post] of batch.entries()) {
          const blob = data.data.repository[`post${i}`];
          if (!blob || typeof blob.text !== 'string' || blob.byteSize > LIMIT) continue;
          try { Object.assign(post, readPostMetadata(blob.text)); }
          catch (error) { if (error.status !== 400) throw error; }
        }
      }
      posts.sort((a, b) => ((b.date ? Date.parse(b.date) : -Infinity) - (a.date ? Date.parse(a.date) : -Infinity)) || a.filename.localeCompare(b.filename));
      return html('Existing posts', postsPage(posts, base, (url.searchParams.get('q') || '').slice(0, 150)));
    }
    const post = path.match(/^\/admin\/posts\/([^/]+)$/);
    if (post && request.method === 'POST') {
      const filename = post[1];
      if (!postFilename(filename)) fail(400, 'Choose a Markdown post from the existing-posts list.');
      const data = await payload(request);
      const from = first(data.from);
      if (from !== undefined && (typeof from !== 'string' || !/^[a-f0-9]{64}$/.test(from))) fail(400, 'Open the latest version from your saved revision.');
      const api = github(env);
      const filePath = `content/post/${filename}`;
      const previous = await db.prepare('SELECT drafts.id, drafts.status FROM drafts JOIN post_sources ON drafts.id = post_sources.draft_id WHERE repository = ? AND branch = ? AND path = ? ORDER BY drafts.rowid DESC LIMIT 1').bind(api.repository, api.branch, filePath).first();
      if (previous && previous.status !== 'published' && (from !== previous.id || previous.status === 'publishing')) return redirect(`${base}/admin/drafts/${previous.id}`);
      const { source, sha } = await githubPost(api, filename);
      const content = readPost(source, filename);
      const id = await digest(JSON.stringify([api.repository, api.branch, filePath, sha, previous?.id || '']));
      const now = new Date().toISOString();
      // Import the draft and its immutable baseline together, including racing opens.
      await db.batch([
        db.prepare('INSERT INTO drafts (id, source_hash, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').bind(id, `revision:${id}`, JSON.stringify(content), now, now),
        db.prepare('INSERT INTO post_sources (draft_id, repository, branch, path, sha, source) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(draft_id) DO NOTHING').bind(id, api.repository, api.branch, filePath, sha, source),
      ]);
      return redirect(`${base}/admin/drafts/${id}`);
    }
    if (path === '/admin/new' && ['GET', 'POST'].includes(request.method)) {
      if (request.method === 'GET') {
        const content = { title: '', body: '', slug: '', date: new Date().toISOString(), description: '', tags: [], cover: '', toc: false };
        return html('New post', draftPage({ id: random(), isNew: true, content: JSON.stringify(content) }, base, publishEnabled(env)));
      }
      const data = await payload(request);
      const id = first(data.id);
      if (!/^[a-f0-9]{64}$/.test(id || '')) fail(400, 'Open a new post from the writing desk before saving.');
      // A repeated submission reopens the first saved version; it never creates
      // a second draft or publishes newer edits from an old browser form.
      const existing = await db.prepare('SELECT * FROM drafts WHERE id = ?').bind(id).first();
      if (existing) return redirect(`${base}/admin/drafts/${id}`);
      const input = draftInput(data);
      let draft;
      const intent = first(data.intent);
      try {
        if (!['save', 'publish'].includes(intent)) fail(400, 'Choose Save draft or Publish to blog.');
        if (!input.slug) input.slug = slugFromTitle(input.title) || id.slice(0, 12);
        draft = validateDraft(input);
      } catch (error) {
        if (error.status !== 400) throw error;
        return html('Correct post details', draftPage({ id, isNew: true, content: JSON.stringify(input), error: error.message }, base, publishEnabled(env)), 400);
      }
      if (intent === 'publish' && !publishEnabled(env)) {
        return html('Publishing disabled', draftPage({ id, isNew: true, content: JSON.stringify(input), error: 'Publishing is disabled. Choose Save draft to keep these words privately.' }, base, false), 503);
      }
      const now = new Date().toISOString();
      const row = await db.prepare('INSERT INTO drafts (id, source_hash, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING *')
        .bind(id, `browser:${id}`, JSON.stringify(draft), now, now).first();
      if (row && intent === 'publish') await publish(row, env, db);
      return redirect(`${base}/admin/drafts/${id}${row && intent === 'save' ? '?saved=1' : ''}`);
    }
    if (['/admin', '/admin/'].includes(path) && request.method === 'GET') {
      const { results: drafts } = await db.prepare('SELECT * FROM drafts ORDER BY updated_at DESC LIMIT 100').all();
      const { results: tokens } = await db.prepare('SELECT * FROM tokens WHERE expires_at > ? ORDER BY created_at DESC').bind(seconds()).all();
      const status = url.searchParams.get('status');
      const filter = ['draft', 'publishing', 'published'].includes(status) ? status : 'all';
      return html('Your writing desk', deskPage(drafts, tokens, base, filter, publishEnabled(env), url.searchParams.get('deleted') === '1'));
    }
    const revoke = path.match(/^\/admin\/tokens\/([a-f0-9]{64})\/revoke$/);
    if (revoke && request.method === 'POST') {
      await db.prepare('DELETE FROM tokens WHERE hash = ?').bind(revoke[1]).run();
      return redirect(`${base}/admin/`);
    }
    const match = path.match(/^\/admin\/drafts\/([a-f0-9]{64})(\/publish|\/delete)?$/);
    if (match && ['GET', 'POST'].includes(request.method)) {
      let row = await db.prepare('SELECT * FROM drafts WHERE id = ?').bind(match[1]).first();
      if (!row) fail(404, 'Draft not found.');
      const source = await db.prepare('SELECT * FROM post_sources WHERE draft_id = ?').bind(row.id).first();
      const render = (details, status = 200) => html('Review draft', draftPage({ ...details, source }, base, publishEnabled(env)), status);
      if (match[2] === '/delete') {
        if (row.status !== 'draft') fail(409, 'Only private drafts can be deleted. Confirm any pending publication first; published posts cannot be deleted here.');
        if (request.method === 'GET') return render({ ...row, confirmDelete: true });
        const data = await payload(request);
        const version = Number(first(data.version));
        if (!Number.isSafeInteger(version) || version !== row.version) fail(409, 'This draft changed in another tab. Review it again before deleting.');
        if (first(data.confirm) !== 'delete') fail(400, 'Confirm deletion from the draft’s confirmation page.');
        // Remove the private baseline and draft atomically. Both statements
        // check the version and state so a racing save/publication wins safely.
        const results = await db.batch([
          db.prepare("DELETE FROM post_sources WHERE draft_id = ? AND EXISTS (SELECT 1 FROM drafts WHERE id = ? AND version = ? AND status = 'draft')").bind(row.id, row.id, version),
          db.prepare("DELETE FROM drafts WHERE id = ? AND version = ? AND status = 'draft'").bind(row.id, version),
        ]);
        if (!results[1].meta.changes) fail(409, 'This draft changed in another tab. Review it again before deleting.');
        return redirect(`${base}/admin/?deleted=1`);
      }
      if (request.method === 'GET' && !match[2]) {
        let postFile, postError;
        try { postFile = source ? serializeRevision(JSON.parse(row.content), source.source, source.path.split('/').at(-1)) : serializePost(JSON.parse(row.content)); } catch (error) {
          if (error.status !== 400) throw error;
          postError = `Correct the post details before publication: ${error.message}`;
        }
        return render({ ...row, postFile, postError, saved: url.searchParams.get('saved') === '1' });
      }
      if (request.method === 'POST') {
        const data = await payload(request);
        const version = Number(first(data.version));
        if (!Number.isSafeInteger(version) || version !== row.version) fail(409, 'This draft changed in another tab. Reload before saving.');
        if (!match[2]) {
          if (row.status !== 'draft') fail(409, 'This draft is frozen or already published. Reload to check its status.');
          const intent = first(data.intent);
          if (!['save', 'publish'].includes(intent)) fail(400, 'Choose Save draft or Publish to blog.');
          if (intent === 'publish' && !publishEnabled(env)) fail(503, 'GitHub publishing is disabled in this environment.');
          const input = draftInput(data, JSON.parse(row.content));
          let draft;
          try {
            draft = source ? readPost(serializeRevision(input, source.source, source.path.split('/').at(-1)), source.path.split('/').at(-1)) : validateDraft(input);
          } catch (error) {
            if (error.status !== 400) throw error;
            return render({ ...row, content: JSON.stringify(input), error: error.message, postError: 'Save valid details to regenerate the post file.' }, 400);
          }
          const saved = await db.prepare("UPDATE drafts SET content = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND status = 'draft' RETURNING *").bind(JSON.stringify(draft), new Date().toISOString(), row.id, version).first();
          if (!saved) fail(409, 'This draft changed in another tab. Reload before saving.');
          row = saved;
          if (intent === 'save') return redirect(`${base}/admin/drafts/${row.id}?saved=1`);
        }
        try { await publish(row, env, db, source); } catch (error) {
          if (!source || error.status !== 409) throw error;
          return render({ ...await db.prepare('SELECT * FROM drafts WHERE id = ?').bind(row.id).first(), conflict: error.message }, 409);
        }
        return redirect(`${base}/admin/drafts/${row.id}`);
      }
    }
    fail(404, 'Not found.');
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 503;
    const message = error.status ? error.message : 'The writing desk could not finish this request. If you were publishing, reopen the draft and retry to check GitHub before making any changes.';
    if (!error.status) console.error(JSON.stringify({ component: 'publishing', status, message: 'Request failed; credentials and draft content omitted.' }));
    if (admin) return response(status, page('Could not finish', `<p class="eyebrow">Writing desk</p><h1>Let’s keep your words safe.</h1><div class="notice error" role="alert">${escape(message)}</div><p><a href="${base}/admin/">Return to your drafts</a></p>`, base), 'text/html');
    return response(status, { error: status === 401 ? 'unauthorized' : 'invalid_request', error_description: message }, 'application/json', status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {});
  }
};
}

export const onRequest = createPublishingHandler();
