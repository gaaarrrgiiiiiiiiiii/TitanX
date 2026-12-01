import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const server = fileURLToPath(new URL('./server.mjs', import.meta.url));
const build = fileURLToPath(new URL('../scripts/build-vercel.mjs', import.meta.url));

test('public dashboard routes, asset types, and unavailable broker responses', { timeout: 10_000 }, async t => {
  const child = spawn(process.execPath, [server], {
    env: { ...process.env, TITANX_REDIS_URL: '', TITANX_DASHBOARD_HOST: '127.0.0.1', TITANX_DASHBOARD_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  t.after(() => child.kill());
  const [output] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  const url = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(url);
  for (const [path, expectedType, expectedText] of [
    ['/', /text\/html/, /Job <span>flow/],
    ['/load-lab', /text\/html/, /Live dispatch/],
    ['/lucide.svg', /image\/svg\+xml/, /<symbol /],
    ['/style.css', /text\/css/, /\.dispatch-worker/],
    ['/health', /application\/json/, /"status":"ready"/],
  ]) {
    const response = await fetch(url + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), expectedType);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(await response.text(), expectedText);
  }
  assert.equal(await (await fetch(url + '/', { method: 'HEAD' })).text(), '');
  assert.equal((await fetch(url + '/missing')).status, 404);
  assert.equal((await fetch(url + '/', { method: 'POST' })).status, 405);
  const offline = await fetch(url + '/api/load/snapshot');
  assert.equal(offline.status, 503);
  assert.match((await offline.json()).error, /offline/);
});

test('Vercel publishes only static UI assets and uses a separate HTTPS lab target', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'titanx-vercel-'));
  t.after(() => rm(directory, { recursive: true }));
  const output = join(directory, 'site');
  const env = { ...process.env, TITANX_PUBLIC_LAB_URL: '' };
  await run(process.execPath, [build, output], { env });
  assert.deepEqual((await readdir(output)).sort(), [
    'dashboard.js', 'index.html', 'load-lab.html', 'lucide-LICENSE.txt', 'lucide.svg', 'scheduler.mjs', 'style.css',
  ]);
  const labPage = () => readFile(join(output, 'load-lab.html'), 'utf8');
  assert.match(await labPage(), /Open Job flow/);
  assert.doesNotMatch(await labPage(), /load-lab\.mjs|\/api\/load/);
  await run(process.execPath, [build, output], { env: { ...env, TITANX_PUBLIC_LAB_URL: 'https://lab.example.com/load-lab' } });
  assert.match(await labPage(), /href="https:\/\/lab\.example\.com\/load-lab"/);
  await assert.rejects(run(process.execPath, [build, output], {
    env: { ...env, TITANX_PUBLIC_LAB_URL: 'http://lab.example.com/load-lab' },
  }), /must be a public HTTPS URL/);
});
