// Starts a built app in smoke mode (ACP_DESKTOP_SMOKE=1): it opens the
// project, starts acp's server, loads the web app, checks the page has no
// Node, saves a screenshot, switches to a second, fresh project and quits.
// Fails on anything else.
//
//   node scripts/smoke.mjs [path/to/app/binary]
//
// With no path, it finds the unpacked app electron-builder left in release/.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
// The project the app switches to: new, with one commit, as a person's would be.
// .native: on Windows it expands short names (RUNNER~1) the way the server reports folders.
const second = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-smoke-switch-')));
const git = (...args) => execFileSync('git', args, { cwd: second, encoding: 'utf8' });
git('init', '-q');
git('-c', 'user.name=acp', '-c', 'user.email=acp@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
console.log(`Starting ${app} on ${project}, then switching to ${second}`);

const child = spawn(app, [], { env: { ...process.env, ACP_DESKTOP_SMOKE: '1', ACP_DESKTOP_PROJECT: project, ACP_DESKTOP_SMOKE_SHOT: shot, ACP_DESKTOP_SMOKE_SWITCH: second }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  // The switch in the real app: the old page is gone before the new server starts, nothing reaches the old one, and the new project stays clean.
  const switchLine = output.split('\n').find(text => text.startsWith('ACP_DESKTOP_SMOKE_SWITCH '));
  const switched = switchLine && JSON.parse(switchLine.slice('ACP_DESKTOP_SMOKE_SWITCH '.length));
  const order = ['old server exited', 'blank page loaded', 'new server started'];
  const problems = !switched ? ['the app did not switch projects'] : [
    ...(JSON.stringify(switched.steps) === JSON.stringify(order) ? [] : [`steps were ${JSON.stringify(switched.steps)}, not ${JSON.stringify(order)}`]),
    ...(switched.root && fs.realpathSync.native(switched.root) === second ? [] : [`the new server serves ${switched.root}, not ${second}`]),
    ...(switched.oldServerReached ? ['a request to the old server was not cancelled by the app'] : []),
    ...(switched.pageReachedOld ? ['the page itself got an answer from the old origin'] : []),
    ...(switched.pageOrigin === switched.origin ? [] : [`the window shows ${switched.pageOrigin}, not the new server ${switched.origin}`]),
    ...(switched.text ? [] : ['the web app drew nothing after the switch']),
    ...(git('status', '--porcelain') === '' ? [] : [`git status in the new project is not clean:\n${git('status', '--porcelain')}`]),
  ];
  // A server that dies on its own: whatever listens on its port next gets no request and no token.
  const crashLine = output.split('\n').find(text => text.startsWith('ACP_DESKTOP_SMOKE_CRASH '));
  const crashed = crashLine && JSON.parse(crashLine.slice('ACP_DESKTOP_SMOKE_CRASH '.length));
  problems.push(...(!crashed ? ['the app did not report the stopped-server check'] : [
    ...(crashed.gone ? [] : ['the app did not mark the killed server as gone']),
    ...(crashed.answer === 'refused' ? [] : ['the page got an answer after its server died']),
    ...(crashed.reached ? [`a listener on the dead server's port got ${crashed.reached} request(s)${crashed.tokenSent ? ', with the token' : ''}`] : []),
  ]));
  if (crashed && !crashed.listening) console.warn('The stand-in could not listen on the dead server\'s port; only the page\'s refusal was checked');
  if (problems.length) { console.error(`Smoke test failed after the project switch:\n- ${problems.join('\n- ')}`); process.exit(1); }
  console.log(`Smoke test passed on ${result.platform}-${result.arch}; screenshot: ${shot}`);
});
