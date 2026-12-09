// Dev-only auxiliary service binding. No browser route, arbitrary upstream, or forwarded credentials.
export default {
  fetch(request) {
    const path = new URL(request.url);
    const headers = new Headers();
    if (path.pathname.startsWith('/delivery/')) for (const name of ['X-Photo-Range', 'X-Photo-Match', 'X-Photo-Create']) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    return fetch(`http://127.0.0.1:8899${path.pathname}${path.search}`, { method: request.method,
      headers, ...(request.method === 'POST' ? { body: request.body } : {}), redirect: 'manual' });
  },
};
