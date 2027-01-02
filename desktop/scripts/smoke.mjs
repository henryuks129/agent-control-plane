// Starts a built app in smoke mode (ACP_DESKTOP_SMOKE=1): it opens the
// project, starts acp's server, loads the web app, checks the page has no
// Node, saves a screenshot, switches to a second, fresh project and quits.
// Then runs the app's MCP mode, as an agent acp started would. Fails on
// anything else.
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
child.on('close', async code => {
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
  const mcp = await checkMcp();
  if (mcp.length) { console.error(`Smoke test failed in the app's MCP mode:\n- ${mcp.join('\n- ')}`); process.exit(1); }
  console.log(`Smoke test passed on ${result.platform}-${result.arch}, MCP mode included; screenshot: ${shot}`);
});

/** Runs the app in one of the modes acp starts it in, with its own data folder. */
function runApp(args, input, env = process.env) {
  return new Promise(resolve => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-smoke-mcp-'));
    const mcp = spawn(app, args, { cwd: second, env: { ...env, ACP_DATA_DIR: data }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    mcp.stdout.on('data', chunk => { out += chunk; });
    mcp.stderr.on('data', chunk => { err += chunk; });
    const timer = setTimeout(() => { mcp.kill('SIGKILL'); resolve({ out, err, code: 'hung' }); }, 30_000);
    mcp.on('error', error => { clearTimeout(timer); resolve({ out, err: String(error), code: 'error' }); });
    mcp.on('close', code => { clearTimeout(timer); resolve({ out, err, code }); });
    mcp.stdin.end(input);
  });
}

async function checkMcp() {
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map(line => JSON.stringify(line) + '\n').join('');
  const problems = [];
  // acp attaches nothing in the Windows app (src/mcp/attach.ts): its binary
  // passes no standard input and output there, so the answers are not checked.
  if (process.platform === 'win32') console.log('Windows: the MCP answers are not checked, as acp does not attach the server in this app');
  else {
    // As Codex starts it: only the few variables Codex passes on, and those acp adds (src/mcp/attach.ts).
    const pick = names => Object.fromEntries(names.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    const codexEnv = { ...pick(['HOME', 'PATH', 'TMPDIR', '__CF_USER_TEXT_ENCODING']), ...(process.platform === 'linux' ? pick(['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR']) : {}), ACP_MCP_ROOT: second };
    const read = await runApp(['--acp-mcp', '--read-only'], lines, codexEnv);
    if (read.code === 'hung') problems.push('it did not end within 30 seconds of its input closing');
    else if (read.code !== 0) problems.push(`it exited with ${read.code}: ${read.err.trim().split('\n').slice(-3).join(' | ')}`);
    const answers = [];
    for (const line of read.out.split('\n').filter(text => text.trim())) {
      try { answers.push(JSON.parse(line)); } catch { problems.push(`standard output held a line that is not JSON: ${line.slice(0, 120)}`); }
    }
    if (JSON.stringify(answers.map(answer => answer.id)) !== '[1,2]') problems.push(`it answered ids ${JSON.stringify(answers.map(answer => answer.id))}, not [1,2]`);
    const tools = answers.find(answer => answer.id === 2)?.result?.tools?.map(tool => tool.name);
    if (JSON.stringify(tools) !== JSON.stringify(['memory_get', 'memory_search', 'checkpoint_read'])) problems.push(`read-only, it offered ${JSON.stringify(tools)}`);
  }
  // It takes no file or folder: anything else is refused before acp runs.
  const odd = await runApp(['--acp-mcp', path.join(os.tmpdir(), 'other.js')], '');
  if (odd.code !== 2) problems.push(`a malformed request ended with ${odd.code}, not 2`);
  if (odd.out.trim()) problems.push('a malformed request wrote to standard output');
  // The worker mode stops at its own exit too: a session it does not find ends it with 0 and nothing printed.
  const worker = await runApp(['--acp-session-worker', 's-smoke0000'], '');
  if (worker.code !== 0) problems.push(`the session worker exited with ${worker.code}, not 0: ${worker.err.trim().split('\n').slice(-3).join(' | ')}`);
  if (worker.out.trim()) problems.push(`the session worker wrote to standard output: ${worker.out.trim().slice(0, 120)}`);
  if (!problems.length) console.log(`The app's MCP mode${process.platform === 'win32' ? ' refused a malformed request' : ' answered initialize and tools/list and ended when its input closed'}; its worker mode exited 0`);
  return problems;
}
