import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseFragment, serializeOuter } from 'parse5';
import { portableTextToProsemirror, prosemirrorToPortableText } from '@emdash-cms/admin/internal/portable-text';
import { sanitizeMarkdownHtml } from '../src/embeds/markdown.mjs';
import { createPlugin } from '../src/embeds/plugin.mjs';

const attr = (node, name) => node.attrs?.find(a => a.name === name)?.value;
const children = node => node.childNodes || [];
const text = node => node.nodeName === '#text' ? node.value : children(node).map(text).join('');
const walk = node => [node, ...children(node).flatMap(walk)];
const elements = node => children(node).filter(n => n.tagName || n.nodeName === '#text' && n.value.trim());
const decorators = { strong: 'strong', b: 'strong', em: 'em', i: 'em', code: 'code', del: 'strike-through', s: 'strike-through', u: 'underline', sub: 'subscript', sup: 'superscript' };

// Convert only structures the native editor can round-trip. A compatibility
// fragment is one exceptional element, never an entire rendered document.
export function htmlToBlocks(html, { prefix = 'import', media = [] } = {}) {
  let serial = 0;
  const key = () => `${prefix}-${++serial}`;
  const fragment = node => ({ _type: 'hugoHtml', _key: key(), html: serializeOuter(node),
    label: /sidenote/.test(serializeOuter(node)) ? 'Inline sidenote' : attr(node, 'class') || node.tagName || 'HTML' });
  function inline(nodes) {
    const spans = [], markDefs = [];
    function visit(node, marks = []) {
      if (node.nodeName === '#text' || node.tagName === 'br') {
        const value = node.tagName === 'br' ? '\n' : marks.includes('code') ? node.value : node.value.replace(/[ \t\r\n\f]+/g, ' ');
        if (value) spans.push({ _type: 'span', _key: key(), text: value, marks });
        return;
      }
      if (node.nodeName === '#comment') return;
      const allowed = node.tagName === 'a' ? ['href', 'target', 'rel'] : [];
      if (node.attrs?.some(a => !allowed.includes(a.name))) throw Error('Inline attributes need HTML');
      let mark = decorators[node.tagName];
      if (node.tagName === 'a' && attr(node, 'href')) {
        mark = key();
        markDefs.push({ _type: 'link', _key: mark, href: attr(node, 'href'), ...(attr(node, 'target') === '_blank' ? { blank: true } : {}) });
      }
      if (!mark && node.tagName !== 'span') throw Error('Unsupported inline element');
      for (const child of children(node)) visit(child, mark ? [...marks, mark] : marks);
    }
    nodes.forEach(node => visit(node));
    return { children: spans.length ? spans : [{ _type: 'span', _key: key(), text: '', marks: [] }], markDefs };
  }
  function paragraph(node, style = 'normal') {
    const heading = /^h[1-6]$/.test(style);
    if (node.attrs?.some(a => !(heading && a.name === 'id'))) throw Error('Block attributes need HTML');
    return { _type: 'block', _key: heading && attr(node, 'id') ? `hugo-heading:${encodeURIComponent(attr(node, 'id'))}:${key()}` : key(), style, ...inline(children(node)) };
  }
  function image(node, caption, link) {
    if (node.attrs?.some(a => !['src', 'alt', 'title', 'width', 'height', 'loading', 'decoding'].includes(a.name))) throw Error('Image attributes need HTML');
    const url = attr(node, 'src');
    if (!url) throw Error('Image needs a source');
    const record = media.find(m => url === `/_emdash/api/media/file/${m.storage_key}`);
    return { _type: 'image', _key: key(), asset: { _ref: record?.id || url, url },
      ...(attr(node, 'alt') ? { alt: attr(node, 'alt') } : {}), ...(caption ? { caption } : {}), ...(link ? { link } : {}),
      ...(attr(node, 'title') ? { title: attr(node, 'title') } : {}),
      ...(record?.width ? { width: record.width, height: record.height } : {}),
      ...(attr(node, 'width') ? { displayWidth: Number(attr(node, 'width')) } : {}),
      ...(attr(node, 'height') ? { displayHeight: Number(attr(node, 'height')) } : {}) };
  }
  function list(node, level = 1) {
    if (node.attrs?.some(a => a.name !== 'start')) throw Error('List attributes need HTML');
    const listItem = node.tagName === 'ol' ? 'number' : 'bullet', listId = key();
    return elements(node).flatMap(li => {
      if (li.tagName !== 'li' || li.attrs.length) throw Error('Complex list item');
      const nodes = elements(li), nested = nodes.filter(n => ['ul', 'ol'].includes(n.tagName));
      // Native flat lists cannot represent multiple paragraphs or text after a
      // nested list. Preserve that list instead of silently moving its content.
      if (nested.length && nodes.slice(nodes.indexOf(nested[0])).some(n => !nested.includes(n))) throw Error('Mixed nested list');
      let body = nodes.filter(n => !nested.includes(n));
      if (body.length === 1 && body[0].tagName === 'p' && !body[0].attrs.length) body = children(body[0]);
      return [{ _type: 'block', _key: key(), style: 'normal', listItem, level,
        ...(listItem === 'number' ? { listId, listStart: Number(attr(node, 'start') || 1) } : {}), ...inline(body) },
        ...nested.flatMap(n => list(n, level + 1))];
    });
  }
  function convert(node) {
    try {
      if (node.nodeName === '#comment' || node.nodeName === '#text' && !node.value.trim()) return [];
      if (node.nodeName === '#text') return [{ _type: 'block', _key: key(), style: 'normal', ...inline([node]) }];
      if (node.tagName === 'p' || /^h[1-6]$/.test(node.tagName)) {
        const parts = elements(node);
        if (node.tagName === 'p' && !node.attrs.length) {
          if (parts.length === 1 && parts[0].tagName === 'span' && attr(parts[0], 'class') === 'meta') {
            const sequence = /^This is post number (\d+) in my /.exec(text(parts[0]))?.[1];
            const links = elements(parts[0]).filter(n => n.nodeName !== '#text');
            const urls = ['https://100daystooffload.com/', '/tags/100daystooffload/', '/tags/100daystooffload/index.xml'];
            if (sequence && parts[0].attrs.length === 1 && links.length === urls.length
              && links.every((link, i) => link.tagName === 'a' && link.attrs.length === 1 && attr(link, 'href') === urls[i] && children(link).every(n => n.nodeName === '#text'))
              && text(parts[0]).replace(/\s+/g, ' ').trim() === `This is post number ${sequence} in my 100 Days To Offload challenge. View all posts or subscribe via RSS.`) {
              return [{ _type: 'offloadNotice', _key: key(), sequence: Number(sequence) }];
            }
          }
          if (parts.some(n => n.tagName === 'img' || n.tagName === 'a' && elements(n).length === 1 && elements(n)[0].tagName === 'img')) {
            const blocks = [], run = [];
            const flush = () => {
              if (run.some(n => text(n).trim())) blocks.push({ _type: 'block', _key: key(), style: 'normal', ...inline(run) });
              run.length = 0;
            };
            for (const part of children(node)) {
              if (part.tagName === 'img' || part.tagName === 'a' && elements(part).length === 1 && elements(part)[0].tagName === 'img') {
                flush();
                const converted = convert(part);
                if (converted[0]._type !== 'image') throw Error('Complex inline image');
                blocks.push(...converted);
              } else run.push(part);
            }
            flush();
            return blocks;
          }
        }
        return [paragraph(node, node.tagName === 'p' ? 'normal' : node.tagName)];
      }
      if (node.tagName === 'img') return [image(node)];
      if (node.tagName === 'a' && node.attrs.every(a => ['href', 'target', 'rel'].includes(a.name)) && elements(node).length === 1 && elements(node)[0].tagName === 'img') {
        return [image(elements(node)[0], '', { href: attr(node, 'href'), blank: attr(node, 'target') === '_blank' })];
      }
      if (node.tagName === 'figure' && !node.attrs.length) {
        const parts = elements(node), img = parts.find(n => n.tagName === 'img'), caption = parts.find(n => n.tagName === 'figcaption');
        if (img && parts.every(n => n === img || n === caption) && (!caption || children(caption).every(n => n.nodeName === '#text'))) return [image(img, caption && text(caption))];
      }
      if (['ul', 'ol'].includes(node.tagName)) return list(node);
      if (node.tagName === 'blockquote' && !node.attrs.length && elements(node).every(n => n.tagName === 'p')) return elements(node).map(n => paragraph(n, 'blockquote'));
      if (node.tagName === 'hr' && !node.attrs.length) return [{ _type: 'break', _key: key(), style: 'lineBreak' }];
      if (node.tagName === 'script' && node.attrs.every(a => a.name === 'src' || a.name === 'type' && a.value === 'application/javascript') && /^https:\/\/gist.github.com\/[a-zA-Z0-9_-]+\/[a-f0-9]+\.js(?:\?file=[^#]*)?$/.test(attr(node, 'src') || '') && !text(node).trim()) {
        return [{ _type: 'githubGist', _key: key(), url: attr(node, 'src') }];
      }
      if (node.tagName === 'pre' || node.tagName === 'div' && attr(node, 'class') === 'highlight') {
        const codes = walk(node).filter(n => n.tagName === 'code');
        if (codes.length !== 1 || text(node).trim() !== text(codes[0]).trim()
          || walk(node).some(n => attr(n, 'id') || attr(n, 'style') || /(?:^|\s)(?:hl|lntable|ln)(?:\s|$)/.test(attr(n, 'class') || ''))) throw Error('Code options need HTML');
        const language = attr(codes[0], 'data-lang') || /(?:^|\s)language-([^ ]+)/.exec(attr(codes[0], 'class') || '')?.[1];
        return [{ _type: 'code', _key: key(), code: text(codes[0]), ...(language ? { language } : {}) }];
      }
      if (node.tagName === 'iframe' && node.attrs.every(a => ['src', 'title', 'width', 'height', 'frameborder', 'allowfullscreen', 'allow'].includes(a.name))) {
        const src = attr(node, 'src')?.replace(/^\/\//, 'https://');
        if (!src?.startsWith('https://')) throw Error('Unsupported iframe URL');
        return [{ _type: 'iframe', _key: key(), src, title: attr(node, 'title') || 'Embedded video',
          allowFullscreen: attr(node, 'allowfullscreen') !== undefined,
          ...(attr(node, 'allow') ? { allow: attr(node, 'allow') } : {}),
          ...Object.fromEntries(['width', 'height'].filter(name => /^\d+$/.test(attr(node, name) || '')).map(name => [name, Number(attr(node, name))])) }];
      }
    } catch { /* Keep unsupported author markup verbatim, at element granularity. */ }
    return [fragment(node)];
  }
  return children(parseFragment(html)).flatMap(convert);
}

export async function convertContent(content, context, { renderer, media = [] } = {}) {
  if (!Array.isArray(content)) throw Error('Expected a Portable Text array');
  const converted = [];
  for (const node of content) {
    if (!['hugoMarkdown', 'writerMarkdown'].includes(node._type)) { converted.push(node); continue; }
    const result = await renderer.render({ ...context, source: node.source });
    let html = context.untrusted || node._type === 'writerMarkdown' ? sanitizeMarkdownHtml(result.html) : result.html;
    // A local renderer cache is disposable. Only reference assets already
    // imported into the durable CMS library; never bake local render keys in.
    const urls = [...new Set([...html.matchAll(/\/hugo-assets\/([a-f0-9]{64})\/([^"<> ]+)/g)].map(m => m[0]))];
    for (const url of urls) {
      const [, hash, path] = /^\/hugo-assets\/([^/]+)\/(.*)$/.exec(url);
      const asset = await renderer.asset(hash, decodeURIComponent(path.replaceAll('&amp;', '&')));
      if (!asset) throw Error(`Missing rendered asset: ${path}`);
      const contentHash = `sha1:${createHash('sha1').update(asset.body).digest('hex')}`;
      const record = media.find(m => m.content_hash === contentHash && m.status === 'ready');
      if (!record) throw Error(`Import this asset into the CMS library before converting: ${path}`);
      html = html.replaceAll(url, `/_emdash/api/media/file/${record.storage_key}`);
    }
    const blocks = htmlToBlocks(html, { prefix: node._key, media });
    // Exercise the same conversion used by the visual editor before writing.
    const pluginTypes = new Set(createPlugin().admin.portableTextBlocks.map(block => block.type));
    const roundTrip = prosemirrorToPortableText(portableTextToProsemirror(blocks, pluginTypes));
    const normalize = value => JSON.parse(JSON.stringify(value, (key, item) => {
      if (['marks', 'markDefs'].includes(key) && item?.length === 0) return undefined;
      // The editor synthesizes an empty span's identity, not its content.
      if (item?._type === 'span' && item.text === '') return { ...item, _key: '' };
      return item;
    }));
    if (!isDeepStrictEqual(normalize(roundTrip), normalize(blocks))) throw Error(`Editor round-trip changed content: ${context.sourcePath || context.slug}`);
    converted.push(...blocks);
  }
  if (new Set(converted.map(n => n._key)).size !== converted.length) throw Error('Duplicate converted block keys');
  return converted;
}
