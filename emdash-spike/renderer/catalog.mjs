import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';

export async function files(directory, prefix = '') {
  const result = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + item.name;
    if (item.isDirectory()) result.push(...await files(join(directory, item.name), path + '/'));
    else if (item.isFile()) result.push(path);
  }
  return result.sort();
}

export async function catalog(root, { includeDrafts = false } = {}) {
  const pages = [];
  for (const path of await files(join(root, 'content'))) {
    if (!/\.(md|markdown)$/.test(path)) continue;
    const text = await readFile(join(root, 'content', path), 'utf8');
    const match = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)([^]*)$/.exec(text);
    if (!match) throw Error(`Unsupported front matter: ${path}`);
    const metadata = parse(match[1]) || {};
    if (metadata.draft && !includeDrafts) continue;
    pages.push({ path, metadata, source: match[2] });
  }
  return pages;
}

// This inventories invocations, not Markdown tokens: Hugo expands shortcodes even
// inside code fences. Only Hugo's /* ... */ shortcode escape makes them literal.
export function invocations(source) {
  return [...source.matchAll(/\{\{[<%]\s*([\w-]+)\b([^]*?)[>%]\}\}/g)].map(match => ({
    name: match[1], args: match[2], offset: match.index,
    values: [...match[2].matchAll(/"([^"]*)"|`([^`]*)`|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]),
  }));
}

export async function inventory(root) {
  const pages = await catalog(root, { includeDrafts: true });
  const names = new Map();
  for (const directory of ['layouts/shortcodes', 'themes/simple/layouts/shortcodes', 'themes/hugo-shortcode-gallery/layouts/shortcodes']) {
    for (const path of await files(join(root, directory))) {
      names.set(path.replace(/\.html$/, ''), { template: `${directory}/${path}`, uses: 0, draftUses: 0, pages: [] });
    }
  }
  for (const page of pages) {
    for (const { name } of invocations(page.source)) {
      if (!names.has(name)) names.set(name, { template: 'Hugo built-in', uses: 0, draftUses: 0, pages: [] });
      const item = names.get(name);
      if (page.metadata.draft) { item.draftUses++; continue; }
      item.uses++;
      if (!item.pages.includes(page.path)) item.pages.push(page.path);
    }
  }
  return { pages: pages.filter(page => !page.metadata.draft).length, draftsAudited: pages.filter(page => page.metadata.draft).length, shortcodes: Object.fromEntries([...names].sort()) };
}
