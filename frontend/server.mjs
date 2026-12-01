import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const types = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/lucide.svg': ['lucide.svg', 'image/svg+xml'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/dashboard.js': ['dashboard.js', 'text/javascript; charset=utf-8'],
  '/scheduler.mjs': ['scheduler.mjs', 'text/javascript; charset=utf-8'],
  '/load-lab': ['load-lab.html', 'text/html; charset=utf-8'],
  '/load-lab.mjs': ['load-lab.mjs', 'text/javascript; charset=utf-8'],
};
const assets = new Map(await Promise.all(Object.entries(types).map(async ([route, [file, type]]) =>
  [route, { body: await readFile(new URL(file, import.meta.url)), type }])));
assets.set('/health', { body: '{"status":"ready","mode":"job-scheduler-demo"}', type: 'application/json' });

const host = process.env.TITANX_DASHBOARD_HOST || '127.0.0.1';
const port = Number(process.env.TITANX_DASHBOARD_PORT || 4173);
const load = process.env.TITANX_REDIS_URL ? await import('./load-queue.mjs') : null;
const lab = load?.createLoadLab();
const retryHeaders = load && { 'Retry-After': String(load.retryAfterSeconds) };
let ingressRequests = 0;
function json(response, status, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  let url;
  try { url = new URL(request.url, 'http://titanx.local'); }
  catch { return json(response, 400, { error: 'Invalid request URL.' }); }
  if (url.pathname.startsWith('/api/load/')) {
    if (!lab) return json(response, 503, { error: 'The Redis load lab is offline.' });
    const { method, headers } = request;
    try {
      if (method === 'GET' && url.pathname === '/api/load/snapshot')
        return json(response, 200, await lab.snapshot());
      if (method !== 'POST') return json(response, 405, { error: 'Method unavailable.' });
      const origin = headers.origin ? new URL(headers.origin).host : null;
      if ((origin && origin !== headers.host) || headers['sec-fetch-site'] === 'cross-site')
        return json(response, 403, { error: 'Send commands from this local dashboard.' });
      if (url.pathname === '/api/load/scenario') {
        const preset = url.searchParams.get('preset');
        if (!Object.hasOwn(load.presets, preset)) return json(response, 400, { error: 'Unknown scenario.' });
        if (!await lab.run(preset)) return json(response, 409, { error: 'A run is still in progress.' });
        return json(response, 202, { status: 'Sending commands.' });
      }
      if (url.pathname === '/api/load/command') {
        const source = url.searchParams.get('source');
        if (!Object.hasOwn(load.sources, source)) return json(response, 400, { error: 'Unknown source.' });
        if (ingressRequests >= 16) return json(response, 429, { error: 'Ingress is busy.' }, retryHeaders);
        ingressRequests++;
        try {
          if (await lab.submit(source)) return json(response, 202, { status: 'Command queued.' });
          return json(response, 429, { error: 'Queue full. Try again in a few seconds.' }, retryHeaders);
        } finally { ingressRequests--; }
      }
      return json(response, 404, { error: 'Route unavailable.' });
    } catch (error) {
      console.error('TitanX load API:', error.message);
      return json(response, 503, { error: 'The queue is unavailable. Retry shortly.' });
    }
  }
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  const asset = assets.get(url.pathname);
  if (!asset) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': asset.type });
  response.end(request.method === 'HEAD' ? undefined : asset.body);
});
server.listen(port, host, () => console.log(`TitanX scheduler dashboard at http://${host}:${server.address().port}`));
