import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo';
import { apiFetch } from 'emdash/plugin-utils';
import Library from './library.jsx';
import './admin.css';

const prefix = '/_emdash/api/plugins/photo-studio/';
const transferKey = 'photo-studio-transfer-v1';
const labels = { queued: 'Queued', running: 'Processing', committing: 'Saving private draft',
  succeeded: 'Private draft', rejected: 'Rejected', paused: 'Paused' };
async function api(route, body) {
  const response = await apiFetch(prefix + route, { cache: 'no-store',
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error === 'photo_studio_unavailable'
    ? 'Photo Studio is unavailable. Retry with the same file; your upload ID is retained.'
    : `Photo Studio: ${typeof value.error === 'string' ? value.error.replaceAll('_', ' ') : `request failed (${response.status})`}.`),
    { status: response.status, code: value.error });
  return value;
}
function putPart(url, bytes, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.timeout = 120_000;
    xhr.onabort = () => reject(new DOMException('Transfer cancelled. Its receipt is retained for resume.', 'AbortError'));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onerror = xhr.ontimeout = () => reject(new Error('Transfer interrupted. Choose the same file to resume.'));
    xhr.onload = () => {
      const etag = xhr.getResponseHeader('ETag');
      if (xhr.status !== 200 || !etag) return reject(new Error('Part was not acknowledged. Choose the same file to resume.'));
      resolve(etag.replaceAll('"', ''));
    };
    signal.throwIfAborted(); signal.addEventListener('abort', abort, { once: true });
    xhr.send(bytes);
  });
}

function Studio() {
  const [jobs, setJobs] = useState([]), [cursor, setCursor] = useState(0), [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState(''), [progress, setProgress] = useState(null), [error, setError] = useState('');
  const [pending, setPending] = useState(null), [preview, setPreview] = useState(null), [previewBusy, setPreviewBusy] = useState(false);
  const liveJobs = useRef(jobs), previewVersion = useRef(0), mounted = useRef(true), transfer = useRef(null);
  liveJobs.current = jobs;
  const merge = job => setJobs(rows => [...rows.filter(row => row.id !== job.id), job].sort((a, b) => b.createdAt - a.createdAt));
  async function load(after = cursor) {
    setLoading(true); setError('');
    try {
      const page = await api(`jobs/list?after=${after}`);
      setJobs(rows => [...new Map([...rows, ...page.jobs].map(job => [job.id, job])).values()].sort((a, b) => b.createdAt - a.createdAt));
      setCursor(page.nextCursor); setMore(page.jobs.length === 25);
    } catch (cause) { setError(cause.message); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    try { setPending(JSON.parse(sessionStorage.getItem(transferKey) || 'null')); } catch { /* No retained transfer. */ }
    void load(0);
    let polling = false;
    const timer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        for (const job of liveJobs.current.filter(job => !['succeeded', 'rejected', 'paused', 'cancelled'].includes(job.state))) {
          const fresh = await api(`jobs/status?requestId=${job.id}`);
          if (mounted.current) merge(fresh);
        }
      } catch (cause) { if (mounted.current) setError(cause.message); }
      finally { polling = false; }
    }, 1500);
    return () => { mounted.current = false; clearInterval(timer); previewVersion.current++; transfer.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!preview?.url) return;
    const timer = setTimeout(() => {
      previewVersion.current++;
      setPreview(value => value ? { ...value, url: null } : null);
    }, Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);

  async function uploadFiles(files) {
    if (!files.length || transfer.current) return;
    const controller = new AbortController(); transfer.current = controller;
    setError(''); setBusy(true); setProgress(null);
    try {
      for (const file of files) {
        controller.signal.throwIfAborted();
        await upload(file, controller.signal);
      }
      setPhase(`${files.length} file${files.length === 1 ? '' : 's'} accepted. Processing continues even if you leave this page.`);
    } catch (cause) {
      setError(cause.name === 'AbortError' ? 'Transfers stopped. Accepted jobs continue; the current file can be resumed.' : cause.message);
      setPhase('');
    } finally { transfer.current = null; setBusy(false); setProgress(null); }
  }
  async function upload(file, signal) {
    setProgress(null); setPhase(`Checking ${file.name}…`);
    try {
      const video = /\.(mp4|mov)$/i.test(file.name);
      if (!/\.(jpe?g|png|mp4|mov)$/i.test(file.name) || !file.size || file.size > (video ? 512 : 30) * 1024 * 1024)
        throw new Error('Choose a JPEG or PNG up to 30 MiB, or MP4 / MOV up to 512 MiB.');
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))]
        .map(value => value.toString(16).padStart(2, '0')).join('');
      signal.throwIfAborted();
      let receipt = JSON.parse(sessionStorage.getItem(transferKey) || 'null');
      if (receipt && (receipt.filename !== file.name || receipt.sourceBytes !== file.size || receipt.sourceSha256 !== hash))
        throw new Error(`Choose ${receipt.filename} to resume, or forget that transfer before starting another.`);
      receipt ??= { requestId: `${Date.now()}-${crypto.randomUUID().replaceAll('-', '')}`,
        filename: file.name, sourceBytes: file.size, sourceSha256: hash, parts: [] };
      // Persist before sending anything. Never persist signed capabilities.
      sessionStorage.setItem(transferKey, JSON.stringify(receipt)); setPending(receipt);
      const { parts, ...input } = receipt;
      const plan = await api('uploads/create', input);
      let job = plan.job;
      if (!job) {
        // Finalization may already have completed the original before its response was lost.
        let recovered;
        if (parts.length === plan.partCount) recovered = await api('uploads/finalize', { requestId: receipt.requestId, parts });
        if (recovered) job = recovered;
        else {
          let sent = parts.reduce((bytes, part) => bytes + Math.min(plan.partSize, file.size - (part.partNumber - 1) * plan.partSize), 0);
          setPhase(`Uploading ${file.name}…`); setProgress(sent / file.size);
          const remaining = Array.from({ length: plan.partCount }, (_, i) => i + 1).filter(number => !parts.some(part => part.partNumber === number));
          const inflight = new Map();
          const report = () => setProgress((sent + [...inflight.values()].reduce((sum, bytes) => sum + bytes, 0)) / file.size);
          const lanes = Array.from({ length: Math.min(3, remaining.length) }, async () => {
            while (remaining.length) {
              signal.throwIfAborted();
              const number = remaining.shift(), blob = file.slice((number - 1) * plan.partSize, number * plan.partSize);
              let etag;
              for (let attempt = 0; attempt < 3; attempt++) {
                signal.throwIfAborted();
                try {
                  const capability = await api('uploads/part', { requestId: receipt.requestId, partNumber: number });
                  etag = await putPart(capability.url, blob, bytes => { inflight.set(number, bytes); report(); }, signal);
                  break;
                } catch (cause) { if (signal.aborted || attempt === 2 || cause.status < 500) throw cause; }
              }
              parts.push({ partNumber: number, etag }); parts.sort((a, b) => a.partNumber - b.partNumber);
              sessionStorage.setItem(transferKey, JSON.stringify(receipt)); setPending({ ...receipt });
              sent += blob.size; inflight.delete(number); report();
            }
          });
          const results = await Promise.allSettled(lanes);
          const failed = results.find(result => result.status === 'rejected');
          if (failed) throw failed.reason;
          signal.throwIfAborted();
          setPhase('Finalizing upload…');
          job = await api('uploads/finalize', { requestId: receipt.requestId, parts });
        }
      }
      merge(job); sessionStorage.removeItem(transferKey); setPending(null);
      setPhase('Upload accepted. Processing continues even if you leave this page.'); setProgress(null);
    } catch (cause) { throw cause; }
  }
  async function showPreview(job) {
    const version = ++previewVersion.current;
    setPreviewBusy(true); setPreview({ job, url: null, loading: true }); setError('');
    try {
      const capability = await api('photos/preview', { photoId: job.photoId, variant: job.kind === 'video' ? 'video.mp4' : '1280.jpg' });
      if (version === previewVersion.current) setPreview({ job, ...capability });
    } catch (cause) {
      if (version === previewVersion.current) { setError(cause.message); setPreview({ job, url: null }); }
    } finally { if (version === previewVersion.current) setPreviewBusy(false); }
  }
  async function retry(job) {
    setError('');
    try { merge(await api('jobs/retry', { requestId: job.id })); }
    catch (cause) { setError(cause.message); }
  }
  return <section className="photo-studio" aria-label="Photo Studio">
    <header className="studio-heading"><div><p className="studio-eyebrow">OWNER WORKSPACE</p><h1>Photo Studio</h1>
      <p>Upload, process and review. Nothing here is published.</p></div><a href="/_emdash/admin/plugins/photo-studio/library">Open library →</a></header>
    <div className="studio-upload" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void uploadFiles([...event.dataTransfer.files]); }}>
      <h2>Add photos or videos</h2><p>Choose files or drop them here. JPEG / PNG · up to 30 MiB &nbsp; MP4 / MOV · up to 512 MiB</p>
      <label htmlFor="studio-file">{pending ? 'Choose the same file to resume' : 'Choose a file to upload'}</label>
      <input id="studio-file" type="file" multiple accept=".jpg,.jpeg,.png,.mp4,.mov" disabled={busy}
        onChange={event => { void uploadFiles([...event.target.files]); event.target.value = ''; }} />
      {pending && <div className="studio-resume"><p>Retained transfer: <strong>{pending.filename}</strong>. Choose it again after an interruption or reload.</p>
        <Button disabled={busy} onClick={() => { sessionStorage.removeItem(transferKey); setPending(null); }}>Forget transfer</Button>
        <small>Forgetting only clears this tab’s receipt; it does not cancel server work or delete files.</small></div>}
      <p role="status" aria-live="polite">{phase}</p>
      {busy && <progress aria-label="Upload progress" {...(progress === null ? {} : { value: progress, max: 1 })} />}
      {busy && <Button onClick={() => transfer.current?.abort()}>Cancel transfers</Button>}
    </div>
    {error && <p role="alert" className="studio-error">{error}</p>}
    <div className="studio-section-heading"><h2>Uploads & processing</h2><Button disabled={loading} onClick={() => load(0)}>Refresh jobs</Button></div>
    {!jobs.length && <p className="studio-empty">{loading ? 'Loading uploads…' : 'No uploads yet. Your first private draft starts above.'}</p>}
    <ul className="studio-jobs">{jobs.map(job => <li key={job.id} data-state={job.state}>
      <div><strong>{job.kind === 'video' ? 'Video' : 'Photo'} · {job.photoId.slice(0, 8)}</strong>
        <p>{new Date(job.createdAt).toLocaleString()} · Attempt {job.attemptNumber}</p>
        {job.error && <p className="studio-error">{job.error.replaceAll('_', ' ')}</p>}</div>
      <span className={`studio-state studio-state-${job.state}`}>{labels[job.state] || job.state}</span>
      <div className="studio-actions">{job.state === 'succeeded' && <Button disabled={previewBusy} onClick={() => showPreview(job)}>Preview {job.kind === 'video' ? 'video' : 'photo'}</Button>}
        {['paused', 'rejected'].includes(job.state) && <Button onClick={() => retry(job)}>Retry processing</Button>}</div>
    </li>)}</ul>
    {more && <Button disabled={loading} onClick={() => load()}>{loading ? 'Loading…' : 'Load more jobs'}</Button>}
    {preview && <section className="studio-preview" aria-label="Private preview">
      <div className="studio-section-heading"><h2>Private preview</h2><Button onClick={() => {
        previewVersion.current++; setPreviewBusy(false); setPreview(null);
      }}>Close preview</Button></div>
      <p>Processed derivative only. This link expires after 60 seconds; refresh to continue viewing.</p>
      {preview.loading ? <p role="status">Loading preview…</p> : preview.url ? (preview.job.kind === 'video'
        ? <video key={preview.url} controls preload="metadata" crossOrigin="anonymous" src={preview.url}
          onError={() => setError('Preview could not load. Refresh the preview to try again.')} />
        : <img src={preview.url} referrerPolicy="no-referrer" alt="Private processed upload"
          onError={() => setError('Preview could not load. Refresh the preview to try again.')} />)
        : <p role="status">Preview expired or unavailable. Refresh to request a new owner-authorized link.</p>}
      <Button disabled={previewBusy} onClick={() => showPreview(preview.job)}>Refresh preview</Button>
    </section>}
  </section>;
}

export const pages = { '/uploads': Studio, '/library': () => <Library api={api} /> };
