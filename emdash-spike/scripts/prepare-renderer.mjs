import { cp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { catalog, files } from '../renderer/catalog.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const context = join(root, '.amp/in/orb-backup/hugo-container');
await rm(context, { recursive: true, force: true });
await mkdir(context, { recursive: true });
// Only public page metadata and its resource bundles enter the image. Never
// send .git, credentials, draft bodies or the whole worktree to Docker.
for (const path of ['config.yaml', 'static', 'themes', 'layouts/shortcodes', 'layouts/_default/_markup',
  ...['catalog.mjs', 'render.mjs', 'server.mjs'].map(file => `emdash-spike/renderer/${file}`)]) {
  await cp(join(root, path), join(context, path), { recursive: true,
    filter: file => !file.split('/').some(part => part === '.git' || part === 'worker-configuration.d.ts') });
}
for (const page of await catalog(root)) {
  const target = join(context, 'content', page.path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `---\n${stringify(page.metadata)}---\n`);
  const bundle = /(?:^|\/)index(?:\.fr)?\.md$/.test(page.path) ? dirname(page.path) : page.path.replace(/(?:\.fr)?\.md$/, '');
  try {
    await cp(join(root, 'content', bundle), join(context, 'content', bundle), { recursive: true,
      filter: path => !/\.(md|markdown)$/.test(path) });
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const { stdout } = await promisify(execFile)(join(root, 'bin/hermit'), ['which', 'hugo'], { cwd: root });
await cp(stdout.trim(), join(context, 'hugo'));
await cp(join(root, 'emdash-spike/test/fixtures/social.json'), join(context, 'social.json'));
await cp(join(root, 'emdash-spike/renderer/Dockerfile'), join(context, 'Dockerfile'));
// Reuse the project's pinned YAML dependency rather than installing a moving
// dependency graph during the Docker build.
await cp(join(root, 'emdash-spike/node_modules/yaml'), join(context, 'node_modules/yaml'), { recursive: true });
const hash = createHash('sha256');
for (const file of await files(context)) hash.update(file).update('\0').update(await readFile(join(context, file)));
await mkdir(join(root, 'emdash-spike/generated'), { recursive: true });
await writeFile(join(root, 'emdash-spike/generated/render-revision.json'), JSON.stringify(hash.digest('hex')));
console.log(`Prepared public-only renderer context: ${context}`);
