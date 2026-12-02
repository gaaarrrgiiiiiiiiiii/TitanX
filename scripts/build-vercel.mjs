import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const frontend = new URL('../frontend/', import.meta.url);
const output = resolve(process.argv[2] ?? 'dist/titanx-vercel');
const configuredLab = process.env.TITANX_PUBLIC_LAB_URL;
let labLink;
if (configuredLab) {
  const url = new URL(configuredLab);
  if (url.protocol !== 'https:' || !/^[a-z0-9.-]+$/i.test(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/load-lab')
    throw new Error('TITANX_PUBLIC_LAB_URL must be a public HTTPS URL ending in /load-lab, with no credentials or query.');
  labLink = url.href;
}

const assets = ['index.html', 'dashboard.js', 'scheduler.mjs', 'style.css', 'lucide.svg', 'lucide-LICENSE.txt'];
await mkdir(output, { recursive: true });
if (!(await lstat(output)).isDirectory()) throw new Error('The publish folder must be a directory.');
for (const name of await readdir(output)) {
  if ((name !== 'load-lab.html' && !assets.includes(name)) || !(await lstat(resolve(output, name))).isFile())
    throw new Error('The publish folder contains a file outside the static asset list.');
}
await Promise.all(assets.map(file => copyFile(new URL(file, frontend), resolve(output, file))));

const template = await readFile(new URL('load-lab.html', frontend), 'utf8');
const body = labLink
  ? `<p>The live queue runs on the TitanX API and worker host.</p><p><a href="${labLink}">Open the live Redis load lab</a></p>`
  : '<p>The live queue runs on a separate TitanX API and worker host. This preview includes the interactive Job flow simulator.</p><p><a href="/">Open Job flow</a></p>';
const page = template
  .replace(/  <script type="module" src="\/load-lab\.mjs"><\/script>\r?\n/, '')
  .replace('Redis-backed workers', 'Hosted Redis lab')
  .replace(/(<main class="shell" id="main">)[\s\S]*?(<\/main>)/,
    (_, open, close) => `${open}\n        <section class="panel"><h1>Redis load lab</h1>${body}</section>\n      ${close}`);
await writeFile(resolve(output, 'load-lab.html'), page);
console.log('Built the TitanX Vercel preview.');
