import React, { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo';
import { apiFetch } from 'emdash/plugin-utils';

export default function Openring() {
  const [state, setState] = useState(null), [feeds, setFeeds] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function load(save) {
    setBusy(true); setError('');
    try {
      const response = await apiFetch('/_emdash/api/plugins/openring/' + (save ? 'refresh' : 'feeds'), {
        cache: 'no-store', ...(save ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feeds }) } : {}),
      });
      const { data } = await response.json();
      if (data?.error) { setError(data.error); return; }
      setFeeds(data.feeds.join('\n'));
      setState(data);
    } catch {
      setError('Could not load Openring. Reload the page and try again.');
    } finally { setBusy(false); }
  }
  useEffect(() => { void load(false); }, []);
  return <main className="mx-auto max-w-3xl space-y-6 p-6">
    <header><h1 className="text-2xl font-semibold">Openring</h1>
      <p className="mt-2 text-muted-foreground">“On the web” shows the five newest articles across your feeds, one per feed. It refreshes daily at 03:17 UTC.</p></header>
    {state && <section className="space-y-3 rounded-lg border p-5">
      <label className="block text-lg font-semibold" htmlFor="feeds">RSS and Atom feeds</label>
      <p id="hint" className="text-sm">One URL per line, up to 24. Clear the list to hide the section.</p>
      <textarea className="block w-full rounded border bg-transparent p-3 font-mono text-sm" id="feeds" rows={13} aria-describedby="hint"
        spellCheck={false} disabled={busy} value={feeds} onChange={event => setFeeds(event.target.value)} />
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" disabled={busy} onClick={() => load(true)}>{busy ? 'Refreshing…' : 'Save and refresh'}</Button>
        <span className="text-sm text-muted-foreground" role="status">{state.checked ? `Last checked ${new Date(state.checked).toLocaleString()}` : 'No refresh yet'}</span>
      </div>
    </section>}
    {error && <p role="alert" className="rounded border border-red-400 p-3">{error}</p>}
    {state?.failed.length > 0 && <section className="space-y-2 rounded-lg border border-amber-500 p-4">
      <h2 className="font-semibold">Couldn’t refresh {state.failed.length} of {state.feeds.length} feeds</h2>
      <p className="text-sm">Openring kept the previous article for each feed where available.</p>
      <ul className="break-all font-mono text-sm">{state.failed.map(url => <li key={url}>{url}</li>)}</ul>
    </section>}
  </main>;
}

export const pages = { '/feeds': Openring };
