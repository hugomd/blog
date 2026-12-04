export const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

const statuses = { draft: 'Private draft', publishing: 'Needs confirmation', published: 'Sent to GitHub' };
const dateLabel = value => new Intl.DateTimeFormat('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Australia/Melbourne', timeZoneName: 'short' }).format(new Date(value));
const badge = status => `<span class="badge ${status}">${statuses[status]}</span>`;

export function page(title, body, base) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${escape(title)} · Writing</title>
<link rel="micropub" href="${base}/micropub"><link rel="authorization_endpoint" href="${base}/auth"><link rel="token_endpoint" href="${base}/token"><link rel="indieauth-metadata" href="${base}/metadata">
<style>
:root {
  color-scheme: light dark;
  --bg: #f9f5ed;
  --paper: #fcf9f3;
  --ink: #171614;
  --muted: #635d57;
  --line: #c8c0b7;
  --rule: #302b28;
  --soft: #eee8df;
  --accent: #bf3824;
  --accent-ink: #fffaf4;
  --violet: #8050a1;
  --error: #a42c23;
  font: 16px/1.6 Arial, Helvetica, sans-serif;
  color: var(--ink);
  background: var(--bg);
}
* { box-sizing: border-box; }
html { scroll-padding-bottom: 128px; }
body { max-width: 1280px; margin: auto; padding: 0 48px 36px; }
a { color: inherit; text-underline-offset: 5px; }
h1, h2, p { margin-top: 0; }
h1 { font-size: clamp(40px, 5.4vw, 68px); font-weight: 750; line-height: 1.06; letter-spacing: -.055em; margin-bottom: 18px; }
h2 { font-size: 24px; line-height: 1.2; letter-spacing: -.035em; margin-bottom: 18px; }
p { margin-bottom: 16px; }
main { min-height: 55vh; }
.muted, small { color: var(--muted); font-size: 14px; }
.eyebrow { font-size: 15px; margin-bottom: 16px; }
.site-nav { display: flex; align-items: center; justify-content: space-between; gap: 24px; border-bottom: 2px solid var(--rule); padding: 24px 0; margin-bottom: 40px; }
.brand { font-size: 30px; font-weight: 750; letter-spacing: -.045em; text-decoration: none; }
.brand span { display: inline-block; font-size: 17px; font-weight: 400; letter-spacing: -.02em; margin-left: 24px; padding-left: 24px; border-left: 1px solid var(--rule); }
.back { padding: 10px 0; text-decoration: none; }
.back:hover, .breadcrumb:hover { text-decoration: underline; }
.skip { position: absolute; top: -100px; }
.skip:focus { top: 8px; background: var(--paper); z-index: 3; padding: 10px; }
.intro { display: flex; justify-content: space-between; align-items: center; gap: 28px; margin-bottom: 52px; }
.intro p:last-child { margin-bottom: 0; font-size: 17px; color: var(--ink); }
.intro .button { flex-shrink: 0; font-size: 18px; padding: 12px 26px; }
.intro .actions { flex-shrink: 0; }
.post-search { display: flex; gap: 12px; margin: 28px 0; }
.post-search input { flex: 1; }
button.draft-row { width: 100%; text-align: left; justify-content: flex-start; border: 0; border-bottom: 1px solid var(--rule); font-weight: 400; }
button.draft-row strong { font-size: 22px; }
.desk-grid { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 34px; align-items: start; }
.desk-grid>aside { border-left: 1px solid var(--line); padding-left: 28px; }
.panel>p:last-child { margin-bottom: 0; }
.section-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
.section-heading h2 { margin: 0; font-size: 30px; }
.filters { display: flex; flex-wrap: wrap; column-gap: 22px; border-bottom: 1px solid var(--rule); }
.filters a { display: flex; align-items: center; gap: 6px; min-height: 48px; padding: 10px 4px; border-bottom: 4px solid transparent; margin-bottom: -1px; text-decoration: none; font-size: 14px; }
.filters a[aria-current=page] { border-bottom-color: var(--violet); font-weight: 700; }
.filters a:hover { background: var(--soft); }
.filters a[aria-current=page] .muted { color: inherit; }
.desk-tabs { margin-bottom: 32px; }
.draft-row { display: block; padding: 26px 16px; text-decoration: none; border-bottom: 1px solid var(--rule); }
.draft-row:hover { background: var(--soft); }
.draft-copy { min-width: 0; }
.draft-copy strong { display: block; font-size: 28px; line-height: 1.2; letter-spacing: -.035em; font-weight: 650; overflow-wrap: anywhere; margin: 8px 0; }
.draft-copy small { display: block; overflow-wrap: anywhere; }
.badge { display: inline-block; font-size: 13px; line-height: 1.5; color: var(--muted); }
.badge.draft { padding: 1px 7px; background: var(--soft); color: var(--ink); }
.badge.publishing { color: var(--error); }
.empty { padding: 48px 16px; border-bottom: 1px solid var(--rule); }
.empty h2 { font-size: 30px; }
.empty p { max-width: 420px; }
.token { padding: 16px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.token:last-child { border: 0; padding-bottom: 0; }
.token strong { font-size: 18px; }
.token small { display: block; margin: 6px 0 16px; }
.token button { padding: 8px 16px; font-size: 14px; }
.side-note { padding-top: 24px; margin-top: 24px; border-top: 1px solid var(--rule); }
.side-note p { font-size: 14px; color: var(--muted); }
.notice { border-left: 3px solid var(--violet); background: var(--soft); padding: 16px 20px; margin: 24px 0; overflow-wrap: anywhere; }
.error { border-left-color: var(--error); }
label { display: block; font-size: 14px; font-weight: 700; margin: 20px 0 8px; }
input, textarea, button { font: inherit; }
input:where(:not([type=checkbox]):not([type=hidden])), textarea { display: block; width: 100%; color: inherit; background: var(--paper); border: 1px solid var(--line); border-radius: 0; padding: 12px; min-width: 0; }
input::placeholder, textarea::placeholder { color: var(--muted); opacity: 1; }
textarea { resize: vertical; }
input.title { font-size: 30px; line-height: 1.3; letter-spacing: -.035em; background: none; padding: 10px 0 16px; border: 0; border-bottom: 1px solid var(--rule); }
textarea.source { font: 16px/1.8 ui-monospace, SFMono-Regular, Consolas, monospace; min-height: 480px; tab-size: 2; }
.editor label:first-child, .settings label:first-child { margin-top: 0; }
.writing-label { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 24px 0 8px; }
.writing-label label { margin: 0; }
.writing-label small { font-size: 12px; }
.editor-grid { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 32px; align-items: start; margin-top: 30px; }
.settings { padding-left: 24px; border-left: 1px solid var(--line); }
.settings h2 { padding-bottom: 18px; border-bottom: 1px solid var(--rule); }
.settings small { display: block; margin-top: 7px; }
.check { font-weight: 400; display: flex; gap: 10px; align-items: center; min-height: 44px; }
.check input { width: 20px; height: 20px; accent-color: var(--accent); flex-shrink: 0; }
button, .button { display: inline-flex; align-items: center; justify-content: center; min-height: 46px; padding: 11px 20px; border: 1px solid var(--rule); border-radius: 0; background: transparent; color: inherit; text-decoration: none; font-weight: 700; font-size: 15px; cursor: pointer; line-height: 1.5; }
button.primary, .button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
button:disabled { opacity: .45; cursor: not-allowed; }
button:not(:disabled):hover, .button:hover { background: var(--soft); }
button.primary:not(:disabled):hover, .button.primary:hover { background: var(--accent); filter: brightness(.9); }
a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible { outline: 3px solid var(--violet); outline-offset: 4px; }
.save-bar { position: sticky; bottom: 0; z-index: 1; display: flex; justify-content: space-between; align-items: center; gap: 20px; background: var(--bg); border-top: 1px solid var(--rule); padding: 16px 0; margin-top: 24px; }
.save-bar p { margin: 0; font-size: 13px; color: var(--muted); }
.actions { display: flex; flex-wrap: wrap; gap: 12px; }
.save-bar .actions { flex-shrink: 0; }
.publication-note { font-size: 13px; color: var(--muted); margin: 12px 0 0; }
details { margin-top: 24px; }
summary { cursor: pointer; min-height: 44px; padding: 10px 0; font-size: 14px; font-weight: 700; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--soft); padding: 20px; font: 13px/1.8 ui-monospace, monospace; }
.review-source { max-width: 820px; }
.breadcrumb { display: inline-block; font-size: 14px; margin: 0 0 20px; padding: 6px 0; }
.state-page { max-width: 760px; }
.state-page h1 { overflow-wrap: anywhere; }
footer { border-top: 1px solid var(--rule); margin-top: 44px; padding-top: 20px; color: var(--muted); font-size: 12px; }
code, .url { overflow-wrap: anywhere; }
@media(max-width: 1000px) {
  .desk-grid { grid-template-columns: minmax(0, 1fr) 220px; gap: 24px; }
  .desk-grid>aside { padding-left: 24px; }
  .filters { column-gap: 14px; }
}
@media(max-width: 850px) {
  body { padding: 0 24px 28px; }
  .brand span { margin-left: 18px; padding-left: 18px; }
  .editor-grid { grid-template-columns: minmax(0, 1fr); }
  textarea.source { min-height: 380px; }
  .settings { display: grid; grid-template-columns: 1fr 1fr; gap: 0 24px; padding: 24px 0 0; border-left: 0; border-top: 1px solid var(--rule); }
  .settings h2, .settings .wide { grid-column: 1/-1; }
  .settings label:first-child { margin-top: 20px; }
}
@media(max-width: 600px) {
  body { padding: 0 20px 24px; }
  .site-nav { padding: 18px 0; margin-bottom: 24px; gap: 12px; }
  .brand { font-size: 24px; }
  .brand span { display: none; }
  .back { font-size: 14px; }
  .intro { align-items: flex-start; flex-direction: column; gap: 20px; margin-bottom: 36px; }
  .intro .button { padding: 10px 24px; font-size: 16px; }
  .intro p:last-child { font-size: 15px; }
  h1 { font-size: 40px; margin-bottom: 12px; }
  .breadcrumb { margin-bottom: 12px; }
  .eyebrow { margin-bottom: 12px; font-size: 13px; }
  header>.muted { font-size: 13px; }
  .notice { padding: 12px 16px; margin: 16px 0; }
  .desk-grid { grid-template-columns: minmax(0, 1fr); gap: 36px; }
  .desk-grid>aside { border-left: 0; border-top: 1px solid var(--rule); padding: 24px 0 0; }
  .section-heading { flex-wrap: wrap; margin-bottom: 16px; }
  .section-heading h2 { font-size: 26px; }
  .filters { column-gap: 12px; }
  .filters a { font-size: 13px; padding: 8px 2px; }
  .draft-row { padding: 24px 4px; }
  .draft-copy strong { font-size: 25px; }
  .editor-grid { gap: 28px; margin-top: 24px; }
  .settings { display: block; }
  .settings h2 { margin-bottom: 20px; }
  .settings label:first-child { margin-top: 0; }
  textarea.source { min-height: 360px; }
  input:not([type=checkbox]), textarea { font-size: 16px; }
  input.title { font-size: 26px; }
  .save-bar { padding: 12px 0 max(12px, env(safe-area-inset-bottom)); flex-direction: column; gap: 10px; }
  .save-bar .actions { display: grid; grid-template-columns: 1fr 1fr; width: 100%; }
  .save-bar .actions button { padding: 12px 6px; font-size: 14px; }
  .save-bar p { font-size: 12px; }
  .state-page .actions>*, .state-page .actions button { width: 100%; }
}
@media(prefers-color-scheme: dark) {
  :root { --bg: #211c27; --paper: #302936; --ink: #f1eaf6; --muted: #c0b4c8; --line: #685e6f; --rule: #c0b4c8; --soft: #39303f; --accent: #bd98c9; --accent-ink: #211c27; --violet: #bd98c9; --error: #ff9b89; }
  .draft-copy strong { font-weight: 500; }
}
</style></head><body><a class="skip" href="#main">Skip to content</a><nav class="site-nav" aria-label="Main navigation"><a class="brand" href="${base}/admin/">Writing desk<span>Hugo’s Blog</span></a><a class="back" href="/">Back to blog</a></nav><main id="main">${body}</main><footer>Private drafts stay out of GitHub until you publish. A GitHub commit starts the normal Cloudflare build; it does not mean the post is live yet.</footer></body></html>`;
}

function deskHeader(base, existing = false) {
  return `<header class="intro"><div><p class="eyebrow">A little room to write</p><h1>Your writing desk.</h1><p class="muted">Write something new, revise a post, or pick up a private draft.</p></div><a class="button primary" href="${base}/admin/new">New post</a></header><nav class="filters desk-tabs" aria-label="Writing desk views"><a href="${base}/admin/" ${existing ? '' : 'aria-current="page"'}>Drafts &amp; activity</a><a href="${base}/admin/posts" ${existing ? 'aria-current="page"' : ''}>Existing posts</a></nav>`;
}

export function deskPage(drafts, tokens, base, filter, enabled, deleted = false) {
  const visible = filter === 'all' ? drafts : drafts.filter(row => row.status === filter);
  return `${deskHeader(base)}
${deleted ? '<div class="notice" role="status">Draft deleted. Nothing on GitHub was changed.</div>' : ''}
${enabled ? '' : '<div class="notice">Publishing is disabled in this environment. Drafts can still be created and saved privately.</div>'}
<div class="desk-grid"><section aria-labelledby="posts-heading"><div class="section-heading"><h2 id="posts-heading">Your posts</h2><small>Latest ${drafts.length} · Melbourne time</small></div><nav class="filters" aria-label="Filter posts">${[['all', 'All posts'], ['draft', 'Drafts'], ['publishing', 'Needs confirmation'], ['published', 'Sent to GitHub']].map(([key, label]) => `<a href="${base}/admin/?status=${key}" ${filter === key ? 'aria-current="page"' : ''}>${label} <span class="muted">&nbsp;${key === 'all' ? drafts.length : drafts.filter(row => row.status === key).length}</span></a>`).join('')}</nav>
<div class="draft-list">${visible.length ? visible.map(row => {
    const draft = JSON.parse(row.content);
    return `<a class="draft-row" href="${base}/admin/drafts/${row.id}"><div class="draft-copy">${badge(row.status)}<strong>${escape(draft.title)}</strong><small>Edited <time datetime="${escape(row.updated_at)}">${escape(dateLabel(row.updated_at))}</time></small></div></a>`;
  }).join('') : `<div class="empty"><p class="eyebrow">${drafts.length ? 'All clear' : 'A fresh page'}</p><h2>${drafts.length ? 'Nothing in this view.' : 'Every post starts somewhere.'}</h2><p class="muted">${drafts.length ? 'Choose another filter, or start a new post.' : 'Write directly here or send a private draft from iA Writer. Nothing goes public until you choose.'}</p><a class="button" href="${base}/admin/new">Write a new post</a></div>`}</div></section>
<aside><section class="panel" aria-labelledby="apps-heading"><h2 id="apps-heading">Connected apps</h2>${tokens.length ? tokens.map(token => `<div class="token"><strong>iA Writer</strong><small>Connected ${new Date(token.created_at * 1000).toISOString().slice(0, 10)}<br>Expires ${new Date(token.expires_at * 1000).toISOString().slice(0, 10)}</small><form method="post" action="${base}/admin/tokens/${token.hash}/revoke"><button>Disconnect</button></form></div>`).join('') : '<p class="muted">No apps connected. You can write here without one.</p>'}<details><summary>Connect iA Writer</summary><p class="muted">In iA Writer, add a Micropub account with this website URL, then approve it here:</p><pre>${escape(base)}/</pre><p class="muted">Text and Markdown only for now. Hugo shortcodes are kept as written.</p></details></section><div class="side-note"><p>Saving stays private. “Publish to blog” sends your post to GitHub; Cloudflare takes it live after a successful build.</p></div></aside></div>`;
}

export function postsPage(posts, base, query) {
  const visible = posts.filter(post => [post.title, post.filename, ...post.tags].join('\n').toLowerCase().includes(query.toLowerCase()));
  return `${deskHeader(base, true)}<p class="muted">Open a post to make a private revision. Nothing changes on the blog until you publish an update.</p>
<form class="post-search" method="get" action="${base}/admin/posts" role="search"><label class="skip" for="post-search">Search posts</label><input id="post-search" type="search" name="q" value="${escape(query)}" placeholder="Title, tag or filename…" maxlength="150"><button>Search</button></form>
<div class="section-heading"><h2>Existing posts</h2><small>${visible.length} of ${posts.length} files · Newest first</small></div><p class="muted">Sorted by post date · Melbourne time. Original filenames and repository visibility are preserved.</p>
<div class="draft-list">${visible.length ? visible.map(post => `<form method="post" action="${base}/admin/posts/${post.filename}"><button class="draft-row"><span class="draft-copy"><span class="badge ${post.draft ? 'draft' : ''}">${post.date ? post.draft ? 'Repository draft' : Date.parse(post.date) > Date.now() ? 'Future-dated' : 'Public post' : 'Metadata unavailable'}</span><strong>${escape(post.title)}</strong>${post.date ? `<small><time datetime="${escape(post.date)}">${escape(dateLabel(post.date))}</time></small>` : '<small>Date unavailable · Listed last</small>'}<small>${escape(post.filename)}</small>${post.tags.length ? `<small>Tags: ${post.tags.map(escape).join(' · ')}</small>` : ''}<small>Open private revision</small></span></button></form>`).join('') : `<div class="empty"><h2>${query ? 'No matching posts.' : 'No posts here yet.'}</h2><p class="muted">${query ? 'Try a different search, or clear the search to see every post.' : 'Create a new post from the writing desk.'}</p><a class="button" href="${base}/admin/posts">Clear search</a></div>`}</div>`;
}

export function discovery(base) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow,noarchive"><title></title>
<link rel="micropub" href="${base}/micropub"><link rel="authorization_endpoint" href="${base}/auth"><link rel="token_endpoint" href="${base}/token"><link rel="indieauth-metadata" href="${base}/metadata"></head><body></body></html>`;
}

export function draftPage(row, base, enabled) {
  const draft = JSON.parse(row.content);
  const isNew = row.isNew;
  const source = row.source;
  const sourceURL = source ? `https://github.com/${source.repository}/blob/${encodeURIComponent(source.branch)}/${source.path}` : '';
  const conflict = row.conflict ? `<div class="notice error" role="alert"><p>${escape(row.conflict)} <a href="${escape(sourceURL)}">Compare with the GitHub file</a>.</p>${row.status === 'draft' ? `<p>Your saved revision stays here. Open the latest file separately, then copy across the edits you want to keep.</p><form method="post" target="_blank" rel="noopener" action="${base}/admin/posts/${escape(source.path.split('/').at(-1))}"><input type="hidden" name="from" value="${row.id}"><button>Open latest in a new tab</button></form>` : ''}</div>` : '';
  const path = isNew ? `${base}/admin/new` : `${base}/admin/drafts/${row.id}`;
  const back = `<a class="breadcrumb" href="${base}/admin/">All posts</a>`;
  const frontMatter = isNew ? '' : row.postError ? `<p class="notice">${escape(row.postError)}</p>` : row.postFile === undefined ? '' : `<details class="review-source"><summary>Generated post file · source review</summary><p class="muted">From the last saved version. Save your changes to refresh this source; this is not a rendered Hugo preview.</p><pre>${escape(row.postFile)}</pre></details>`;
  if (row.confirmDelete) return `${back}<section class="state-page"><p class="eyebrow">${source ? 'Discard private revision' : 'Delete private draft'}</p><h1>Delete this ${source ? 'revision' : 'draft'}?</h1><p><strong>${escape(draft.title)}</strong></p><div class="notice error">This permanently deletes the saved ${source ? 'revision and its private baseline' : 'draft'}. This cannot be undone. ${source ? 'The original post on GitHub and your blog will stay unchanged.' : 'Nothing on GitHub or your blog will be deleted.'}</div><form method="post" action="${path}/delete"><input type="hidden" name="version" value="${row.version}"><div class="actions"><a class="button" href="${path}">Keep ${source ? 'revision' : 'draft'}</a><button class="primary" name="confirm" value="delete">Delete ${source ? 'revision' : 'draft'} permanently</button></div></form></section>`;
  if (row.status === 'published') return `${back}<section class="state-page"><p>${badge(row.status)}</p><h1>${escape(draft.title)}</h1><div class="notice" role="status">${source ? 'Your update is committed. Changes to public posts go live after a successful build; repository drafts stay unpublished.' : 'Your post is committed. Cloudflare will publish it after a successful build.'}</div><div class="actions"><a class="button primary" href="${escape(row.github_url)}">View file on GitHub</a>${source ? '' : `<a class="button" href="/post/${escape(draft.slug)}/">Open post URL</a>`}<form method="post" action="${base}/admin/posts/${source ? escape(source.path.split('/').at(-1)) : `${escape(draft.slug)}.md`}"><button>Edit this post</button></form><a class="button" href="${base}/admin/new">Write another post</a></div>${frontMatter}</section>`;
  if (row.status === 'publishing') return `${back}<section class="state-page"><p>${badge(row.status)}</p><h1>${escape(draft.title)}</h1>${conflict}<div class="notice">This draft is frozen while we confirm whether GitHub received it. Retry safely: an identical existing file is accepted${source ? '; an update only replaces the exact GitHub version you opened' : ', but a different post is never overwritten'}.</div><form method="post" action="${path}/publish"><input type="hidden" name="version" value="${row.version}"><button class="primary" ${enabled ? '' : 'disabled'}>Check and retry publication</button></form>${enabled ? '' : '<p class="notice">Publishing is disabled in this environment. Retry when it is enabled.</p>'}${frontMatter}</section>`;
  return `${back}<header><p class="eyebrow">${source ? 'Private revision · Original unchanged' : isNew ? 'A fresh page' : 'Private draft · Not published'}</p><h1>${source ? 'A new chapter.' : isNew ? 'What’s on your mind?' : 'Make it yours.'}</h1><p class="muted">Write in Markdown. Save privately, or publish when it feels ready. No autosave — save before leaving.</p></header>
${source ? `<div class="notice">Editing <code>${escape(source.path)}</code>. The original filename, URL, language and extra Hugo settings are preserved. <a href="${escape(sourceURL)}">View original on GitHub</a>.</div>` : ''}
${conflict}
${row.saved ? `<div class="notice" role="status">${source ? 'Revision' : 'Draft'} saved. Still private — nothing sent to GitHub.</div>` : ''}
${row.error ? `<div class="notice error" role="alert">${escape(row.error)} Your edits are kept below; correct the field and save again.</div>` : ''}
${enabled ? '' : '<div class="notice">Publishing is disabled in this environment. You can review and save drafts, but no GitHub writes are possible.</div>'}
<form method="post" action="${path}"><input type="hidden" name="${isNew ? 'id' : 'version'}" value="${isNew ? row.id : row.version}">
<div class="editor-grid"><section class="panel editor" aria-label="Post content"><label for="title">Post title</label><input class="title" id="title" name="title" required maxlength="200" placeholder="Give this a title…" value="${escape(draft.title)}"><div class="writing-label"><label for="body">Markdown</label><small>Hugo shortcodes welcome</small></div><textarea class="source" id="body" name="body" rows="16" ${source ? '' : 'required'} spellcheck="true" aria-describedby="body-help" placeholder="Start with a thought…">
${escape(draft.body)}</textarea><small id="body-help">Just the body — post details become Hugo front matter for you.</small></section>
<aside class="panel settings" aria-labelledby="settings-heading"><h2 id="settings-heading">Post details</h2><div><label for="slug">URL slug${source ? ' · locked' : ''}</label><input id="slug" name="slug" ${source ? 'readonly' : ''} ${isNew ? '' : 'required'} pattern="[a-z0-9]+(-[a-z0-9]+)*" maxlength="100" autocapitalize="none" spellcheck="false" placeholder="Generated from your title" value="${escape(draft.slug)}" aria-describedby="slug-help"><small id="slug-help">${source ? 'Kept unchanged to preserve the existing URL.' : isNew ? 'Leave blank to generate from the title when saved.' : `/post/${escape(draft.slug)}/`}</small></div>
<div><label for="date">Post date (with timezone)</label><input id="date" name="date" required value="${escape(draft.date)}" aria-describedby="date-help"><small id="date-help">RFC3339, e.g. 2026-12-04T09:00:00+11:00. Future dates aren’t supported.</small></div>
<div class="wide"><label for="description">Description</label><textarea id="description" name="description" rows="3" maxlength="1000" placeholder="A short introduction for previews…">
${escape(draft.description)}</textarea></div>
<div><label for="tags">Tags</label><textarea id="tags" name="tags" rows="2" placeholder="travel&#10;thoughts" aria-describedby="tags-help">${escape(draft.tags.join('\n'))}</textarea><small id="tags-help">One per line · optional</small></div><div><label for="cover">Cover image</label><input id="cover" name="cover" value="${escape(draft.cover)}" placeholder="https://… or /images/…"><small>Existing image URL or path · optional</small></div><label class="check wide"><input type="checkbox" name="toc" value="true" ${draft.toc ? 'checked' : ''}>Show table of contents</label></aside></div>
<div class="save-bar"><p>${source ? 'Your changes stay private until published.' : isNew ? 'A new post. Not saved yet.' : 'Private until you publish.'}</p><div class="actions"><button name="intent" value="save">Save ${source ? 'revision' : 'draft'}</button><button class="primary" name="intent" value="publish" ${enabled ? '' : 'disabled'}>Publish ${source ? 'update' : 'to blog'}</button></div></div><p class="publication-note">${source ? `Publishing updates <code>${escape(source.path)}</code> only if its GitHub version is unchanged. Existing repository drafts keep their draft flag.` : `Publish saves these fields and creates ${draft.slug ? `<code>content/post/${escape(draft.slug)}.md</code>` : 'a new post file'} on GitHub.`} A successful Cloudflare build makes it live${source ? ' if the post is public' : ''}.</p></form>${isNew ? '' : `<p><a class="button" href="${path}/delete">Delete ${source ? 'revision' : 'draft'}</a></p>`}${frontMatter}`;
}
