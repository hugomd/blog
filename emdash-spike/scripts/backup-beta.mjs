// Beta-only operator command. No remote restore or mutation API is implemented.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { capture, snapshotD1, snapshotSQLite, rehearse, verify, streamFile } from './backup.mjs';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(app, '.wrangler/backups');
const account = '70ad80d093fce03f33c77a4b3505107b';
const worker = 'blog-emdash-beta-photo-coordinator';
const bucketNames = { cms: 'blog-emdash-beta-media', private: 'blog-emdash-beta-processor',
  public: 'blog-emdash-beta-photos-public', protected: 'blog-emdash-beta-photos-protected' };
const privatePath = name => {
  assert.match(name || '', /^[a-zA-Z0-9][a-zA-Z0-9-]*$/);
  return resolve(root, name);
};

async function captureBeta(name) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  assert.ok(token, 'Set CLOUDFLARE_API_TOKEN through the secret environment');
  const api = async path => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.ok(response.ok, `Cloudflare read failed (${response.status})`);
    return response;
  };
  const settings = (await (await api(`/workers/scripts/${worker}/settings`)).json()).result;
  const namespace = settings.bindings.find(b => b.name === 'LIBRARIES' && b.class_name === 'PhotoLibrary')?.namespace_id;
  assert.match(namespace || '', /^[a-f0-9]{32}$/);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const control = await mkdtemp(resolve(root, 'capture-control-'));
  const configPath = resolve(control, 'bindings.json');
  await writeFile(configPath, JSON.stringify({ name: 'backup-read-only-client', account_id: account,
    compatibility_date: '2026-12-08',
    d1_databases: [{ binding: 'DB', database_name: 'blog-emdash-beta', database_id: 'b8279146-0799-48b3-ab5c-d468a7174b49', remote: true }],
    r2_buckets: Object.entries(bucketNames).map(([binding, bucket_name]) => ({ binding, bucket_name, remote: true })) }), { mode: 0o600 });
  const proxy = await getPlatformProxy({ configPath, persist: false, remoteBindings: true, envFiles: [] });
  let round = 0;
  try {
    const databases = async () => {
      const directory = resolve(control, `studio-${++round}`); await mkdir(directory, { mode: 0o700 });
      const response = await api(`/workers/durable_objects/namespaces/${namespace}/export?durable_object_name=owner-beta&jurisdiction=none`);
      assert.ok(response.headers.get('content-type')?.includes('zip'), 'Expected a database archive');
      const zip = resolve(directory, 'export.zip');
      await pipeline(response.body, createWriteStream(zip, { flags: 'wx', mode: 0o600 }));
      const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n');
      assert.ok(names.includes('main.sqlite') && names.every(n => ['main.sqlite', 'main.sqlite-wal'].includes(n)),
        'Incomplete or unexpected Durable Object export');
      execFileSync('unzip', ['-qq', zip, '-d', directory]);
      for (const file of names) await chmod(resolve(directory, file), 0o600);
      return { cms: await snapshotD1(proxy.env.DB), studio: snapshotSQLite(resolve(directory, 'main.sqlite')) };
    };
    return await capture(privatePath(name), { databases,
      buckets: Object.fromEntries(Object.keys(bucketNames).map(name => [name, proxy.env[name]])),
      source: { account, database: 'b8279146-0799-48b3-ab5c-d468a7174b49', worker, namespace, library: 'owner-beta', buckets: bucketNames },
      progress: (done, total) => { if (done % 50 === 0 || done === total) console.log(`Copied ${done}/${total} objects`); } });
  } finally { await proxy.dispose(); }
}

async function downloadGaps(name, key = 'beta/latest.json') {
  assert.match(key, /^beta\/(latest\.json|snapshots\/[0-9TZ.a-f-]+\.json)$/);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = privatePath(name);
  await mkdir(directory, { mode: 0o700 });
  await mkdir(resolve(directory, 'objects'), { mode: 0o700 });
  const configPath = resolve(directory, 'bindings.json');
  await writeFile(configPath, JSON.stringify({ name: 'backup-download-client', account_id: account,
    compatibility_date: '2026-12-08', r2_buckets: [{ binding: 'BACKUPS', bucket_name: 'blog-emdash-backups', remote: true }] }), { mode: 0o600 });
  const proxy = await getPlatformProxy({ configPath, persist: false, remoteBindings: true, envFiles: [] });
  try {
    const object = await proxy.env.BACKUPS.get(key);
    assert.ok(object, 'No completed gap backup exists');
    const archive = await object.json();
    assert.equal(archive.version, 1); assert.equal(archive.library, 'owner-beta');
    const objects = [];
    for (const item of archive.objects) {
      assert.match(item.file, /^beta\/objects\/[a-f0-9]{64}$/);
      const file = `objects/${item.file.split('/').at(-1)}`;
      const remote = await proxy.env.BACKUPS.get(item.file);
      assert.ok(remote?.body, 'Backup media is missing');
      const bytes = await streamFile(remote.body, resolve(directory, file));
      assert.equal(bytes.sha256, item.sha256, 'Backup checksum differs'); assert.equal(bytes.size, item.size);
      objects.push({ ...item, file });
      if (objects.length % 50 === 0) console.log(`Downloaded ${objects.length}/${archive.objects.length} objects`);
    }
    const studio = JSON.stringify(archive.studio);
    await writeFile(resolve(directory, 'studio.json'), studio, { flag: 'wx', mode: 0o600 });
    const manifest = { version: 1, completedAt: archive.completedAt,
      source: { bucket: 'blog-emdash-backups', key, library: archive.library, startedAt: archive.startedAt },
      databases: { studio: { file: 'studio.json', sha256: createHash('sha256').update(studio).digest('hex') } }, objects };
    await writeFile(resolve(directory, 'manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    return { objects: objects.length, completedAt: archive.completedAt };
  } finally { await proxy.dispose(); }
}

export async function main(args) {
  process.umask(0o077);
  const [command, name, target, ...extra] = args;
  assert.equal(extra.length, 0);
  if (command === 'capture' && !target) return captureBeta(name);
  if (command === 'download-gaps') return downloadGaps(name, target);
  if (command === 'verify' && !target) {
    const manifest = await verify(privatePath(name));
    return { objects: manifest.objects.length, completedAt: manifest.completedAt };
  }
  if (command === 'rehearse' && target) return rehearse(privatePath(name), privatePath(target));
  throw Error('Usage: backup-beta.mjs capture|verify <backup-name> | download-gaps <new-local-name> [snapshot-key] | rehearse <backup-name> <new-local-name>');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
  catch (error) {
    // Assertion diffs can contain complete private records. Keep them off stdout.
    await mkdir(root, { recursive: true, mode: 0o700 });
    const log = resolve(root, `failure-${Date.now()}.log`);
    await writeFile(log, error.stack || String(error), { mode: 0o600, flag: 'wx' });
    console.error(`Backup operation failed. Private diagnostic: ${log}`);
    process.exitCode = 1;
  }
}
