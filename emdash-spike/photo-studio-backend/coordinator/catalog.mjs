import { randomBytes, scryptSync, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const id = () => randomBytes(16).toString('hex');
const bytes = value => new TextEncoder().encode(value).length;
const cameraFields = ['Make', 'Camera', 'Lens', 'ISO', 'Shutter', 'Aperture', 'Focal length'];
export class CatalogError extends Error {
  constructor(code, status = 400) { super(code); this.status = status; }
}
const reject = code => { throw new CatalogError(code); };
const text = (value, max) => {
  if (typeof value !== 'string' || bytes(value.trim()) > max) reject('invalid_metadata');
  return value.trim();
};
const boolean = value => typeof value === 'boolean' ? value : reject('invalid_metadata');
const ids = (values, available) => {
  if (!Array.isArray(values) || values.length > 5000 || new Set(values).size !== values.length
    || values.some(value => !available.includes(value))) reject('invalid_membership');
  return [...values];
};
export const emptyCatalog = () => ({ version: 5, revision: 0, photos: [], albums: [], photostreamOrder: [] });
export const privateAlbum = album => ['password', 'link'].includes(album.access);

export function editPhoto(catalog, input) {
  const photo = catalog.photos.find(photo => photo.id === input.photoId);
  if (!photo) throw new CatalogError('not_found', 404);
  if (photo.archived || photo.deleting) throw new CatalogError('photo_unavailable', 409);
  const alt = text(input.alt, 1000), caption = text(input.caption, 4000), location = text(input.location, 300);
  const capturedDate = text(input.capturedDate, 10);
  if (capturedDate && (!/^\d{4}-\d{2}-\d{2}$/.test(capturedDate)
    || Number.isNaN(Date.parse(capturedDate)) || new Date(capturedDate).toISOString().slice(0, 10) !== capturedDate)) reject('invalid_date');
  if (!Array.isArray(input.tags) || input.tags.length > 30) reject('invalid_metadata');
  const tags = [...new Set(input.tags.map(tag => text(tag, 80)).filter(Boolean))];
  const exif = input.exif;
  if (!exif || typeof exif !== 'object' || Array.isArray(exif) || Object.keys(exif).some(key => !cameraFields.includes(key))) reject('invalid_metadata');
  const nextExif = Object.fromEntries(Object.entries(exif).map(([key, value]) => [key, text(value, 300)]).filter(([, value]) => value));
  const albumIds = ids(input.albumIds, catalog.albums.map(album => album.id));
  Object.assign(photo, { alt, caption, location, capturedDate, tags, exif: nextExif, published: boolean(input.published) });
  for (const album of catalog.albums) {
    if (albumIds.includes(album.id)) {
      if (!album.photoIds.includes(photo.id)) album.photoIds.push(photo.id);
    } else {
      album.photoIds = album.photoIds.filter(value => value !== photo.id);
      if (album.coverId === photo.id) album.coverId = album.photoIds[0] || '';
    }
  }
}

export function editAlbum(catalog, input) {
  let album = catalog.albums.find(album => album.id === input.albumId);
  if (input.albumId && !album) throw new CatalogError('not_found', 404);
  const title = text(input.title, 150), description = text(input.description, 4000), slug = text(input.slug, 100);
  if (!title || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)
    || catalog.albums.some(other => other.id !== album?.id && other.slug === slug)) reject('invalid_album');
  const photoIds = ids(input.photoIds, catalog.photos.filter(photo => !photo.deleting).map(photo => photo.id));
  if (input.coverId !== '' && !photoIds.includes(input.coverId)) reject('invalid_membership');
  if (!['public', 'link', 'password'].includes(input.access)) reject('invalid_access');
  const published = boolean(input.published), regenerate = boolean(input.regenerateLink);
  if (typeof input.password !== 'string' || (regenerate && input.access !== 'link')
    || (input.password && input.access !== 'password')) reject('invalid_access');
  const next = { id: album?.id || id(), title, description, slug, photoIds, coverId: input.coverId,
    access: input.access, published };
  if (privateAlbum(next)) {
    next.accessVersion = album?.access === next.access && album.published === published ? album.accessVersion : id();
    if (next.access === 'link') {
      next.linkToken = album?.access === 'link' && !regenerate ? album.linkToken : randomBytes(32).toString('hex');
      if (regenerate) next.accessVersion = id();
      next.linkHash = createHash('sha256').update(next.linkToken).digest('hex');
    } else {
      next.passwordHash = album?.access === 'password' ? album.passwordHash : '';
      if (input.password) {
        const length = [...input.password].length;
        if (length < 12 || length > 128) reject('invalid_password');
        const salt = randomBytes(16);
        const hash = scryptSync(input.password, salt, 32, { N: 16384, r: 8, p: 5 });
        next.passwordHash = `scrypt$16384$8$5$${salt.toString('hex')}$${hash.toString('hex')}`;
        next.accessVersion = id();
      }
      if (!next.passwordHash) reject('invalid_password');
    }
  }
  if (album) catalog.albums[catalog.albums.indexOf(album)] = next;
  else catalog.albums.push(next);
  return next.id;
}

export function changeCatalog(catalog, action, input) {
  if (action === 'photo') editPhoto(catalog, input);
  else if (action === 'album') return editAlbum(catalog, input);
  else if (action === 'remove-album') {
    if (!catalog.albums.some(album => album.id === input.albumId)) throw new CatalogError('not_found', 404);
    catalog.albums = catalog.albums.filter(album => album.id !== input.albumId);
  } else if (action === 'order') catalog.photostreamOrder = ids(input.photoIds, catalog.photos.filter(photo => !photo.deleting).map(photo => photo.id));
  else if (action === 'add-to-stream' || action === 'restore') {
    const selected = ids(input.photoIds, catalog.photos.filter(photo => !photo.deleting && (action === 'restore' || !photo.archived)).map(photo => photo.id));
    if (!selected.length) reject('invalid_membership');
    for (const photo of catalog.photos) if (selected.includes(photo.id)) {
      if (action === 'restore') { photo.archived = false; photo.published = false; }
      else photo.published = true;
    }
  } else reject('invalid_action');
}

export function project(catalog, mediaURL, protectedAudience = false) {
  const albums = catalog.albums.filter(album => album.published && privateAlbum(album) === protectedAudience);
  const members = new Set(albums.flatMap(album => album.photoIds));
  const rank = new Map((catalog.photostreamOrder || []).map((value, index) => [value, index + 1]));
  const photos = catalog.photos.filter(photo => !photo.archived && !photo.deleting
    && (members.has(photo.id) || (!protectedAudience && photo.published))).map(photo => ({
    id: photo.id, alt: photo.alt, caption: photo.caption, ...(photo.location ? { location: photo.location } : {}), tags: photo.tags,
    uploadedAt: photo.uploadedAt, capturedDate: photo.capturedDate, width: photo.width, height: photo.height,
    exif: photo.exif, blurhash: photo.blurhash, published: true,
    ...(photo.kind === 'video' ? { kind: 'video', duration: photo.duration } : {}),
    ...(!protectedAudience ? { thumbnail: `${mediaURL}/photos/${photo.id}/640.jpg`,
      src: `${mediaURL}/photos/${photo.id}/${photo.kind === 'video' ? 'video.mp4' : '2560.jpg'}` } : {}),
  })).sort((a, b) => {
    const x = rank.get(a.id) || 0, y = rank.get(b.id) || 0;
    return x !== y ? x - y : b.uploadedAt.localeCompare(a.uploadedAt);
  });
  const visible = new Set(photos.map(photo => photo.id));
  return { version: 1, revision: catalog.revision, photos, albums: albums.map(album => {
    const photoIds = album.photoIds.filter(value => visible.has(value));
    return { id: album.id, title: album.title, slug: album.slug, description: album.description, published: true,
      photoIds, coverId: photoIds.includes(album.coverId) ? album.coverId : photoIds[0] || '',
      ...(protectedAudience ? { access: album.access, accessVersion: album.accessVersion,
        ...(album.access === 'link' ? { linkHash: album.linkHash } : { passwordHash: album.passwordHash }) } : {}),
    };
  }) };
}

export function redact(catalog, selected) {
  catalog.photos = catalog.photos.filter(photo => !selected.includes(photo.id));
  catalog.photostreamOrder = (catalog.photostreamOrder || []).filter(value => !selected.includes(value));
  for (const album of catalog.albums) {
    album.photoIds = album.photoIds.filter(value => !selected.includes(value));
    if (!album.photoIds.includes(album.coverId)) album.coverId = album.photoIds[0] || '';
  }
  return catalog;
}

export function changes(next, previous = { photos: [], albums: [] }) {
  const compare = key => {
    const before = new Map(previous[key].map(item => [item.id, item]));
    let added = 0, updated = 0, unchanged = 0;
    for (const item of next[key]) {
      if (!before.has(item.id)) added++;
      else if (!isDeepStrictEqual(before.get(item.id), item)) updated++;
      else unchanged++;
      before.delete(item.id);
    }
    return { added, updated, removed: before.size, unchanged };
  };
  return { photos: compare('photos'), albums: compare('albums'),
    orderChanged: next.photos.map(photo => photo.id).join() !== previous.photos.map(photo => photo.id).join() };
}

export function rss(catalog, galleryURL, mediaURL) {
  const escape = value => String(value || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
  galleryURL = galleryURL.replace(/\/$/, ''); mediaURL = mediaURL.replace(/\/$/, '');
  const date = value => Number.isFinite(Date.parse(value)) ? new Date(value).toUTCString() : '';
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>Photostream :: Hugo’s Blog</title><link>${escape(galleryURL)}/</link><description>Photographs by Hugo, from travels and everyday life.</description><language>en-us</language><atom:link href="${escape(mediaURL)}/index.xml" rel="self" type="application/rss+xml"/>${date(catalog.publishedAt) ? `<lastBuildDate>${date(catalog.publishedAt)}</lastBuildDate>` : ''}${catalog.photos.filter(photo => photo.kind !== 'video').map(photo => {
    const url = `${galleryURL}/${photo.id}/`;
    const description = `<a href="${escape(url)}"><img src="${escape(mediaURL)}/photos/${photo.id}/2560.jpg" alt="${escape(photo.alt)}"></a>${photo.caption ? `<p>${escape(photo.caption)}</p>` : ''}`;
    return `<item><title>${escape(photo.alt || photo.capturedDate || 'Photograph')}</title><link>${escape(url)}</link><guid>${escape(url)}</guid>${date(photo.uploadedAt) ? `<pubDate>${date(photo.uploadedAt)}</pubDate>` : ''}<description>${escape(description)}</description></item>`;
  }).join('')}</channel></rss>`;
}
