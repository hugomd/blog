export const metadataFields = [
  { slug: 'featured_image', label: 'Cover image', type: 'image' },
  { slug: 'cover_caption', label: 'Cover caption (Markdown)', type: 'text' },
  { slug: 'toc', label: 'Show table of contents', type: 'boolean' },
  { slug: 'sequence', label: '100 Days To Offload post number', type: 'integer' },
];
export const tagTaxonomy = { name: 'tag', label: 'Tags', labelSingular: 'Tag', hierarchical: false, collections: ['posts'] };

// The receipt belongs inside a field that existed in old snapshots. EmDash
// 1.7 restores only keys present in a revision, leaving newly added columns
// behind. A standalone version column would incorrectly survive that restore.
// Original frontmatter keys and the verbatim legacy_source remain unchanged.
export const receiptKey = '__emdash_metadata_version';
export const isNativeMetadata = data => !data.legacy_metadata || data.legacy_metadata[receiptKey] === 1;

export function legacyCover(data) {
  const legacy = data.legacy_metadata || {};
  if (!legacy.cover) return null;
  const originalSlug = legacy.slug || String(data.source_key || '').replace(/^post\//, '').replace(/(?:\.fr)?\.md$/, '');
  return new URL(legacy.cover, legacy.useRelativeCover ? `https://hugo.md/post/${originalSlug}/` : 'https://hugo.md/').href;
}

// Single projection for Astro's presentation and Hugo's shortcode parameters.
// Native empty values are authoritative, not a request to revive the archive.
export function projectMetadata(data) {
  const legacy = data.legacy_metadata || {};
  const native = isNativeMetadata(data);
  const image = native ? data.featured_image || null : legacyCover(data);
  const caption = native ? data.cover_caption || '' : legacy.coverCaption || '';
  const toc = native ? Boolean(data.toc) : Boolean(legacy.toc);
  const sequence = native ? data.sequence ?? null : legacy.sequence ?? null;
  // Taxonomies are live metadata, never restored from body revisions. Before
  // schema expansion only, an absent taxonomy can still use archival labels.
  const tags = data.terms ? data.terms.tag || [] : (legacy.tags || []).map(label => ({ label, slug: encodeURI(label.toLowerCase().replaceAll(' ', '-')) }));
  // Native terms have no per-post order. Keep the original display order for
  // surviving labels, without restoring removed labels or undoing term edits.
  const position = label => { const index = (data.tag_order ?? legacy.tags ?? []).indexOf(label); return index < 0 ? Infinity : index; };
  const orderedTags = [...tags].sort((a, b) => position(a.label) - position(b.label));
  const metadata = { ...legacy, title: data.title, date: data.publishedAt ? new Date(data.publishedAt).toISOString() : data.date, description: data.description ?? '',
    tags: orderedTags.map(term => term.label), toc, sequence, coverCaption: caption,
    cover: typeof image === 'string' ? image : image?.meta?.storageKey ? `/_emdash/api/media/file/${image.meta.storageKey}` : image?.src || '',
    useRelativeCover: false };
  delete metadata[receiptKey];
  return { metadata, image, caption, toc, tags: orderedTags };
}
