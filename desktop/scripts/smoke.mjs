// Starts a built app in smoke mode (ACP_DESKTOP_SMOKE=1): it opens the
// project, starts acp's server, loads the web app, checks the page has no
// Node, saves a screenshot and quits. Fails on anything else.
//
//   node scripts/smoke.mjs [path/to/app/binary]
//
// With no path, it finds the unpacked app electron-builder left in release/.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const release = path.join(desktop, 'release');

function findApp() {
  const names = process.platform === 'darwin' ? ['acp.app/Contents/MacOS/acp'] : process.platform === 'win32' ? ['acp.exe'] : ['acp'];
  for (const folder of fs.existsSync(release) ? fs.readdirSync(release) : []) {
    for (const name of names) {
      const file = path.join(release, folder, name);
      if (fs.existsSync(file)) return file;
    }
  }
  throw new Error(`No unpacked app in ${release}`);
}

const app = process.argv[2] ?? findApp();
const project = process.env.ACP_DESKTOP_PROJECT ?? path.dirname(desktop);
const shot = process.env.ACP_DESKTOP_SMOKE_SHOT ?? path.join(release, `smoke-${process.platform}-${process.arch}.png`);
console.log(`Starting ${app} on ${project}`);

const child = spawn(app, [], { env: { ...process.env, ACP_DESKTOP_SMOKE: '1', ACP_DESKTOP_PROJECT: project, ACP_DESKTOP_SMOKE_SHOT: shot }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
child.stderr.on('data', chunk => process.stderr.write(chunk));
const timer = setTimeout(() => { console.error('The app did not finish within 120 seconds'); child.kill('SIGKILL'); }, 120_000);
// 'close', not 'exit': the receipt is read only once stdout has delivered everything.
child.on('exit', () => clearTimeout(timer));
child.on('close', code => {
  const line = output.split('\n').find(text => text.startsWith('ACP_DESKTOP_SMOKE '));
  if (code !== 0 || !line) { console.error(`Smoke test failed (exit ${code})`); process.exit(1); }
  const result = JSON.parse(line.slice('ACP_DESKTOP_SMOKE '.length));
  if (result.nodeInPage || result.cspBlocked.length || !result.text || !result.url.startsWith('http://127.0.0.1:')) { console.error('Smoke test failed', result); process.exit(1); }
  console.log(`Smoke test passed on ${result.platform}-${result.arch}; screenshot: ${shot}`);
});
