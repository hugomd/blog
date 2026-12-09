import React, { useEffect, useRef, useState } from 'react';
import { Button, Dialog } from '@cloudflare/kumo';
import { DndContext, MouseSensor, TouchSensor, KeyboardSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, sortableKeyboardCoordinates, arrayMove, rectSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { decode } from 'blurhash';

const fields = ['Make', 'Camera', 'Lens', 'ISO', 'Shutter', 'Aperture', 'Focal length'];
const actionKey = 'photo-studio-action-v1';
const privateAlbum = album => ['link', 'password'].includes(album.access);
const active = action => ['queued', 'running', 'paused'].includes(action.state);
const name = photo => photo.alt || photo.filename || photo.id.slice(0, 8);
const emptyAlbum = { title: '', slug: '', description: '', photoIds: [], coverId: '', access: 'public', published: false,
  password: '', regenerateLink: false };
const move = (items, index, delta) => {
  const next = [...items], target = index + delta;
  if (target >= 0 && target < next.length) [next[index], next[target]] = [next[target], next[index]];
  return next;
};

const placeholders = new Map();
function Thumbnail({ photo, api }) {
  const element = useRef(), [url, setUrl] = useState(null), [background, setBackground] = useState('');
  useEffect(() => {
    let timer, alive = true;
    const observer = new IntersectionObserver(async entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      if (photo.blurhash) {
        try {
          let value = placeholders.get(photo.blurhash);
          if (!value) {
            const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 24;
            canvas.getContext('2d').putImageData(new ImageData(decode(photo.blurhash, 32, 24), 32, 24), 0, 0);
            value = canvas.toDataURL();
            if (placeholders.size >= 200) placeholders.delete(placeholders.keys().next().value);
            placeholders.set(photo.blurhash, value);
          }
          setBackground(value);
        } catch { /* Older photos may not have a valid placeholder. */ }
      }
      try {
        const preview = await api('photos/preview', { photoId: photo.id, variant: '640.jpg' });
        if (alive) {
          setUrl(preview.url);
          timer = setTimeout(() => { setUrl(null); observer.observe(element.current); }, Math.max(0, preview.expiresAt - Date.now()));
        }
      } catch { /* The labelled item remains editable when its private thumbnail is unavailable. */ }
    }, { rootMargin: '100px' });
    observer.observe(element.current);
    return () => { alive = false; clearTimeout(timer); observer.disconnect(); };
  }, [photo.id, photo.blurhash, api]);
  return <span className="studio-thumb" ref={element} style={{ backgroundImage: background ? `url(${background})` : undefined }}>
    {url ? <img src={url} alt="" referrerPolicy="no-referrer" /> : <span>{photo.kind === 'video' ? 'Video' : 'Photo'}</span>}</span>;
}

function PhotoCard({ photo, reorder, position, api, children }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: photo.id, disabled: !reorder });
  return <article ref={setNodeRef} className={`studio-card${isDragging ? ' studio-card-dragging' : ''}`} style={{ transform: CSS.Transform.toString(transform), transition, zIndex: isDragging ? 3 : undefined }}>
    {reorder ? <button ref={setActivatorNodeRef} className="studio-drag" type="button" {...attributes} {...listeners}
      onContextMenu={event => event.preventDefault()} aria-label={`Reorder ${name(photo)}, position ${position}`}>
      <Thumbnail photo={photo} api={api} /><span>{position} · {name(photo)}</span>
    </button> : <Thumbnail photo={photo} api={api} />}
    {children}
  </article>;
}

export default function Library({ api }) {
  const [data, setData] = useState(null), [tab, setTab] = useState('Library'), [search, setSearch] = useState('');
  const [limit, setLimit] = useState(60), [selected, setSelected] = useState([]), [editor, setEditor] = useState(null);
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [order, setOrder] = useState(null), [retained, setRetained] = useState(null), [preview, setPreview] = useState(null);
  const [orderRevision, setOrderRevision] = useState(null);
  const [returnAlbum, setReturnAlbum] = useState(null), [chooserLimit, setChooserLimit] = useState(60);
  const [dirty, setDirty] = useState(false);
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const dataRef = useRef(data); dataRef.current = data;
  async function load() {
    let result = await api('library/read');
    for (let offset = result.photos.length; offset < result.total; offset += 60) {
      const page = await api(`library/read?offset=${offset}`);
      if (page.revision !== result.revision) throw new Error('Library changed while loading. Refresh to read one consistent revision.');
      result.photos.push(...page.photos);
    }
    setData(result);
  }
  useEffect(() => {
    try { setRetained(JSON.parse(sessionStorage.getItem(actionKey) || 'null')); } catch { /* No receipt. */ }
    void load().catch(cause => setError(cause.message));
    let polling = false;
    const timer = setInterval(async () => {
      if (polling || !dataRef.current?.actions.some(active)) return;
      polling = true;
      try { await load(); } catch (cause) { setError(cause.message); }
      finally { polling = false; }
    }, 1500);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!preview?.url) return;
    const timer = setTimeout(() => setPreview(value => value ? { ...value, url: null } : null), Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);
  const locked = busy || !!retained || data?.actions.some(active);
  async function perform(fn) {
    setBusy(true); setError(''); setNotice('');
    try { await fn(); await load(); }
    catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }
  async function save(event) {
    event.preventDefault();
    await perform(async () => {
      await api('library/change', { ...editor.value, action: editor.type, revision: editor.revision,
        ...(editor.type === 'photo' ? { photoId: editor.value.id, tags: editor.value.tagText.split(',').map(value => value.trim()).filter(Boolean) }
          : { albumId: editor.value.id || '' }) });
      setDirty(false);
      if (returnAlbum) {
        const fresh = await api('library/read');
        setEditor({ type: 'album', revision: fresh.revision, value: { ...fresh.albums.find(album => album.id === returnAlbum), password: '', regenerateLink: false } });
        setReturnAlbum(null);
      } else setEditor(null);
      setNotice('Saved privately. Publish changes to update the galleries.');
    });
  }
  async function action(kind, retryInput) {
    const input = retryInput || { revision: data.revision, requestId: `${Date.now()}-${crypto.randomUUID().replaceAll('-', '')}`,
      action: kind, ...(!['publish', 'republish'].includes(kind) ? { photoIds: selected } : {}) };
    if (!retryInput && !window.confirm(kind === 'delete' ? `Permanently delete ${selected.length} selected files and their originals? This cannot be undone.`
      : kind === 'archive' ? `Archive ${selected.length} files now, including removal from live and historical galleries?`
      : `${kind === 'publish' ? 'Publish all saved photo and album changes' : kind} now?`)) return;
    await perform(async () => {
      sessionStorage.setItem(actionKey, JSON.stringify(input)); setRetained(input);
      try { await api('library/actions', input); }
      catch (cause) {
        // A validated rejection did not accept this intent. Network/5xx failures
        // retain the immutable receipt until the same request is reconciled.
        if ([400, 409, 413, 429].includes(cause.status) && cause.code !== 'request_conflict') {
          sessionStorage.removeItem(actionKey); setRetained(null);
        }
        throw cause;
      }
      sessionStorage.removeItem(actionKey); setRetained(null); setSelected([]);
      setNotice('Accepted durably. You can leave this page while the action finishes.');
    });
  }
  function editPhoto(photo, fromAlbum = false) {
    if (dirty && !window.confirm('Discard unsaved edits?')) return;
    setDirty(false); setError('');
    setReturnAlbum(fromAlbum ? editor.value.id : null);
    setEditor({ type: 'photo', revision: data.revision, value: { ...photo, tagText: photo.tags.join(', '),
      albumIds: data.albums.filter(album => album.photoIds.includes(photo.id)).map(album => album.id) } });
  }
  function editAlbum(album = emptyAlbum) {
    if (dirty && !window.confirm('Discard unsaved edits?')) return;
    setDirty(false); setError('');
    setReturnAlbum(null); setChooserLimit(60);
    setEditor({ type: 'album', revision: data.revision, value: { ...album, password: '', regenerateLink: false } });
  }
  function closeEditor() {
    if (busy || (dirty && !window.confirm('Discard unsaved edits?'))) return;
    setEditor(null); setReturnAlbum(null); setDirty(false);
  }
  function set(field, value) { setDirty(true); setEditor(current => ({ ...current, value: { ...current.value, [field]: value } })); }
  const input = (field, label, type = 'text') => <label>{label}{['caption', 'description'].includes(field)
    ? <textarea rows={3} value={editor.value[field] || ''} onChange={event => set(field, event.target.value)} />
    : <input type={type} value={editor.value[field] || ''} onChange={event => set(field, event.target.value)} />}</label>;
  const photoById = id => data.photos.find(photo => photo.id === id);
  const publicPhoto = photo => !photo.archived && !photo.deleting && (photo.published || data.albums.some(album => album.published && !privateAlbum(album) && album.photoIds.includes(photo.id)));
  const sortDate = (ids, newest) => [...ids].sort((a, b) => {
    const x = photoById(a).capturedDate, y = photoById(b).capturedDate;
    return !x || !y ? (x ? -1 : y ? 1 : 0) : (newest ? -1 : 1) * x.localeCompare(y);
  });
  const previewPhoto = photo => perform(async () => {
    const result = await api('photos/preview', { photoId: photo.id, variant: photo.kind === 'video' ? 'video.mp4' : '1280.jpg' });
    setPreview({ ...result, photo });
  });
  if (!data) return <section className="photo-studio"><h1>Photo Studio</h1><p role={error ? 'alert' : 'status'}>{error || 'Loading library…'}</p><Button onClick={() => perform(load)}>Retry</Button></section>;
  const ranks = new Map((order || data.photostreamOrder).map((id, i) => [id, i + 1]));
  const stream = data.photos.filter(publicPhoto).sort((a, b) => (ranks.get(a.id) || 0) - (ranks.get(b.id) || 0) || b.uploadedAt.localeCompare(a.uploadedAt));
  const reordering = tab === 'Photostream' && order !== null;
  const shown = (tab === 'Photostream' ? stream : data.photos.filter(photo => tab === 'Archived' ? photo.archived : !photo.archived))
    .filter(photo => reordering || `${name(photo)} ${photo.caption} ${photo.tags.join(' ')}`.toLowerCase().includes(search.toLowerCase()));
  return <section className="photo-studio studio-library">
    <header className="studio-heading"><div><p className="studio-eyebrow">OWNER WORKSPACE</p><h1>Photo Studio</h1><p>Private edits. Explicit publication.</p></div>
      <a href="/_emdash/admin/plugins/photo-studio/uploads">Upload photos & videos →</a></header>
    <nav className="studio-tabs" aria-label="Photo Studio sections">{['Library', 'Photostream', 'Albums', 'Archived', 'Actions'].map(value =>
      <Button key={value} aria-pressed={tab === value} onClick={() => { setTab(value); setSelected([]); setLimit(60); }}>{value}</Button>)}</nav>
    <div className="studio-toolbar"><Button disabled={busy} onClick={() => perform(load)}>Refresh library</Button>
      <Button disabled={locked || order !== null} onClick={() => action('publish')}>Publish changes</Button><Button disabled={locked || order !== null} onClick={() => action('republish')}>Republish</Button>
      <a href={`${data.galleryURL}/`} target="_blank" rel="noreferrer">View photostream ↗</a></div>
    <details className="studio-diff"><summary>Publication preview · draft revision {data.revision} · live {data.liveRevision ?? 'not published'}</summary>
      {Object.entries(data.publication).map(([audience, value]) => <p key={audience}>{audience === 'public' ? 'Public' : 'Protected'}: {['photos', 'albums'].map(key =>
        `${value[key].added} added / ${value[key].updated} updated / ${value[key].removed} removed ${key}`).join('; ')}{value.orderChanged ? '; order changed' : ''}</p>)}</details>
    {error && !editor && !reordering && <p role="alert" className="studio-error">{error} Refresh before retrying a conflicted save; unsaved edits are retained.</p>}
    {notice && <p role="status">{notice}</p>}
    {retained && <aside className="studio-upload"><p>An action acknowledgement was lost. Check the same request before submitting another.</p><Button onClick={() => action(retained.action, retained)}>Check submission</Button></aside>}
    {data.actions.some(active) && <p role="status">A library action is {data.actions.find(active).state}. Edits and publication are locked; uploads can still be accepted.</p>}
    {tab === 'Actions' ? <ul className="studio-jobs">{data.actions.map(item => <li key={item.id}><div><strong>{item.kind}</strong><p>{new Date(item.created_at).toLocaleString()}{item.total ? ` · ${item.completed}/${item.total} steps` : ''}</p></div><span>{item.state}{item.error ? ` · ${item.error}` : ''}</span>
      {['queued', 'paused'].includes(item.state) && <Button disabled={busy} onClick={() => perform(() => api('library/control', { requestId: item.id, action: item.state === 'paused' ? 'retry' : 'cancel' }))}>{item.state === 'paused' ? 'Retry action' : 'Cancel waiting action'}</Button>}</li>)}</ul>
      : tab === 'Albums' ? <><Button disabled={locked} onClick={() => editAlbum()}>Create album</Button><ul className="studio-jobs">{data.albums.map(album => <li key={album.id}><div><strong>{album.title}</strong><p>{album.photoIds.length} files · {album.access} · {album.published ? 'Ready for publication' : 'Draft'}</p></div><span /><Button disabled={busy} onClick={() => editAlbum(album)}>Edit album</Button></li>)}</ul></>
      : <>{!reordering && <><label className="studio-search">Search library<input type="search" value={search} onChange={event => { setSearch(event.target.value); setLimit(60); }} /></label>
        <div className="studio-toolbar"><span>{selected.length} selected</span><Button disabled={locked || !selected.length || tab === 'Archived'} onClick={() => perform(() => api('library/change', { action: 'add-to-stream', revision: data.revision, photoIds: selected }))}>Add to photostream</Button>
          <Button disabled={busy || !selected.length} onClick={() => action(tab === 'Archived' ? 'restore' : 'archive')}>{tab === 'Archived' ? 'Restore selected' : 'Archive selected'}</Button>
          <Button disabled={locked || !selected.length} onClick={() => action('delete')}>Delete selected</Button></div></>}
        {tab === 'Photostream' && !reordering && <div className="studio-toolbar"><Button disabled={locked || stream.length < 2} onClick={() => {
          setSearch(''); setSelected([]); setError(''); setNotice(''); setOrderRevision(data.revision); setOrder(stream.map(photo => photo.id));
        }}>Reorder photos</Button></div>}
        {reordering && <p className="studio-order-help">Drag photos into order. On touch screens, press and hold a photo, then drag. With a keyboard, press Space, use the arrow keys, then Space to drop. Save, then publish.</p>}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={({ active, over }) => {
          if (reordering && !locked && over && active.id !== over.id) {
            const ids = stream.map(photo => photo.id);
            setOrder(arrayMove(ids, ids.indexOf(active.id), ids.indexOf(over.id)));
          }
        }}><SortableContext items={shown.slice(0, limit).map(photo => photo.id)} strategy={rectSortingStrategy}>
        <div className={`studio-grid${reordering ? ' studio-order-grid' : ''}`}>{shown.slice(0, limit).map((photo, index) => <PhotoCard key={photo.id} photo={photo} api={api} position={index + 1} reorder={reordering && !locked}>
          {!reordering && <><label><input type="checkbox" checked={selected.includes(photo.id)} onChange={event => setSelected(current => event.target.checked ? [...current, photo.id] : current.filter(id => id !== photo.id))} />{name(photo)}</label>
          <p>{photo.archived ? 'Archived' : publicPhoto(photo) ? 'Public on next publish' : 'Private draft'}{photo.kind === 'video' ? ' · Video' : ''}</p>
          {publicPhoto(photo) && data.albums.some(album => privateAlbum(album) && album.photoIds.includes(photo.id)) && <p className="studio-warning">Also public despite private album membership</p>}
          <div className="studio-toolbar"><Button disabled={busy} onClick={() => editPhoto(photo)}>Details</Button><Button disabled={busy} onClick={() => previewPhoto(photo)}>Preview</Button></div></>}
          {reordering && <div className="studio-toolbar"><Button aria-label={`Move ${name(photo)} earlier`} disabled={index === 0 || locked} onClick={() => setOrder(move(stream.map(photo => photo.id), index, -1))}>↑</Button><Button aria-label={`Move ${name(photo)} later`} disabled={index === stream.length - 1 || locked} onClick={() => setOrder(move(stream.map(photo => photo.id), index, 1))}>↓</Button></div>}
        </PhotoCard>)}</div></SortableContext></DndContext><p>{Math.min(limit, shown.length)} of {shown.length} files</p>{shown.length > limit && <Button onClick={() => setLimit(limit + 60)}>Show more</Button>}
        {reordering && <div className="studio-toolbar studio-order-bar" role="group" aria-label="Save photostream order">
          {error && <p role="alert" className="studio-error">{error} Your order is still here. If the library changed, discard this order, refresh, and reorder again.</p>}
          <label>Sort<select disabled={locked} value="" onChange={event => setOrder(event.target.value === 'upload' ? [] : sortDate(stream.map(photo => photo.id), event.target.value === 'newest'))}>
            <option value="" disabled>Manual order</option><option value="oldest">Oldest capture first</option><option value="newest">Newest capture first</option><option value="upload">Newest upload first</option>
          </select></label>
          <Button disabled={busy} onClick={() => { setOrder(null); setError(''); }}>Discard order</Button>
          <Button disabled={locked} onClick={() => perform(async () => { await api('library/change', { action: 'order', revision: orderRevision, photoIds: order }); setOrder(null); setNotice('Order saved privately. Publish changes to update the photostream.'); })}>Save order</Button>
        </div>}</>}
    {editor && <Dialog.Root open onOpenChange={open => { if (!open) closeEditor(); }}>
      <Dialog className="photo-studio studio-editor-dialog" size="lg">
      <form key={`${editor.type}-${editor.value.id || 'new'}`} className="studio-editor" onSubmit={save}>
      <header className="studio-editor-header">
        <div><Dialog.Title>{editor.type === 'photo' ? 'Photo details' : 'Album editor'}</Dialog.Title>
          <Dialog.Description>{editor.type === 'photo' ? name(editor.value) : editor.value.title || 'New album'}</Dialog.Description></div>
        <Button type="button" disabled={busy} onClick={closeEditor}>Close editor</Button>
      </header>
      <div className="studio-editor-body">
      {editor.value.archived && <p>Restore this photo from Archived before editing.</p>}
      {data.actions.some(active) && <p role="status">Edits are locked while the library action is {data.actions.find(active).state}.</p>}
      <fieldset disabled={locked || (editor.type === 'photo' && editor.value.archived)}>
        {editor.type === 'photo' ? <>{input('alt', 'Alt text')}{input('caption', 'Caption')}{input('location', 'Location')}{input('tagText', 'Tags (comma-separated)')}{input('capturedDate', 'Capture date', 'date')}
          <label><input type="checkbox" checked={editor.value.published} onChange={event => set('published', event.target.checked)} />Publish independently of albums</label>
          <details><summary>Camera metadata</summary><fieldset>{fields.map(field => <label key={field}>{field}<input value={editor.value.exif[field] || ''} onChange={event => set('exif', { ...editor.value.exif, [field]: event.target.value })} /></label>)}</fieldset></details>
          <fieldset><legend>Albums</legend>{data.albums.map(album => <label key={album.id}><input type="checkbox" checked={editor.value.albumIds.includes(album.id)} onChange={event => set('albumIds', event.target.checked ? [...editor.value.albumIds, album.id] : editor.value.albumIds.filter(id => id !== album.id))} />{album.title} ({album.access})</label>)}</fieldset></>
          : <>{input('title', 'Title')}{input('slug', 'URL slug')}{input('description', 'Description')}
            <label>Access<select value={editor.value.access} onChange={event => set('access', event.target.value)}><option value="public">Public</option><option value="link">Private share link</option><option value="password">Password protected</option></select></label>
            {editor.value.access === 'password' && <>{input('password', editor.value.passwordSet ? 'New password (blank keeps current)' : 'Password (12–128 characters)', 'password')}</>}
            {editor.value.access === 'link' && <><label><input type="checkbox" checked={editor.value.regenerateLink} onChange={event => set('regenerateLink', event.target.checked)} />Regenerate link when saved; publish to revoke the old link</label>
              {editor.value.linkToken && <Button type="button" onClick={() => navigator.clipboard.writeText(`${data.galleryURL}/private/${editor.value.id}/#key=${editor.value.linkToken}`).then(() => setNotice('Share link copied. Anyone with it can view the published album.')).catch(() => setError('Clipboard access failed.'))}>Copy private share link</Button>}</>}
            <label><input type="checkbox" checked={editor.value.published} onChange={event => set('published', event.target.checked)} />Include album in next publication</label>
            <label>Cover<select value={editor.value.coverId} onChange={event => set('coverId', event.target.value)}><option value="">First available photo</option>{editor.value.photoIds.map(id => <option key={id} value={id}>{name(photoById(id))}</option>)}</select></label>
            <div className="studio-toolbar"><Button type="button" onClick={() => set('photoIds', sortDate(editor.value.photoIds, false))}>Oldest first</Button><Button type="button" onClick={() => set('photoIds', sortDate(editor.value.photoIds, true))}>Newest first</Button></div>
            <ol className="studio-album-order">{editor.value.photoIds.map((id, index) => <li key={id}><span>{name(photoById(id))}{photoById(id).archived ? ' · Archived' : ''}</span>
              {editor.value.id && <Button type="button" onClick={() => editPhoto(photoById(id), true)}>Edit details</Button>}
              <Button type="button" aria-label={`Move ${name(photoById(id))} earlier`} disabled={!index} onClick={() => set('photoIds', move(editor.value.photoIds, index, -1))}>↑</Button><Button type="button" aria-label={`Move ${name(photoById(id))} later`} disabled={index === editor.value.photoIds.length - 1} onClick={() => set('photoIds', move(editor.value.photoIds, index, 1))}>↓</Button>
              <Button type="button" onClick={() => { set('photoIds', editor.value.photoIds.filter(value => value !== id)); if (editor.value.coverId === id) set('coverId', ''); }}>Remove</Button></li>)}</ol>
            <label>Add photo<select value="" onChange={event => set('photoIds', [...editor.value.photoIds, event.target.value])}><option value="" disabled>Choose a file…</option>{data.photos.filter(photo => !photo.deleting && !editor.value.photoIds.includes(photo.id)).slice(0, chooserLimit).map(photo => <option key={photo.id} value={photo.id}>{name(photo)}{photo.archived ? ' · Archived' : ''}</option>)}</select></label>
            {data.photos.length > chooserLimit && <Button type="button" onClick={() => setChooserLimit(chooserLimit + 60)}>Show more choices</Button>}
          </>}
      </fieldset>
      </div>
      <footer className="studio-editor-footer">
        {error && <p role="alert" className="studio-error">{error} Your edits are still here.</p>}
        <p>Saves privately. Publish from the library when ready.</p>
        <div className="studio-toolbar"><Button type="submit" disabled={locked || (editor.type === 'photo' && editor.value.archived)}>{busy ? 'Saving…' : editor.type === 'photo' ? 'Save photo' : 'Save album'}</Button>
          {editor.type === 'album' && editor.value.id && <Button type="button" disabled={locked} onClick={() => { if (window.confirm('Remove this album without deleting its photos? Publish afterward to remove the live album.')) void perform(async () => { await api('library/change', { action: 'remove-album', albumId: editor.value.id, revision: editor.revision }); setEditor(null); setDirty(false); }); }}>Delete album</Button>}</div>
      </footer>
    </form></Dialog></Dialog.Root>}
    {preview && <section className="studio-preview" aria-label="Private preview"><h2>{name(preview.photo)}</h2><p>Derivative-only link; expires after 60 seconds.</p>
      {preview.url ? preview.photo.kind === 'video' ? <video src={preview.url} controls crossOrigin="anonymous" /> : <img src={preview.url} alt={preview.photo.alt} referrerPolicy="no-referrer" /> : <p>Preview expired.</p>}
      <div className="studio-toolbar"><Button onClick={() => previewPhoto(preview.photo)}>Refresh preview</Button><Button onClick={() => setPreview(null)}>Close preview</Button></div></section>}
  </section>;
}
