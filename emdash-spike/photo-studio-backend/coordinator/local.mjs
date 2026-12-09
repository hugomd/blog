// Disposable local development only. Never bind this backend/S3 listener to a public interface.
import { build } from 'esbuild';
import { Miniflare, Response as MFResponse, convertV4MiniflareOptions } from 'miniflare';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.EMDASH_BETA === '1') throw new Error('The Photo Studio runner is local-only');
const directory = dirname(fileURLToPath(import.meta.url)), app = resolve(directory, '../..');
const storageOrigin = 'http://127.0.0.1:8899', endpoint = `${storageOrigin}/cdn-cgi/local/r2/s3`;
const state = process.env.PHOTO_STUDIO_STATE ? resolve(process.env.PHOTO_STUDIO_STATE) : resolve(app, '.wrangler/photo-studio');
await mkdir(resolve(state, 'processor'), { recursive: true });
const bundle = async file => (await build({ entryPoints: [resolve(directory, file)], bundle: true, write: false,
  platform: 'neutral', format: 'esm', external: ['cloudflare:workers', 'node:*'] })).outputFiles[0].text;
const credentials = { accessKeyId: 'local-proof-access', secretAccessKey: 'local-proof-not-a-cloud-credential' };
let signer, coordinator, processor, astro, stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of [astro, processor]) if (child && child.exitCode === null) child.kill('SIGTERM');
  await Promise.all([coordinator?.dispose(), signer?.dispose()]);
}
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
try {
  signer = new Miniflare(convertV4MiniflareOptions({ name: 'local-photo-signer', modules: true, script: await bundle('signer.ts'),
    compatibilityDate: '2026-12-07', bindings: { STORAGE_ENDPOINT: endpoint, STORAGE_BUCKET: 'photo-studio-local',
      R2_ACCESS_KEY_ID: credentials.accessKeyId, R2_SECRET_ACCESS_KEY: credentials.secretAccessKey } }));
  await signer.ready;
  processor = spawn(process.execPath, ['server.mjs'], { cwd: resolve(directory, '../processor'),
    env: { ...process.env, PORT: '0', STORAGE_ORIGIN: storageOrigin, PROCESSOR_WORK: resolve(state, 'processor') },
    stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Processor startup timed out')), 15_000);
    processor.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/"port":(\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    processor.once('error', reject);
    processor.once('exit', () => { clearTimeout(timer); reject(new Error('Processor exited')); });
  });
  coordinator = new Miniflare(convertV4MiniflareOptions({ name: 'local-photo-library', modules: true, script: await bundle('worker.ts'),
    host: '127.0.0.1', port: 8899, compatibilityDate: '2026-12-07', resourcePersistencePath: resolve(state, 'storage'),
    compatibilityFlags: ['nodejs_compat'],
    durableObjects: { LIBRARIES: { className: 'PhotoLibrary', useSQLite: true } },
    r2Buckets: { PRIVATE_MEDIA: { id: 'photo-studio-local', s3Credentials: credentials },
      PUBLIC_DELIVERY: 'photo-studio-public-local', PROTECTED_DELIVERY: 'photo-studio-protected-local' },
    bindings: { STORAGE_ENDPOINT: endpoint, STORAGE_BUCKET: 'photo-studio-local', ALARM_INTERVAL_MS: '1000', ATTEMPT_TIMEOUT_MS: '960000',
      MEDIA_URL: 'http://localhost:4321/photos/media', GALLERY_URL: 'http://localhost:4321/photos' },
    serviceBindings: {
      SIGNER: async request => {
        const response = await signer.dispatchFetch(request.url, { method: request.method, body: await request.text() });
        return new MFResponse(await response.arrayBuffer(), { status: response.status });
      },
      PROCESSOR: async request => {
        const response = await fetch(`http://127.0.0.1:${port}${new URL(request.url).pathname}`, { method: request.method,
          body: request.method === 'POST' ? await request.text() : undefined });
        return new MFResponse(await response.arrayBuffer(), { status: response.status });
      },
    } }));
  await coordinator.ready;
  console.log('Local private Photo Studio backend ready; only synthetic files should be used.');
  astro = spawn(process.execPath, ['node_modules/astro/bin/astro.mjs', 'dev', '--host', 'localhost', '--port', '4321'], {
    cwd: app, env: { ...process.env, PHOTO_STUDIO_LOCAL: '1' }, stdio: 'inherit' });
  processor.once('exit', () => { if (!stopping) { process.exitCode = 1; void stop(); } });
  const [code] = await once(astro, 'exit');
  if (code) process.exitCode = code;
} finally { await stop(); }
