import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { InvalidInput, processJob, validateJob } from './process.mjs';

const storageOrigin = process.env.STORAGE_ORIGIN;
if (!storageOrigin) throw new Error('STORAGE_ORIGIN is required');
const workRoot = process.env.PROCESSOR_WORK;
if (workRoot) await mkdir(workRoot, { recursive: true });
// This is intentionally ephemeral. The caller owns durable job state and retries.
let current;
const reply = (response, status, body) => {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(body));
};

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://processor');
    if (request.method === 'GET' && url.pathname === '/health') return reply(response, 200, { ok: true, version: 1 });
    if (request.method === 'GET' && url.pathname === `/jobs/${current?.id}`) {
      return reply(response, 200, { attemptId: current.id, state: current.state, phase: current.phase,
        ...(current.error ? { error: current.error } : {}) });
    }
    if (request.method !== 'POST' || url.pathname !== '/jobs') return reply(response, 404, { error: 'Not found' });
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 16 * 1024) return reply(response, 413, { error: 'Descriptor too large' });
      chunks.push(chunk);
    }
    let job;
    try { job = validateJob(JSON.parse(Buffer.concat(chunks)), storageOrigin); }
    catch { return reply(response, 400, { error: 'Invalid job descriptor or storage capability' }); }
    const fingerprint = createHash('sha256').update(JSON.stringify(job)).digest('hex');
    if (current?.id === job.attemptId) {
      return reply(response, current.fingerprint === fingerprint ? 202 : 409,
        current.fingerprint === fingerprint ? { attemptId: current.id, state: current.state } : { error: 'Attempt already has another descriptor' });
    }
    if (current?.state === 'running') return reply(response, 503, { error: 'Processor busy' });
    const run = { id: job.attemptId, fingerprint, state: 'running', phase: 'starting' };
    current = run;
    reply(response, 202, { attemptId: run.id, state: run.state });
    // A real Node process owns this promise. No Worker waitUntil/request lifetime is involved.
    void processJob(job, { workRoot, signal: AbortSignal.timeout(15 * 60_000), progress: phase => { run.phase = phase; } })
      .then(() => { run.state = 'succeeded'; run.phase = 'complete'; })
      .catch(error => {
        run.state = error instanceof InvalidInput ? 'rejected' : 'failed';
        run.error = error instanceof InvalidInput ? error.message : 'Processing or storage failed; retry from the original';
      });
  } catch { reply(response, 400, { error: 'Invalid request' }); }
});
server.requestTimeout = 30_000;
server.listen(Number(process.env.PORT || 8080), process.env.PROCESSOR_HOST || '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'processor-ready', port: server.address().port }));
});
