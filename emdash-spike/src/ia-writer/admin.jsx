import React, { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo';
import { apiFetch } from 'emdash/plugin-utils';

async function api(path, body) {
  const response = await apiFetch('/ia-writer/admin/' + path, { cache: 'no-store',
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error_description || 'Could not load iA Writer. Check its plugin settings.');
  return value;
}

export default function Writer() {
  const [desk, setDesk] = useState(null), [error, setError] = useState('');
  const [name, setName] = useState('iA Writer on iPhone'), [key, setKey] = useState('');
  const [pending, setPending] = useState(null), [busy, setBusy] = useState(false);
  async function load() { setDesk(await api('tokens')); }
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const value = await api('tokens');
        if (active) setDesk(value);
        const connection = await api('pending');
        if (connection.request) {
          await api('connection?request=' + connection.request);
          if (active) setPending(connection.request);
        }
      } catch (cause) { if (active) setError(cause.message); }
    })();
    return () => { active = false; };
  }, []);
  async function run(action) {
    setBusy(true); setError('');
    try { await action(); } catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  return <main className="mx-auto max-w-3xl space-y-6 p-6">
    <header><h1 className="text-2xl font-semibold">iA Writer</h1>
      <p className="mt-2 text-muted-foreground">Send Markdown to a private EmDash draft. Review and publish here when you are ready.</p></header>
    {error && <p role="alert" className="rounded border border-red-400 p-3">{error}</p>}
    {pending && <section className="space-y-3 rounded-lg border p-5" aria-label="App approval">
      <h2 className="text-lg font-semibold">Connect iA Writer</h2>
      <p>Allow <code>https://ia.net/writer</code> to create private drafts? It cannot read, edit, delete or publish your posts.</p>
      <p className="break-all text-sm">Return address: https://ia.net/writer/indieauth/redirect</p>
      <Button variant="primary" disabled={busy} onClick={() => run(async () => {
        const result = await api('approve', { request: pending });
        window.location.assign(result.redirect);
      })}>Approve and return to iA Writer</Button>
    </section>}
    {desk && <>
      <section className="space-y-3 rounded-lg border p-5">
        <h2 className="text-lg font-semibold">Connect from your writing app</h2>
        <p>In iA Writer, add a Micropub account using this website URL. Choose browser authorization or paste a draft-only key below.</p>
        <code className="block break-all rounded bg-muted p-3">{desk.identity}</code>
        <p>Set the account format to <strong>Markdown</strong>. Each changed submission creates a new draft; an identical resend reopens its first draft without replacing your edits.</p>
      </section>
      <section className="space-y-4 rounded-lg border p-5">
        <h2 className="text-lg font-semibold">Draft-only keys</h2>
        <p>Keys expire after 90 days. You can revoke one at any time. They do not grant access to the EmDash API.</p>
        <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
          event.preventDefault(); void run(async () => { const issued = await api('tokens', { name }); setKey(issued.token); await load(); });
        }}>
          <label className="flex min-w-48 flex-1 flex-col gap-1">Key name
            <input className="rounded border bg-background px-3 py-2" value={name} maxLength={100} required onChange={event => setName(event.target.value)} /></label>
          <Button type="submit" variant="primary" disabled={busy}>Create key</Button>
        </form>
        {key && <div role="status" className="space-y-2 rounded border p-3">
          <p>Copy this key now. It will not be shown again.</p>
          <input aria-label="New draft-only key" className="w-full rounded border bg-background p-2 font-mono text-sm" readOnly value={key} onFocus={event => event.target.select()} />
          <Button onClick={() => setKey('')}>Hide key</Button>
        </div>}
        {!desk.tokens.length ? <p>No connected keys yet.</p> : <ul className="divide-y">{desk.tokens.map(token => <li key={token.id} className="flex items-center justify-between gap-4 py-3">
          <div><p className="font-medium">{token.name}</p><p className="text-sm text-muted-foreground">Expires {new Date(token.expiresAt * 1000).toLocaleDateString('en-AU', { timeZone: 'Australia/Melbourne' })}</p></div>
          <Button disabled={busy} aria-label={'Revoke ' + token.name} onClick={() => run(async () => {
            await api('revoke', { id: token.id }); setKey(''); await load();
          })}>Revoke</Button>
        </li>)}</ul>}
        {desk.hasMore && <p>Showing the first 100 active keys.</p>}
      </section>
    </>}
  </main>;
}

export const pages = { '/connections': Writer };
