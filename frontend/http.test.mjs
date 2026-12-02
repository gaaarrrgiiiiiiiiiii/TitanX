import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const build = fileURLToPath(new URL('../scripts/build-vercel.mjs', import.meta.url));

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
