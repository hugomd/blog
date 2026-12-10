import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

// Fonts must be fingerprinted before the CSS that references them.
export async function fingerprintAssets(directory, assets) {
  const urls = {};
  await mkdir(join(directory, 'assets'), { recursive: true });
  const entries = Object.entries(assets).sort(([a], [b]) => Number(a.endsWith('.css')) - Number(b.endsWith('.css')));
  for (const [path, source] of entries) {
    const bytes = path.endsWith('.css')
      ? Buffer.from(source.toString().replace(/url\((['"]?)(\/fonts\/[^)'"\s]+)\1\)/g,
        (match, quote, font) => urls[font] ? `url("${urls[font]}")` : match)) : source;
    const hash = createHash('sha256').update(bytes).digest('hex');
    const extension = extname(path);
    const url = `/assets/${basename(path, extension)}.${hash}${extension}`;
    await writeFile(join(directory, url), bytes);
    urls[path] = url;
  }
  // Exact paths keep missing hashes/404s out of the one-year cache.
  await writeFile(join(directory, '_headers'), Object.values(urls)
    .map(url => `${url}\n  Cache-Control: public, max-age=31536000, immutable\n`).join('\n'));
  return urls;
}
