import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { parse } from 'yaml';
import { onRequest, createPublishingHandler } from './handler.mjs';

const ORIGIN = 'https://blog.example';
const BASE = `${ORIGIN}/publishing`;
const CLIENT = 'https://ia.net/writer';
const CALLBACK = `${CLIENT}/indieauth/redirect`;
const TEAM = 'writing-test.cloudflareaccess.com';
const TOKEN = 'b'.repeat(64);
const BODY = '# Café ☕\n\nA **bold** thought.\n\n{{< sidenote "An aside" 1 >}}Keep $& unchanged.{{< /sidenote >}}\n\n```js\nconst x = 3;\n```\n';
const ARCHIVE_HEADER = '---\r\n# Original settings\r\ntitle: An existing post\r\ndate: 2020-02-03T04:05:06+11:00\r\naliases: ["old-address"]\r\nsequence: 9\r\nuseRelativeCover: true\r\ndraft: true\r\n---\r\n';
const ARCHIVE = ARCHIVE_HEADER + BODY.replaceAll('\n', '\r\n');
const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256', use: 'sig' };
const hash = text => createHash('sha256').update(text).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const jwt = (claims = {}) => new SignJWT({ email: 'owner@example.com', ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setSubject('owner-id').setIssuer(`https://${TEAM}`).setAudience('writing-audience').setExpirationTime(now() + 300).sign(privateKey);

// Execute the production SQL in SQLite, including RETURNING and conditional writes.
// This adapter mirrors only D1's documented prepared-statement surface.
function database(sqlite) {
  return { async batch(statements) {
    sqlite.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  }, prepare(sql) {
    let args = [];
    return { bind(...values) { args = values; return this; },
      async first() { return sqlite.prepare(sql).get(...args) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      run() { return { success: true, meta: sqlite.prepare(sql).run(...args) }; },
    };
  } };
}

async function fixture(t, handler = onRequest) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  t.after(() => sqlite.close());
  sqlite.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?)').run(hash(TOKEN), CLIENT, now(), now() + 3600);
  const env = { PUBLISHING: database(sqlite), PUBLISHING_ORIGIN: ORIGIN, PUBLISHING_ACCESS_TEAM: TEAM, PUBLISHING_ACCESS_AUD: 'writing-audience', PUBLISHING_OWNER_EMAIL: 'owner@example.com', PUBLISHING_ALLOW_PUBLISH: 'true', PUBLISHING_GITHUB_TOKEN: 'fixture-not-a-real-token', CF_PAGES_BRANCH: 'develop' };
  const access = await jwt();
  const f = { env, sqlite, files: new Map(), commits: 0, failAfterWrite: false };
  const fileSHA = content => {
    const bytes = Buffer.from(content, 'base64');
    return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  };
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input);
    if (url.origin === `https://${TEAM}` && url.pathname === '/cdn-cgi/access/certs') return Response.json({ keys: [jwk] });
    assert.equal(url.origin, 'https://api.github.com', 'Tests never contact a real external service');
    assert.equal(init.headers.Authorization, 'Bearer fixture-not-a-real-token');
    if (url.pathname === '/graphql') {
      const { variables } = JSON.parse(init.body);
      const repository = {};
      for (const [key, expression] of Object.entries(variables).filter(([key]) => key.startsWith('path'))) {
        assert.ok(expression.startsWith('develop:content/post/'));
        const content = f.files.get(expression.slice('develop:'.length));
        repository[`post${key.slice(4)}`] = content ? { text: Buffer.from(content, 'base64').toString(), byteSize: Buffer.from(content, 'base64').length } : null;
      }
      return Response.json({ data: { repository } });
    }
    const path = url.pathname.split('/contents/')[1];
    if (init.method === 'PUT') {
      const data = JSON.parse(init.body);
      assert.equal(data.branch, 'develop');
      if (f.beforeWrite) await f.beforeWrite(path, data);
      const updating = data.sha !== undefined;
      if (updating && (!f.files.has(path) || data.sha !== fileSHA(f.files.get(path)))) return Response.json({}, { status: 409 });
      if (!updating && f.files.has(path)) return Response.json({}, { status: 422 });
      f.files.set(path, data.content); f.commits++;
      if (f.failAfterWrite) throw new Error('simulated connection lost after commit');
      return Response.json({}, { status: updating ? 200 : 201 });
    }
    assert.equal(url.searchParams.get('ref'), 'develop');
    if (f.readGitHub) return f.readGitHub(path);
    if (path === 'content/post') return Response.json([...f.files.keys()].map(path => ({ type: 'file', name: path.split('/').at(-1) })));
    if (!f.files.has(path)) return Response.json({}, { status: 404 });
    return Response.json({ type: 'file', encoding: 'base64', content: f.files.get(path), sha: fileSHA(f.files.get(path)), size: Buffer.from(f.files.get(path), 'base64').length });
  });
  f.call = (path = '/', { owner = false, native = false, headers = {}, body, ...options } = {}) => handler({ env, request: new Request(`${BASE}${path}`, { ...options, body, headers: { 'CF-Connecting-IP': '192.0.2.1', ...(owner ? { 'Cf-Access-Jwt-Assertion': access } : {}), ...(native ? { Authorization: `Bearer ${TOKEN}` } : {}), ...headers } }) });
  f.form = (path, values, options = {}) => f.call(path, { owner: true, method: 'POST', body: new URLSearchParams(values), headers: { Origin: ORIGIN }, ...options });
  f.capture = (content = BODY) => f.call('/micropub', { native: true, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: ['h-entry'], properties: { name: ['From the train'], content: [content], 'post-status': ['draft'] } }) });
  f.row = id => sqlite.prepare('SELECT * FROM drafts WHERE id = ?').get(id);
  f.create = async (content = BODY) => {
    const received = await f.capture(content); assert.equal(received.status, 201);
    const path = new URL(received.headers.get('Location')).pathname.slice('/publishing'.length);
    return { path, id: path.split('/').at(-1), response: received };
  };
  f.fields = (id, extra = {}) => {
    const row = f.row(id); const draft = JSON.parse(row.content);
    return { ...draft, tags: draft.tags.join('\n'), toc: draft.toc ? 'true' : '', version: row.version, intent: 'save', ...extra };
  };
  f.compose = async (extra = {}) => {
    const result = await f.call('/admin/new', { owner: true });
    assert.equal(result.status, 200);
    const html = await result.text();
    return { id: html.match(/name="id" value="([a-f0-9]{64})"/)[1], title: 'Café by the river', body: BODY, slug: '', date: '2026-01-02T10:30:00+11:00', intent: 'save', ...extra };
  };
  f.openPost = async (filename = 'existing.fr.md', source = ARCHIVE) => {
    f.files.set(`content/post/${filename}`, Buffer.from(source).toString('base64'));
    const result = await f.form(`/admin/posts/${filename}`, {});
    assert.equal(result.status, 303, await result.text());
    const path = new URL(result.headers.get('Location')).pathname.slice('/publishing'.length);
    return { path, id: path.split('/').at(-1) };
  };
  return f;
}

test('public discovery uses absolute canonical URLs and exposes no private data', async t => {
  const f = await fixture(t);
  const received = await f.call('/');
  const html = await received.text();
  assert.ok(html.includes(`<link rel="micropub" href="${BASE}/micropub">`));
  assert.ok(received.headers.get('Link').includes(`<${BASE}/token>`));
  assert.equal(html.includes(TOKEN), false);
  // Connection instructions are only on the Access-protected desk.
  assert.equal(html.includes('iA Writer'), false);
  assert.match(html, /<body><\/body>/);
  assert.equal(received.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive');
  assert.ok((await (await f.call('/admin/', { owner: true })).text()).includes(`<pre>${BASE}/</pre>`));
  const head = await f.call('/', { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.match(received.headers.get('Cache-Control'), /no-store/);
  // no-referrer makes browser form POSTs send Origin: null, blocking owner saves.
  // Keep same-origin forms working without leaking draft URLs to other sites.
  assert.equal(received.headers.get('Referrer-Policy'), 'same-origin');
  assert.equal((await f.call('/micropub?q=config')).status, 401);
  assert.equal((await onRequest({ env: f.env, request: new Request('https://preview.example/publishing/') })).status, 404);
  delete f.env.PUBLISHING;
  assert.equal((await f.call('/')).status, 503);
});

test('draft pages require a verified Access signature, issuer, audience, lifetime and owner', async t => {
  const f = await fixture(t);
  const { path } = await f.create();
  assert.equal((await f.call(path)).status, 401);
  assert.equal((await f.call(path, { native: true })).status, 401);
  for (const claims of [{ email: 'intruder@example.com' }, { nbf: now() + 100 }]) {
    const result = await f.call(path, { headers: { 'Cf-Access-Jwt-Assertion': await jwt(claims) } });
    assert.ok([401, 403].includes(result.status));
    assert.equal((await result.text()).includes('Keep $&'), false);
  }
  for (const options of [{ iss: 'https://wrong.example' }, { aud: 'wrong' }, { exp: now() - 1 }]) {
    const token = await new SignJWT({ sub: 'owner', email: 'owner@example.com', iss: `https://${TEAM}`, aud: 'writing-audience', exp: now() + 300, ...options }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).sign(privateKey);
    assert.equal((await f.call(path, { headers: { 'Cf-Access-Jwt-Assertion': token } })).status, 401);
  }
  const forged = `${(await jwt()).split('.').slice(0, 2).join('.')}.${'a'.repeat(342)}`;
  assert.equal((await f.call(path, { headers: { 'Cf-Access-Jwt-Assertion': forged } })).status, 401);
  const review = await f.call(path, { owner: true });
  assert.equal(review.status, 200);
  assert.equal(review.headers.get('Content-Security-Policy').split(';').map(value => value.trim()).find(value => value.startsWith('form-action ')), "form-action 'self'");
});

test('IndieAuth binds approval, callback and PKCE; codes are one-use and tokens are hashed', async t => {
  const f = await fixture(t);
  const verifier = 'independent-verifier-'.repeat(3);
  const params = new URLSearchParams({ response_type: 'code', me: `${BASE}/`, client_id: CLIENT, redirect_uri: CALLBACK, state: 'opaque+state&roundtrip', scope: 'create draft', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const pending = await f.call(`/auth?${params}`); assert.equal(pending.status, 303);
  const approval = new URL(pending.headers.get('Location'));
  const id = approval.searchParams.get('request');
  assert.equal((await f.call(`/admin/authorize?request=${id}`)).status, 401);
  const consent = await f.call(`/admin/authorize?request=${id}`, { owner: true });
  assert.equal(consent.status, 200);
  // Browsers enforce the original form's policy across the callback redirect,
  // not just the policy on the POST response.
  assert.equal(consent.headers.get('Content-Security-Policy').split(';').map(value => value.trim()).find(value => value.startsWith('form-action ')), `form-action 'self' ${CALLBACK}`);
  assert.equal((await f.form('/admin/authorize', { request: id }, { headers: { Origin: 'https://evil.example' } })).status, 403);
  const allowed = await f.form('/admin/authorize', { request: id }); assert.equal(allowed.status, 303);
  assert.equal((await f.form('/admin/authorize', { request: id })).status, 400);
  const callback = new URL(allowed.headers.get('Location'));
  assert.equal(callback.origin + callback.pathname, CALLBACK);
  assert.equal(callback.searchParams.get('state'), params.get('state'));
  assert.equal(callback.searchParams.get('iss'), `${BASE}/`);
  const exchange = { grant_type: 'authorization_code', code: callback.searchParams.get('code'), client_id: CLIENT, redirect_uri: CALLBACK, code_verifier: verifier };
  const redeem = values => f.call('/token', { method: 'POST', body: new URLSearchParams(values) });
  assert.equal((await redeem({ ...exchange, redirect_uri: 'https://evil.example' })).status, 400);
  assert.equal((await redeem({ ...exchange, code_verifier: 'wrong' })).status, 400);
  const result = await redeem(exchange); assert.equal(result.status, 200);
  const credentials = await result.json();
  assert.equal(credentials.me, `${BASE}/`); assert.equal(credentials.scope, 'create');
  assert.match(credentials.access_token, /^[a-f0-9]{64}$/);
  assert.equal(f.sqlite.prepare('SELECT hash FROM tokens WHERE hash = ?').get(credentials.access_token), undefined);
  assert.ok(f.sqlite.prepare('SELECT hash FROM tokens WHERE hash = ?').get(hash(credentials.access_token)));
  assert.equal((await redeem(exchange)).status, 400);
  assert.equal((await f.call('/micropub?q=config', { headers: { Authorization: `Bearer ${credentials.access_token}` } })).status, 200);
  params.set('redirect_uri', 'https://evil.example/');
  assert.equal((await f.call(`/auth?${params}`)).status, 400);
});

test('legacy iA authorization works without PKCE, while expired connections and revoked tokens fail', async t => {
  const f = await fixture(t);
  const params = new URLSearchParams({ response_type: 'code', client_id: CLIENT, redirect_uri: CALLBACK, state: 'legacy', scope: 'create' });
  const pending = await f.call(`/auth?${params}`);
  const id = new URL(pending.headers.get('Location')).searchParams.get('request');
  const allowed = await f.form('/admin/authorize', { request: id });
  const code = new URL(allowed.headers.get('Location')).searchParams.get('code');
  assert.equal((await f.call('/token', { method: 'POST', body: new URLSearchParams({ code, grant_type: 'authorization_code', client_id: CLIENT, redirect_uri: CALLBACK }) })).status, 200);
  const expired = await f.call(`/auth?${params}`);
  f.sqlite.exec('UPDATE auth_requests SET expires_at = 0');
  assert.equal((await f.call(new URL(expired.headers.get('Location')).pathname.slice('/publishing'.length) + new URL(expired.headers.get('Location')).search, { owner: true })).status, 400);
  assert.equal((await f.form(`/admin/tokens/${hash(TOKEN)}/revoke`, {})).status, 303);
  assert.equal((await f.capture()).status, 401);
});

test('anonymous admission limits one IP atomically without starving another and expires cleanly', async t => {
  const f = await fixture(t);
  // Simulate the pre-admission schema with an existing token and draft.
  const { id } = await f.create();
  const existing = { ...f.row(id) };
  f.sqlite.exec('DROP TABLE auth_admissions');
  f.sqlite.exec(schema);
  f.sqlite.exec(schema);
  assert.deepEqual({ ...f.row(id) }, existing);
  assert.equal((await f.call('/token', { native: true })).status, 200);
  const params = new URLSearchParams({ response_type: 'code', client_id: CLIENT, redirect_uri: CALLBACK, state: 'pending', scope: 'create' });
  const connect = headers => f.call(`/auth?${params}`, { headers });
  const attempts = await Promise.all(Array.from({ length: 8 }, () => connect()));
  assert.equal(attempts.filter(result => result.status === 303).length, 5);
  assert.equal(attempts.filter(result => result.status === 429).length, 3);
  assert.equal((await connect({ 'CF-Connecting-IP': '192.0.2.2' })).status, 303);
  assert.equal((await connect({ 'CF-Connecting-IP': '', 'X-Forwarded-For': '192.0.2.3' })).status, 503);
  assert.equal((await connect({ 'X-Forwarded-For': '192.0.2.4' })).status, 429);
  const buckets = f.sqlite.prepare('SELECT * FROM auth_admissions').all();
  assert.equal(buckets.length, 2);
  for (const bucket of buckets) assert.match(bucket.client_hash, /^[a-f0-9]{64}$/);
  f.sqlite.exec('UPDATE auth_admissions SET expires_at = 0; UPDATE auth_requests SET expires_at = 0');
  assert.equal((await connect()).status, 303);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM auth_admissions').get().n, 1);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM auth_requests').get().n, 1);
  // Reapplying the schema to an already-populated database is the migration.
  f.sqlite.exec(schema);
  assert.equal((await connect()).status, 303);
});

test('anonymous admission retains the global pending-request backstop', async t => {
  const f = await fixture(t);
  const params = new URLSearchParams({ response_type: 'code', client_id: CLIENT, redirect_uri: CALLBACK, state: 'pending', scope: 'create' });
  for (let i = 0; i < 100; i++) {
    assert.equal((await f.call(`/auth?${params}`, { headers: { 'CF-Connecting-IP': `192.0.2.${i + 1}` } })).status, 303);
  }
  assert.equal((await f.call(`/auth?${params}`, { headers: { 'CF-Connecting-IP': '198.51.100.1' } })).status, 429);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM auth_requests').get().n, 100);
});

test('capture is private, preserves Markdown, and identical retries reopen rather than duplicate', async t => {
  const f = await fixture(t);
  const { path, id } = await f.create();
  assert.equal(JSON.parse(f.row(id).content).body, BODY);
  const repeat = await f.capture();
  assert.equal(new URL(repeat.headers.get('Location')).pathname, `/publishing${path}`);
  await f.create(`${BODY}\nRevision.`);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM drafts').get().n, 2);
  assert.equal(f.commits, 0);
  const malicious = await f.create('</textarea><script>alert(1)</script>');
  const html = await (await f.call(malicious.path, { owner: true })).text();
  assert.ok(html.includes('&lt;/textarea&gt;&lt;script&gt;'));
  assert.equal(html.includes('<script>'), false);
});

test('reserved bundle slugs cannot enter through capture, browser edits or legacy stored drafts', async t => {
  const f = await fixture(t);
  assert.equal((await f.capture('---\nslug: index\n---\nA bundle must not be created.')).status, 400);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM drafts').get().n, 0);
  const { id, path } = await f.create();
  assert.equal((await f.form(path, f.fields(id, { slug: 'index', intent: 'publish' }))).status, 400);
  assert.equal(f.row(id).version, 1);
  const legacy = { ...JSON.parse(f.row(id).content), slug: 'index' };
  f.sqlite.prepare('UPDATE drafts SET content = ? WHERE id = ?').run(JSON.stringify(legacy), id);
  assert.equal((await f.form(`${path}/publish`, { version: 1 })).status, 400);
  assert.equal(f.row(id).status, 'draft');
  assert.equal(f.commits, 0);
});

test('confirmed deletion removes only the selected private draft or revision, never its GitHub post', async t => {
  const f = await fixture(t);
  const keep = await f.create('A different draft to keep.');
  const plain = await f.create();
  const revision = await f.openPost();
  const original = f.files.get('content/post/existing.fr.md');
  f.env.PUBLISHING_ALLOW_PUBLISH = 'false';
  for (const { path, id } of [plain, revision]) {
    const editor = await (await f.call(path, { owner: true })).text();
    assert.ok(editor.includes(`href="${BASE}${path}/delete"`));
    const confirmation = await f.call(`${path}/delete`, { owner: true });
    assert.equal(confirmation.status, 200);
    assert.match(await confirmation.text(), /This cannot be undone/);
    assert.equal((await f.call(`${path}/delete`, { owner: true, method: 'HEAD' })).status, 200);
    assert.ok(f.row(id), 'GET and HEAD never delete a draft');
    const deleted = await f.form(`${path}/delete`, { version: f.row(id).version, confirm: 'delete' });
    assert.equal(deleted.status, 303, await deleted.text());
    assert.equal(deleted.headers.get('Location'), `${BASE}/admin/?deleted=1`);
    assert.equal((await f.call(path, { owner: true })).status, 404);
    assert.equal((await f.form(`${path}/delete`, { version: 1, confirm: 'delete' })).status, 404);
  }
  assert.ok(f.row(keep.id));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM post_sources').get().count, 0);
  assert.equal(f.files.get('content/post/existing.fr.md'), original);
  assert.equal(f.commits, 0);
  const desk = await (await f.call('/admin/?deleted=1', { owner: true })).text();
  assert.match(desk, /Draft deleted\. Nothing on GitHub was changed/);
  assert.ok(desk.includes(`${BASE}${keep.path}`));
  assert.equal(desk.includes(`${BASE}${plain.path}`), false);
});

test('draft deletion requires owner, same origin, confirmation and the current saved version', async t => {
  const f = await fixture(t);
  const { path, id } = await f.openPost();
  const deletion = `${path}/delete`;
  const values = { version: 1, confirm: 'delete' };
  assert.equal((await f.call(deletion)).status, 401);
  assert.equal((await f.form(deletion, values, { owner: false })).status, 401);
  assert.equal((await f.form(deletion, values, { headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await f.form(deletion, values, { headers: {} })).status, 403);
  assert.equal((await f.form(deletion, { version: 1 })).status, 400);
  assert.equal((await f.form(path, f.fields(id, { body: 'Newer words must survive.' }))).status, 303);
  assert.equal((await f.form(deletion, values)).status, 409);
  assert.equal(JSON.parse(f.row(id).content).body, 'Newer words must survive.');
  assert.equal((await f.call(deletion, { owner: true })).status, 200);
  assert.equal((await f.form(path, f.fields(id, { intent: 'publish' }))).status, 303);
  for (const method of ['GET', 'POST']) {
    const result = method === 'GET' ? await f.call(deletion, { owner: true }) : await f.form(deletion, { version: f.row(id).version, confirm: 'delete' });
    assert.equal(result.status, 409);
  }
  assert.equal(f.row(id).status, 'published');
  assert.equal((await f.call(path, { owner: true }).then(r => r.text())).includes(`${path}/delete`), false);
  const uncertain = await f.create('Keep the uncertain publication.');
  f.failAfterWrite = true;
  assert.equal((await f.form(uncertain.path, f.fields(uncertain.id, { intent: 'publish' }))).status, 503);
  assert.equal((await f.form(`${uncertain.path}/delete`, { version: f.row(uncertain.id).version, confirm: 'delete' })).status, 409);
  assert.equal(f.row(uncertain.id).status, 'publishing');
});

test('deletion racing a save or publication never removes a newer edit or a sent post', async t => {
  const f = await fixture(t);
  for (const intent of ['save', 'publish']) {
    const { path, id } = await f.openPost(`${intent}.md`);
    const fields = f.fields(id, { body: `Concurrent ${intent}`, intent });
    const [saved, deleted] = await Promise.all([
      f.form(path, fields),
      f.form(`${path}/delete`, { version: fields.version, confirm: 'delete' }),
    ]);
    if (saved.status === 303) {
      assert.equal(deleted.status, 409);
      assert.equal(JSON.parse(f.row(id).content).body, `Concurrent ${intent}`);
      assert.equal((await f.call(path, { owner: true })).status, 200);
    } else {
      // Deletion can finish before the first read (404) or after it (409).
      assert.ok([404, 409].includes(saved.status), `Expected a rejected save, got ${saved.status}`);
      assert.equal(deleted.status, 303);
      assert.equal((await f.call(path, { owner: true })).status, 404);
      assert.equal(Buffer.from(f.files.get(`content/post/${intent}.md`), 'base64').toString(), ARCHIVE);
    }
  }
});

test('bad formats and oversized or unsupported post requests fail without writes', async t => {
  const f = await fixture(t);
  for (const properties of [{ content: [{ html: '<b>HTML</b>' }] }, { content: ['okay'], photo: ['image'] }, { content: ['okay'], 'post-status': ['published'] }, {}]) {
    const result = await f.call('/micropub', { native: true, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ properties }) });
    assert.ok([400, 415].includes(result.status));
  }
  const form = await f.call('/micropub', { native: true, method: 'POST', body: new URLSearchParams({ h: 'entry', content: 'A & plus + café', category: 'travel' }) });
  assert.equal(form.status, 201);
  assert.equal((await f.call('/micropub', { native: true, method: 'POST', body: new URLSearchParams({ content: 'x'.repeat(270000) }) })).status, 413);
  assert.equal(f.commits, 0);
});

test('browser composition stays private, generates a slug, and repeated submissions reopen without overwriting', async t => {
  const f = await fixture(t);
  const fields = await f.compose({ tags: 'travel\ncoffee', description: 'From Melbourne', toc: 'true' });
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM drafts').get().n, 0, 'Opening the editor creates no empty draft');
  const saved = await f.form('/admin/new', fields);
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.get('Location'), `${BASE}/admin/drafts/${fields.id}?saved=1`);
  const row = f.row(fields.id);
  assert.equal(row.status, 'draft');
  assert.deepEqual(JSON.parse(row.content), { title: fields.title, body: BODY, slug: 'cafe-by-the-river', date: fields.date, description: fields.description, tags: ['travel', 'coffee'], toc: true, cover: '' });
  assert.equal((await f.form(`/admin/drafts/${fields.id}`, f.fields(fields.id, { title: 'Newer words' }))).status, 303);
  assert.equal((await f.form('/admin/new', { ...fields, intent: 'publish' })).status, 303);
  assert.equal(JSON.parse(f.row(fields.id).content).title, 'Newer words');
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM drafts').get().n, 1);
  assert.equal(f.commits, 0);
});

test('a new browser post publishes directly once, including concurrent submissions and lost-response recovery', async t => {
  const f = await fixture(t);
  const fields = await f.compose({ intent: 'publish', slug: 'a-chosen-slug' });
  const results = await Promise.all([f.form('/admin/new', fields), f.form('/admin/new', fields)]);
  assert.ok(results.every(result => result.status === 303));
  assert.equal(f.row(fields.id).status, 'published');
  assert.equal(f.commits, 1);
  const file = Buffer.from(f.files.get('content/post/a-chosen-slug.md'), 'base64').toString('utf8');
  const [, yaml, body] = file.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.equal(parse(yaml).title, fields.title);
  assert.equal(parse(yaml).draft, false);
  assert.equal(body, BODY);
  const lost = await f.compose({ intent: 'publish', title: 'Another post' });
  f.failAfterWrite = true;
  assert.equal((await f.form('/admin/new', lost)).status, 503);
  assert.equal(f.row(lost.id).status, 'publishing');
  assert.equal((await f.form('/admin/new', lost)).headers.get('Location'), `${BASE}/admin/drafts/${lost.id}`);
  assert.equal((await f.form(`/admin/drafts/${lost.id}/publish`, { version: 1 })).status, 303);
  assert.equal(f.row(lost.id).status, 'published');
  assert.equal(f.commits, 2);
});

test('browser creation requires owner and same origin, keeps invalid text, and cannot bypass disabled publication', async t => {
  const f = await fixture(t);
  const fields = await f.compose({ title: 'Index', body: '</textarea><script>private words</script>' });
  assert.equal((await f.call('/admin/new')).status, 401);
  assert.equal((await f.call('/admin/new', { native: true })).status, 401);
  assert.equal((await f.form('/admin/new', fields, { owner: false })).status, 401);
  assert.equal((await f.form('/admin/new', fields, { headers: { Origin: 'https://elsewhere.example' } })).status, 403);
  const invalid = await f.form('/admin/new', fields);
  assert.equal(invalid.status, 400);
  const html = await invalid.text();
  assert.ok(html.includes('&lt;/textarea&gt;&lt;script&gt;private words'));
  assert.ok(html.includes(`name="id" value="${fields.id}"`));
  assert.ok(html.includes('reserved by Hugo'));
  assert.equal(html.includes('<script>'), false);
  for (const override of [{ body: '' }, { date: '2999-01-01T00:00:00Z' }, { slug: '../escape' }]) {
    assert.equal((await f.form('/admin/new', { ...fields, title: 'Valid title', ...override })).status, 400);
  }
  assert.equal(f.row(fields.id), undefined);
  for (const change of [{ PUBLISHING_ALLOW_PUBLISH: 'false' }, { PUBLISHING_GITHUB_TOKEN: '' }, { CF_PAGES_BRANCH: 'preview' }]) {
    const original = { ...f.env };
    Object.assign(f.env, change);
    const result = await f.form('/admin/new', { ...fields, title: 'Valid title', intent: 'publish' });
    assert.equal(result.status, 503);
    assert.ok((await result.text()).includes('&lt;script&gt;private words'));
    assert.equal(f.row(fields.id), undefined);
    Object.assign(f.env, original);
  }
  f.env.PUBLISHING_ALLOW_PUBLISH = 'false';
  assert.equal((await f.form('/admin/new', { ...fields, title: 'Valid title' })).status, 303);
  assert.equal(f.row(fields.id).status, 'draft');
  assert.equal(f.commits, 0);
});

test('writing desk filters private, uncertain and sent posts without confusing GitHub with live publication', async t => {
  const f = await fixture(t);
  const privatePost = await f.create();
  const sent = await f.create('---\ntitle: Sent example\n---\nPublished body');
  assert.equal((await f.form(sent.path, f.fields(sent.id, { intent: 'publish' }))).status, 303);
  const frozen = await f.create('---\ntitle: Uncertain example\n---\nFrozen body');
  f.failAfterWrite = true;
  assert.equal((await f.form(frozen.path, f.fields(frozen.id, { intent: 'publish' }))).status, 503);
  const all = await (await f.call('/admin/', { owner: true })).text();
  assert.ok(all.includes(`${BASE}/admin/new`));
  assert.ok(all.includes('Melbourne time'));
  for (const [status, included, excluded] of [['draft', privatePost, sent], ['published', sent, frozen], ['publishing', frozen, privatePost]]) {
    const html = await (await f.call(`/admin/?status=${status}`, { owner: true })).text();
    assert.ok(html.includes(`href="${BASE}${included.path}"`));
    assert.equal(html.includes(`href="${BASE}${excluded.path}"`), false);
    assert.ok(html.includes(`status=${status}" aria-current="page"`));
  }
});

test('browser saves metadata, rejects CSRF and stale edits, and leaves GitHub untouched', async t => {
  const f = await fixture(t); const { id, path } = await f.create();
  const edits = f.fields(id, { description: 'A train of thought', tags: 'travel\nwriting', slug: 'train-of-thought' });
  assert.equal((await f.form(path, edits, { headers: {} })).status, 403);
  const saved = await f.form(path, edits);
  assert.equal(saved.status, 303);
  const confirmation = new URL(saved.headers.get('Location'));
  const reviewed = await f.call(confirmation.pathname.slice('/publishing'.length) + confirmation.search, { owner: true });
  assert.match(await reviewed.text(), /Draft saved\. Still private/);
  assert.equal(JSON.parse(f.row(id).content).description, edits.description);
  assert.deepEqual(JSON.parse(f.row(id).content).tags, ['travel', 'writing']);
  assert.equal((await f.form(path, { ...edits, title: 'Stale edit' })).status, 409);
  assert.equal(JSON.parse(f.row(id).content).title, 'From the train');
  assert.equal(f.commits, 0);
});

test('invalid edits remain in the form, future captures stay editable, and browser newline conversion does not rewrite unchanged Markdown', async t => {
  const f = await fixture(t);
  const { id, path } = await f.create('\n' + BODY);
  const invalid = await f.form(path, f.fields(id, { date: 'not-a-date', body: 'Unsaved words must survive.' }));
  assert.equal(invalid.status, 400);
  assert.ok((await invalid.text()).includes('Unsaved words must survive.'));
  assert.equal(JSON.parse(f.row(id).content).body, '\n' + BODY);
  const saved = await f.form(path, f.fields(id, { body: ('\n' + BODY).replaceAll('\n', '\r\n') }));
  assert.equal(saved.status, 303); assert.equal(JSON.parse(f.row(id).content).body, '\n' + BODY);
  const future = await f.create('---\ndate: 2999-01-01T00:00:00Z\n---\nA future private draft.');
  const review = await f.call(future.path, { owner: true });
  assert.equal(review.status, 200); assert.ok((await review.text()).includes('scheduling is not implemented'));
  assert.equal((await f.form(future.path, f.fields(future.id, { date: '2026-01-01T00:00:00Z' }))).status, 303);
  assert.equal(f.commits, 0);
});

test('explicit publish writes correct Hugo front matter and exact Markdown only once', async t => {
  const f = await fixture(t); const { id, path } = await f.create();
  const result = await f.form(path, f.fields(id, { intent: 'publish', slug: 'train-thoughts', description: 'A "quote": yes', tags: 'travel\ncoffee', toc: 'true' }));
  assert.equal(result.status, 303); assert.equal(f.row(id).status, 'published');
  const text = Buffer.from(f.files.get('content/post/train-thoughts.md'), 'base64').toString('utf8');
  const [, yaml, body] = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const meta = parse(yaml);
  assert.equal(meta.title, 'From the train'); assert.equal(meta.slug, 'train-thoughts'); assert.equal(meta.draft, false);
  assert.equal(meta.description, 'A "quote": yes'); assert.deepEqual(meta.tags, ['travel', 'coffee']); assert.equal(meta.toc, true);
  assert.equal(body, BODY);
  assert.equal((await f.form(`${path}/publish`, { version: f.row(id).version })).status, 303);
  assert.equal(f.commits, 1);
  const html = await (await f.call(path, { owner: true })).text();
  assert.ok(html.includes('after a successful build'));
  assert.ok(html.includes('https://github.com/hugomd/blog/blob/develop/content/post/train-thoughts.md'));
});

test('existing different content is not overwritten and the slug remains editable', async t => {
  const f = await fixture(t); const { id, path } = await f.create();
  const original = Buffer.from('An existing post').toString('base64');
  f.files.set('content/post/from-the-train.md', original);
  assert.equal((await f.form(path, f.fields(id, { intent: 'publish' }))).status, 409);
  assert.equal(f.row(id).status, 'draft'); assert.equal(f.commits, 0);
  assert.equal(f.files.get('content/post/from-the-train.md'), original);
  assert.equal((await f.form(path, f.fields(id, { slug: 'a-new-slug', intent: 'publish' }))).status, 303);
  assert.equal(f.commits, 1);
});

test('a lost GitHub response freezes the draft and retry reconciles the existing file', async t => {
  const f = await fixture(t); const { id, path } = await f.create();
  f.failAfterWrite = true;
  const lost = await f.form(path, f.fields(id, { intent: 'publish' }));
  assert.equal(lost.status, 503); assert.equal(f.row(id).status, 'publishing'); assert.equal(f.commits, 1);
  assert.equal((await f.form(path, f.fields(id, { body: 'Cannot change frozen text' }))).status, 409);
  const recovery = await f.form(`${path}/publish`, { version: f.row(id).version });
  assert.equal(recovery.status, 303); assert.equal(f.row(id).status, 'published'); assert.equal(f.commits, 1);
});

test('stale publication retries cannot unlock or complete a newer frozen version', async t => {
  for (const staleResult of ['collision', 'matching']) await t.test(staleResult, async t => {
    const f = await fixture(t); const { id, path } = await f.create();
    // Freeze by the public handler, retaining its real serialized GitHub content.
    f.failAfterWrite = true;
    assert.equal((await f.form(path, f.fields(id, { intent: 'publish' }))).status, 503);
    f.failAfterWrite = false;
    const originalVersion = f.row(id).version;
    const originalFile = f.files.get('content/post/from-the-train.md');
    f.files.clear();
    const reads = [];
    let started;
    f.readGitHub = () => new Promise(resolve => { reads.push(resolve); started?.(); });
    const start = async action => {
      const ready = new Promise(resolve => { started = resolve; });
      const result = action();
      await ready;
      return { result };
    };
    const a = await start(() => f.form(`${path}/publish`, { version: originalVersion }));
    const b = await start(() => f.form(`${path}/publish`, { version: originalVersion }));
    const collision = () => Response.json({ type: 'file', encoding: 'base64', content: Buffer.from('Different existing post').toString('base64') });
    reads[0](collision());
    assert.equal((await a.result).status, 409);
    assert.equal(f.row(id).status, 'draft');
    const c = await start(() => f.form(path, f.fields(id, { intent: 'publish', slug: 'new-slug', body: 'New private version' })));
    const frozen = { ...f.row(id) };
    assert.equal(frozen.status, 'publishing');
    assert.equal(frozen.version, originalVersion + 1);
    reads[1](staleResult === 'collision' ? collision() : Response.json({ type: 'file', encoding: 'base64', content: originalFile }));
    const stale = await b.result;
    assert.equal(stale.status, 409);
    assert.match(await stale.text(), /changed in another tab/);
    assert.deepEqual({ ...f.row(id) }, frozen);
    assert.equal((await f.form(path, f.fields(id, { body: 'Must stay private' }))).status, 409);
    reads[2](Response.json({}, { status: 404 }));
    assert.equal((await c.result).status, 303);
    assert.equal(f.row(id).status, 'published');
    assert.equal(f.row(id).version, frozen.version);
    assert.match(f.row(id).github_url, /new-slug\.md$/);
    assert.match(Buffer.from(f.files.get('content/post/new-slug.md'), 'base64').toString(), /New private version/);
  });
});

test('previews and unconfigured environments cannot publish even with a browser session', async t => {
  const f = await fixture(t); const { id, path } = await f.create();
  f.env.CF_PAGES_BRANCH = 'feature-branch';
  assert.equal((await f.form(path, f.fields(id, { intent: 'publish' }))).status, 503);
  f.env.CF_PAGES_BRANCH = 'develop'; delete f.env.PUBLISHING_GITHUB_TOKEN;
  assert.equal((await f.form(`${path}/publish`, { version: 1 })).status, 503);
  assert.equal(f.commits, 0); assert.equal(f.row(id).status, 'draft');
});

test('existing posts are owner-only, searchable by filename, and open private resumable revisions', async t => {
  const f = await fixture(t);
  f.files.set('content/post/existing.fr.md', Buffer.from(ARCHIVE).toString('base64'));
  f.files.set('content/post/another.md', Buffer.from(ARCHIVE.replace('An existing post', 'A different post')).toString('base64'));
  f.files.set('content/post/picture.jpg', 'AA==');
  assert.equal((await f.call('/admin/posts')).status, 401);
  assert.equal((await f.call('/admin/posts', { native: true })).status, 401);
  assert.equal((await f.form('/admin/posts/existing.fr.md', {}, { headers: { Origin: 'https://evil.example' } })).status, 403);
  const list = await f.call('/admin/posts?q=EXISTING', { owner: true });
  const html = await list.text();
  assert.equal(list.status, 200);
  assert.match(html, /existing\.fr\.md/);
  assert.doesNotMatch(html, /another\.md|picture\.jpg/);
  assert.match(list.headers.get('Cache-Control'), /no-store/);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM drafts').get().n, 0);
  const opens = await Promise.all([f.form('/admin/posts/existing.fr.md', {}), f.form('/admin/posts/existing.fr.md', {})]);
  assert.equal(opens[0].status, 303);
  assert.equal(opens[1].headers.get('Location'), opens[0].headers.get('Location'));
  const path = new URL(opens[0].headers.get('Location')).pathname.slice('/publishing'.length);
  const id = path.split('/').at(-1);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM drafts').get().n, 1);
  const editor = await (await f.call(path, { owner: true })).text();
  assert.match(editor, /Private revision/);
  assert.match(editor, /name="slug" readonly/);
  assert.match(editor, /Publish update/);
  const fields = f.fields(id, { body: 'Private revised text' });
  assert.equal((await f.form(path, fields)).status, 303);
  assert.equal((await f.form(path, { ...fields, body: 'Stale overwrite' })).status, 409);
  assert.equal((await f.form('/admin/posts/existing.fr.md', {})).headers.get('Location'), `${BASE}${path}`);
  assert.equal(Buffer.from(f.files.get('content/post/existing.fr.md'), 'base64').toString(), ARCHIVE);
  assert.equal(f.commits, 0);
  assert.equal((await f.form(path, f.fields(id, { slug: 'renamed' }))).status, 400);
  assert.equal(JSON.parse(f.row(id).content).body, 'Private revised text');
  for (const filename of ['index.md', '_index.md', 'existing%2fsecret.md', 'existing%252fsecret.md', 'image.jpg', 'foo..md']) {
    assert.equal((await f.form(`/admin/posts/${filename}`, {})).status, 400);
  }
});

test('archive shows front matter and sorts by actual post date, with unreadable metadata last', async t => {
  const f = await fixture(t);
  const add = (name, metadata) => f.files.set(`content/post/${name}`, Buffer.from(`---\n${metadata}\n---\n`).toString('base64'));
  add('a-first-alphabetically.md', 'title: Earlier local date\ndate: 2026-01-02T00:00:00+11:00\ndraft: true\ntags: [quiet]');
  add('z-newest.fr.md', 'title: "Newest <script> & café"\ndate: 2026-01-01T23:00:00Z\ntags: [travel, "<tag>"]');
  add('b-tied.md', 'title: Equal instant\ndate: 2026-01-02T10:00:00+11:00');
  add('invalid-date.md', 'title: Invalid calendar\ndate: 2026-02-30T00:00:00Z');
  add('unreadable.md', 'title: [not, a, title]\ndate: 2026-01-01T00:00:00Z');
  const response = await f.call('/admin/posts', { owner: true });
  assert.equal(response.status, 200);
  const html = await response.text();
  const names = [...html.matchAll(/<form method="post" action="[^\"]*\/admin\/posts\/([^\"]+)"/g)].map(match => match[1]);
  assert.deepEqual(names, ['b-tied.md', 'z-newest.fr.md', 'a-first-alphabetically.md', 'invalid-date.md', 'unreadable.md']);
  assert.match(html, /Newest &lt;script&gt; &amp; café/);
  assert.match(html, /Tags: travel · &lt;tag&gt;/);
  assert.match(html, /<time datetime="2026-01-01T23:00:00Z">2 Jan 2026, 10:00 am AEDT<\/time>/);
  assert.match(html, /Repository draft/);
  assert.match(html, /Public post/);
  assert.match(html, /Metadata unavailable/);
  for (const [query, expected] of [['CAFÉ', ['z-newest.fr.md']], ['QUIET', ['a-first-alphabetically.md']], ['NEWEST.FR', ['z-newest.fr.md']], ['not present', []]]) {
    const result = await (await f.call(`/admin/posts?q=${encodeURIComponent(query)}`, { owner: true })).text();
    assert.deepEqual([...result.matchAll(/<form method="post" action="[^\"]*\/admin\/posts\/([^\"]+)"/g)].map(match => match[1]), expected);
  }
  // Browsing is read-only, even when metadata covers more than one GitHub batch.
  for (let i = 0; i < 42; i++) add(`extra-${i}.md`, 'title: Older archive entry\ndate: 2010-01-01T00:00:00Z');
  const large = await (await f.call('/admin/posts', { owner: true })).text();
  assert.equal([...large.matchAll(/<button class="draft-row">/g)].length, 47);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM drafts').get().count, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM post_sources').get().count, 0);
  assert.equal(f.commits, 0);
});

test('publish update keeps the original translated filename and front matter, and can be edited again', async t => {
  const f = await fixture(t);
  const { path, id } = await f.openPost();
  assert.equal((await f.form(path, f.fields(id, { intent: 'publish', body: 'Updated body\r\n' }))).status, 303);
  assert.equal(f.files.size, 1);
  assert.equal(Buffer.from(f.files.get('content/post/existing.fr.md'), 'base64').toString(), ARCHIVE_HEADER + 'Updated body\r\n');
  assert.equal(f.commits, 1);
  assert.equal(f.row(id).status, 'published');
  assert.match(f.row(id).github_url, /existing\.fr\.md$/);
  assert.equal((await f.form(`${path}/publish`, { version: f.row(id).version })).status, 303);
  assert.equal(f.commits, 1);
  const again = await f.form('/admin/posts/existing.fr.md', {});
  assert.equal(again.status, 303);
  assert.notEqual(again.headers.get('Location'), `${BASE}${path}`);
  assert.equal(f.row(again.headers.get('Location').split('/').at(-1)).status, 'draft');
});

test('updates reject external changes, deletion and a racing GitHub write while retaining edits', async t => {
  for (const scenario of ['changed', 'deleted', 'racing']) await t.test(scenario, async t => {
    const f = await fixture(t);
    const { path, id } = await f.openPost();
    const external = Buffer.from(ARCHIVE + 'Newer work elsewhere.').toString('base64');
    if (scenario === 'changed') f.files.set('content/post/existing.fr.md', external);
    if (scenario === 'deleted') f.files.delete('content/post/existing.fr.md');
    if (scenario === 'racing') f.beforeWrite = path => f.files.set(path, external);
    const result = await f.form(path, f.fields(id, { body: 'My private revision', intent: 'publish' }));
    assert.equal(result.status, 409);
    const html = await result.text();
    assert.match(html, /changed or was deleted on GitHub/);
    assert.match(html, /My private revision/);
    assert.match(html, /Compare with the GitHub file/);
    assert.equal(f.row(id).status, 'draft');
    assert.equal(JSON.parse(f.row(id).content).body, 'My private revision');
    assert.equal(f.files.get('content/post/existing.fr.md'), scenario === 'deleted' ? undefined : external);
    assert.equal(f.commits, 0);
    if (scenario === 'changed') {
      const fresh = await f.form('/admin/posts/existing.fr.md', { from: id });
      assert.equal(fresh.status, 303);
      const freshID = fresh.headers.get('Location').split('/').at(-1);
      assert.notEqual(freshID, id);
      assert.match(JSON.parse(f.row(freshID).content).body, /Newer work elsewhere/);
      assert.equal(JSON.parse(f.row(id).content).body, 'My private revision');
      assert.equal((await f.form('/admin/posts/existing.fr.md', { from: id })).headers.get('Location'), fresh.headers.get('Location'));
      const freshPath = `/admin/drafts/${freshID}`;
      assert.equal((await f.form(freshPath, f.fields(freshID, { body: 'Manually merged revision', intent: 'publish' }))).status, 303);
      assert.equal(f.commits, 1);
      assert.equal(Buffer.from(f.files.get('content/post/existing.fr.md'), 'base64').toString(), ARCHIVE_HEADER + 'Manually merged revision');
    }
  });
});

test('an unknown update result stays frozen and concurrent retries reconcile one commit', async t => {
  const f = await fixture(t);
  const { path, id } = await f.openPost();
  f.failAfterWrite = true;
  const result = await f.form(path, f.fields(id, { body: 'Update sent once.', intent: 'publish' }));
  assert.equal(result.status, 503);
  assert.equal(f.row(id).status, 'publishing');
  assert.equal((await f.form('/admin/posts/existing.fr.md', { from: id })).headers.get('Location'), `${BASE}${path}`);
  assert.equal((await f.form(path, f.fields(id, { body: 'Must remain frozen' }))).status, 409);
  f.failAfterWrite = false;
  const retries = await Promise.all([f.form(`${path}/publish`, { version: f.row(id).version }), f.form(`${path}/publish`, { version: f.row(id).version })]);
  assert.ok(retries.some(response => response.status === 303));
  assert.ok(retries.every(response => [303, 409].includes(response.status)));
  assert.equal(f.row(id).status, 'published');
  assert.equal(f.commits, 1);
  assert.equal(Buffer.from(f.files.get('content/post/existing.fr.md'), 'base64').toString(), ARCHIVE_HEADER + 'Update sent once.');
});

test('existing-post updates cannot bypass disabled publication or change repository and branch', async t => {
  const f = await fixture(t);
  const { path, id } = await f.openPost();
  f.env.PUBLISHING_ALLOW_PUBLISH = 'false';
  assert.equal((await f.form(path, f.fields(id, { body: 'Saved with publishing disabled' }))).status, 303);
  assert.equal((await f.form(path, f.fields(id, { intent: 'publish' }))).status, 503);
  f.env.PUBLISHING_ALLOW_PUBLISH = 'true';
  f.env.PUBLISHING_GITHUB_REPOSITORY = 'other/repo';
  assert.equal((await f.form(path, f.fields(id, { intent: 'publish' }))).status, 409);
  delete f.env.PUBLISHING_GITHUB_REPOSITORY;
  f.env.PUBLISHING_GITHUB_BRANCH = 'other-branch';
  f.env.CF_PAGES_BRANCH = 'other-branch';
  assert.equal((await f.form(path, f.fields(id, { intent: 'publish' }))).status, 409);
  assert.equal(f.row(id).status, 'draft');
  assert.equal(f.commits, 0);
});

test('alternate capture destinations retain a private receipt across delivery failures', async t => {
  let unavailable = true;
  const f = await fixture(t, createPublishingHandler({
    authorizeOwner: async () => { throw Object.assign(new Error('CMS sign-in required'), { status: 401 }); },
    captureDraft: async row => {
      if (unavailable) throw Object.assign(new Error('CMS unavailable'), { status: 503 });
      return `${ORIGIN}/cms/${row.id}`;
    },
  }));
  assert.equal((await f.call('/admin/', { owner: true })).status, 401);
  assert.equal((await f.call('/micropub', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await f.capture()).status, 503);
  const receipt = f.sqlite.prepare('SELECT * FROM drafts').get();
  assert.equal(receipt.status, 'draft');
  assert.equal(JSON.parse(receipt.content).body, BODY);
  unavailable = false;
  const retried = await f.capture();
  assert.equal(retried.status, 201);
  assert.equal(retried.headers.get('Location'), `${ORIGIN}/cms/${receipt.id}`);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM drafts').get().count, 1);
  assert.equal(f.commits, 0);
});
