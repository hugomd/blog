import { renderMarkdown } from './markdown.mjs';

export const codeKey = node => JSON.stringify([node.code || '', node.language || '']);

export async function renderNativeCodes(nodes, transport) {
  const codes = [...new Map(nodes.filter(node => node._type === 'code').map(node => [codeKey(node), node])).values()];
  if (!codes.length) return new Map();
  const source = codes.map((node, i) => {
    const code = String(node.code || '').replace(/\{\{([<%])([\s\S]*?)([>%])\}\}/g, '{{$1/*$2*/$3}}');
    const fence = '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map(m => m[0].length + 1)));
    const language = /^[a-zA-Z0-9_+-]+$/.test(node.language || '') ? node.language : '';
    return `<!--emdash-code-${i}-->\n\n${fence}${language}\n${code}\n${fence}`;
  }).join('\n\n') + `\n\n<!--emdash-code-${codes.length}-->`;
  const html = await renderMarkdown(source, { slug: 'native-code' }, transport);
  return new Map(codes.map((node, i) => {
    const start = `<!--emdash-code-${i}-->`, end = `<!--emdash-code-${i + 1}-->`;
    if (!html.includes(start) || !html.includes(end)) throw Error('Native code renderer lost block boundaries');
    return [codeKey(node), html.slice(html.indexOf(start) + start.length, html.indexOf(end)).trim()];
  }));
}
