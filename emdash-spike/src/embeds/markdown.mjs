// Render saved owner-authored content with the exact Hugo engine/templates.
// No lossy JavaScript fallback: a renderer failure must be visible, not published
// as a successful page containing missing embeds or different Markdown semantics.
import sanitizeHtml from 'sanitize-html';
import { SITE_HTML_ALLOWED_TAGS, SITE_HTML_ALLOWED_ATTRIBUTES, SITE_HTML_ALLOWED_SCHEMES,
  SITE_HTML_IFRAME_HOSTS } from '@emdash-cms/admin/html-block';

// App credentials can submit drafts, not scripts with the owner's CMS session.
// Preserve the source for editing; sanitize only the rendered HTML, after Hugo
// and shortcodes have expanded. Existing trusted imports retain their HTML.
export function sanitizeMarkdownHtml(html) {
  return sanitizeHtml(html, {
    allowedTags: [...SITE_HTML_ALLOWED_TAGS, 'input', 'label', 'details', 'summary', 'video', 'audio', 'source'],
    allowedAttributes: { ...SITE_HTML_ALLOWED_ATTRIBUTES,
      '*': ['class', 'id', 'title', 'role', 'aria-*'],
      a: ['href', 'target', 'rel'], input: ['type', 'checked', 'disabled'], label: ['for', 'tabindex'],
      video: ['src', 'poster', 'controls', 'preload', 'width', 'height'], audio: ['src', 'controls', 'preload'], source: ['src', 'type'],
    },
    allowedSchemes: [...SITE_HTML_ALLOWED_SCHEMES],
    allowedIframeHostnames: [...SITE_HTML_IFRAME_HOSTS, 'www.youtube-nocookie.com'],
    allowIframeRelativeUrls: false,
    transformTags: {
      input: (tagName, attribs) => attribs.type === 'checkbox' ? { tagName, attribs } : { tagName: 'span', attribs: {} },
      a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, rel: 'noopener noreferrer' } }),
    },
  });
}

export async function renderMarkdown(source, context, transport) {
  return (await renderMarkdownResult(source, context, transport)).html;
}

export async function renderMarkdownResult(source, context, transport) {
  const { untrusted = false, ...metadata } = context;
  const response = await transport('/render', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...metadata, source }),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Hugo renderer unavailable');
  return untrusted ? { ...result, html: sanitizeMarkdownHtml(result.html), toc: sanitizeMarkdownHtml(result.toc || '') } : result;
}
