import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import sharp from 'sharp';
import exifr from 'exifr';
import { encode } from 'blurhash';

const sizes = [640, 1280, 2560];
const imageLimit = 30 * 1024 * 1024;
const videoLimit = 512 * 1024 * 1024;
const inputOptions = ['-threads', '2', '-max_pixels', '40000000', '-protocol_whitelist', 'file',
  '-probesize', '10000000', '-analyzeduration', '10000000'];

export class InvalidInput extends Error {}

export function tool(name, args, signal, timeout = 20_000) {
  return new Promise((resolve, reject) => {
    execFile(name, args, { signal, timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 }, (error, stdout) => {
      // Tool errors can include source paths or untrusted embedded metadata. Do not expose them.
      if (error) reject(new Error(`${name} failed (${error.code ?? error.signal ?? 'unknown'})`));
      else resolve(stdout);
    });
  });
}

export function validateJob(input, storageOrigin) {
  if (!input || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.attemptId) || !['image', 'video'].includes(input.kind)
    || !/^[a-f0-9]{64}$/.test(input.sourceSha256)) throw new InvalidInput('Invalid job descriptor');
  const expected = [...sizes.map(size => `${size}.jpg`), ...(input.kind === 'video' ? ['video.mp4'] : []), 'complete.json'];
  if (!input.outputs || Object.keys(input.outputs).sort().join() !== expected.sort().join()) {
    throw new InvalidInput('Supply exactly the expected output capabilities');
  }
  const origin = new URL(storageOrigin).origin;
  for (const value of [input.sourceUrl, ...Object.values(input.outputs)]) {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== origin || url.username || url.password || url.hash) {
      throw new InvalidInput('Storage URL outside configured origin');
    }
  }
  if (new Set(Object.values(input.outputs)).size !== expected.length || Object.values(input.outputs).includes(input.sourceUrl)) {
    throw new InvalidInput('Output capabilities must be distinct');
  }
  return { attemptId: input.attemptId, kind: input.kind, sourceUrl: input.sourceUrl,
    sourceSha256: input.sourceSha256, outputs: input.outputs };
}

async function download(job, path, signal) {
  const response = await fetch(job.sourceUrl, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw new Error(`Original download failed (${response.status})`);
  let bytes = 0;
  const limit = job.kind === 'image' ? imageLimit : videoLimit;
  const hash = createHash('sha256');
  await pipeline(response.body, new Transform({ transform(chunk, encoding, callback) {
    bytes += chunk.length;
    if (bytes > limit) return callback(new InvalidInput('Original exceeds size limit'));
    hash.update(chunk);
    callback(null, chunk);
  } }), createWriteStream(path, { flags: 'wx' }), { signal });
  if (!bytes || hash.digest('hex') !== job.sourceSha256) throw new InvalidInput('Original checksum mismatch');
}

async function imageVariants(source, directory) {
  let metadata;
  try {
    metadata = await sharp(source, { limitInputPixels: 40_000_000, failOn: 'warning' }).metadata();
  } catch { throw new InvalidInput('Image cannot be decoded'); }
  if (!['jpeg', 'png'].includes(metadata.format) || metadata.width > 16000 || metadata.height > 16000
    || metadata.width * metadata.height > 40_000_000 || metadata.pages > 1) {
    throw new InvalidInput('Use a single JPEG or PNG within dimension limits');
  }
  let width = metadata.width, height = metadata.height;
  if (metadata.orientation >= 5) [width, height] = [height, width];
  for (const size of sizes) {
    await sharp(source, { limitInputPixels: 40_000_000, failOn: 'warning' }).autoOrient()
      .flatten({ background: '#ffffff' }).resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 88 }).toFile(join(directory, `${size}.jpg`));
  }
  const { data, info } = await sharp(join(directory, '640.jpg')).resize(32, 32, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width, height, blurhash: encode(new Uint8ClampedArray(data), info.width, info.height, 4, 3) };
}

async function cameraMetadata(source) {
  const fields = await exifr.parse(await readFile(source), { pick: ['Make', 'Model', 'LensModel', 'ISO', 'ExposureTime',
    'FNumber', 'FocalLength', 'DateTimeOriginal'], gps: false }).catch(() => null) || {};
  const exif = {};
  for (const [tag, label] of [['Make', 'Make'], ['Model', 'Camera'], ['LensModel', 'Lens']]) {
    if (typeof fields[tag] === 'string') exif[label] = fields[tag].trim().slice(0, 300);
  }
  for (const [tag, label, format] of [
    ['ISO', 'ISO', n => String(n)], ['FNumber', 'Aperture', n => `ƒ/${n.toFixed(1)}`],
    ['FocalLength', 'Focal length', n => `${Math.round(n)} mm`],
    ['ExposureTime', 'Shutter', n => n < 1 && Math.abs(1 / n - Math.round(1 / n)) < 1e-8
      ? `1/${Math.round(1 / n)} s` : `${Number(n.toPrecision(4))} s`],
  ]) if (Number.isFinite(fields[tag]) && fields[tag] > 0) exif[label] = format(fields[tag]);
  const date = fields.DateTimeOriginal;
  const capturedDate = date instanceof Date && Number.isFinite(date.getTime())
    ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` : '';
  return { exif, capturedDate };
}

async function probe(path, signal) {
  return JSON.parse(await tool('ffprobe', ['-v', 'error', ...inputOptions, '-show_streams', '-show_format', '-of', 'json', path], signal));
}

const ratio = value => { const [a, b] = String(value).split(/[/:]/).map(Number); return a / b; };

async function video(source, directory, signal) {
  let input;
  try { input = await probe(source, signal); } catch { throw new InvalidInput('Video cannot be probed'); }
  const stream = input.streams.find(item => item.codec_type === 'video' && !item.disposition?.attached_pic);
  const duration = Number(input.format.duration), brand = input.format.tags?.major_brand?.trim();
  if (input.format.format_name !== 'mov,mp4,m4a,3gp,3g2,mj2' || !/^(qt|isom|mp41|mp42|avc1|M4V|MSNV|iso[2-9])$/.test(brand)
    || !stream || !(duration > 0 && duration <= 600) || stream.width < 2 || stream.height < 2
    || stream.width > 16000 || stream.height > 16000 || stream.width * stream.height > 40_000_000
    || (stream.duration !== undefined && !(Number(stream.duration) > 0 && Number(stream.duration) <= 600))) {
    throw new InvalidInput('Use an MP4/MOV within video limits');
  }
  const sar = !stream.sample_aspect_ratio || stream.sample_aspect_ratio === 'N/A' ? 1 : ratio(stream.sample_aspect_ratio);
  const fps = ratio(stream.avg_frame_rate);
  if (!(sar >= 0.01 && sar <= 100 && fps > 0 && fps <= 1000)) throw new InvalidInput('Unsupported video aspect ratio or frame rate');
  let w = stream.width * sar, h = stream.height;
  for (const side of stream.side_data_list || []) if (side.rotation !== undefined) {
    if (!Number.isFinite(side.rotation) || Math.abs(side.rotation / 90 - Math.round(side.rotation / 90)) > 0.001) {
      throw new InvalidInput('Unsupported video rotation');
    }
    if (Math.abs(side.rotation % 180) > 0.001) [w, h] = [h, w];
  }
  const scale = Math.min(1, 1 / sar, (h > w ? 1080 : 1920) / w, (h > w ? 1920 : 1080) / h);
  const width = Math.floor(w * scale / 2) * 2, height = Math.floor(h * scale / 2) * 2;
  if (width < 2 || height < 2) throw new InvalidInput('Video dimensions cannot be encoded');
  const path = join(directory, 'video.mp4');
  await tool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-y', ...inputOptions,
    '-filter_threads', '1', '-i', source, '-map', `0:${stream.index}`, '-map', '0:a:0?',
    '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
    '-vf', `scale=${width}:${height},setsar=1,fps=${Math.min(fps, 30)}`,
    '-c:v', 'libx264', '-threads', '2', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k', '-t', '600', '-movflags', '+faststart', '-f', 'mp4', path], signal, 900_000);
  const encoded = await probe(path, signal);
  const encodedVideo = encoded.streams.find(item => item.codec_type === 'video');
  if (encodedVideo?.width !== width || encodedVideo?.height !== height || encodedVideo.codec_name !== 'h264'
    || !(Number(encoded.format.duration) > 0 && Number(encoded.format.duration) <= 600)) throw new Error('Invalid encoded video');
  const poster = join(directory, 'poster.jpg');
  await tool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '2', '-filter_threads', '1',
    '-protocol_whitelist', 'file', '-i', path, '-map', '0:v:0', '-frames:v', '1', '-map_metadata', '-1', '-threads', '2', poster], signal, 30_000);
  return { ...await imageVariants(poster, directory), width, height, duration: Number(encoded.format.duration), exif: {}, capturedDate: '' };
}

async function upload(url, path, type, signal) {
  const { size } = await stat(path);
  const response = await fetch(url, { method: 'PUT', body: createReadStream(path), duplex: 'half', signal,
    redirect: 'error', headers: { 'Content-Type': type, 'Content-Length': String(size) } });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Staging upload failed (${response.status})`);
  return size;
}

export async function processJob(job, { workRoot = tmpdir(), signal, progress = () => {} } = {}) {
  const directory = await mkdtemp(join(workRoot, 'photo-attempt-'));
  try {
    const source = join(directory, 'original');
    progress('downloading');
    await download(job, source, signal);
    progress('encoding');
    const metadata = job.kind === 'image'
      ? { ...await imageVariants(source, directory), ...await cameraMetadata(source) }
      : await video(source, directory, signal);
    const [sharpVersion, ffmpegVersion] = [sharp.versions, (await tool('ffmpeg', ['-version'], signal)).split('\n')[0]];
    const files = [];
    progress('staging');
    for (const name of [...sizes.map(size => `${size}.jpg`), ...(job.kind === 'video' ? ['video.mp4'] : [])]) {
      signal?.throwIfAborted();
      const path = join(directory, name), sha256 = createHash('sha256');
      for await (const chunk of createReadStream(path)) sha256.update(chunk);
      const type = name.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4';
      const bytes = await upload(job.outputs[name], path, type, signal);
      files.push({ name, bytes, sha256: sha256.digest('hex'), type });
    }
    const result = { version: 1, attemptId: job.attemptId, kind: job.kind, sourceSha256: job.sourceSha256,
      ...metadata, codecs: { sharp: sharpVersion.sharp, vips: sharpVersion.vips, ffmpeg: ffmpegVersion }, files };
    const marker = join(directory, 'complete.json');
    await writeFile(marker, JSON.stringify(result));
    await upload(job.outputs['complete.json'], marker, 'application/json', signal);
    return result;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
