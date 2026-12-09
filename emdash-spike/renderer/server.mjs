import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRenderer } from './render.mjs';

const renderer = await createRenderer({
  ...(process.env.RENDER_WORK ? { work: process.env.RENDER_WORK } : {}),
  ...(process.env.HUGO_SOCIAL_SNAPSHOTS ? { snapshots: JSON.parse(await readFile(process.env.HUGO_SOCIAL_SNAPSHOTS, 'utf8')) } : {}),
});
let pending = 0;
let queue = Promise.resolve();
const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  try {
    const url = new URL(request.url, 'http://renderer');
    if (request.method === 'GET' && url.pathname === '/health') {
      response.end(renderer.version); return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const [, , key, ...path] = url.pathname.split('/');
      const asset = await renderer.asset(key, path.map(decodeURIComponent).join('/'));
      response.writeHead(asset ? 200 : 404, { 'Content-Type': asset?.type || 'text/plain',
        'Content-Length': asset?.body.length ?? 9, 'X-Content-Type-Options': 'nosniff' });
      response.end(asset?.body || 'Not found'); return;
    }
    if (request.method !== 'POST' || url.pathname !== '/render') {
      response.writeHead(404); response.end('Not found'); return;
    }
    if (pending >= 8) { response.writeHead(503); response.end('Renderer busy'); return; }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1_000_000) { response.writeHead(413); response.end('Request too large'); return; }
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks));
    pending++;
    const job = queue.then(() => renderer.render(input));
    queue = job.catch(() => {});
    try {
      const result = await job;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result));
    } finally { pending--; }
  } catch (error) {
    response.writeHead(422, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: error.message }));
  }
});
server.listen(Number(process.env.PORT || 4322), process.env.RENDER_HOST || '127.0.0.1', () => console.log(`${renderer.version}; private renderer listening on ${server.address().port}`));
