// The desktop app's rules that do not need Electron to check: which pages the
// window may show, its security settings, the page's Content Security
// Policy, the server's environment, the menu and the recent projects.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { navigation, permissionAllowed, authorizeDesktopRequest, answeredByInstance, responseVerdict, requestAllowed } from '../desktop/src/core/policy.js';
import { contentSecurityPolicy, inlineScriptHashes } from '../desktop/src/core/csp.js';
import { freePort, waitForHealth, errorTail } from '../desktop/src/core/server.js';
import { serverEnvironment, serverLaunch, serverBootstrap, closeLogWhenDone } from '../desktop/src/core/server.js';
import { parseShellPath, shellPathCommand } from '../desktop/src/core/shell-path.js';
import { menuTemplate, type MenuItem } from '../desktop/src/core/menu.js';
import { rememberProject } from '../desktop/src/core/recent.js';
import { secureWebPreferences, windowOptions } from '../desktop/src/core/window.js';
import { stageAcp } from '../desktop/src/core/stage.js';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';

const ORIGIN = 'http://127.0.0.1:51234';

// ---- Where the window may go ----

test('pages on acp’s own origin open in the window', () => {
  assert.equal(navigation(`${ORIGIN}/threads/abc?x=1`, ORIGIN), 'allow');
  assert.equal(navigation(`${ORIGIN}/`, ORIGIN), 'allow');
});

test('other web pages open in the person’s browser', () => {
  assert.equal(navigation('https://github.com/henryuks129/agent-control-plane', ORIGIN), 'external');
  assert.equal(navigation('http://example.com/', ORIGIN), 'external');
});

test('the same host on another port, or localhost by name, is another site', () => {
  assert.equal(navigation('http://127.0.0.1:4317/', ORIGIN), 'external');
  assert.equal(navigation('http://localhost:51234/', ORIGIN), 'external');
});

test('every other scheme is refused', () => {
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'vscode://file/x', 'smb://server/share', 'not a url', 'https://user:pw@github.com/']) assert.equal(navigation(url, ORIGIN), 'deny', url);
});

test('the only permission is the microphone, for acp\'s own page', () => {
  const asks = { url: `${ORIGIN}/threads/s-1`, mainFrame: true, media: ['audio'] };
  assert.equal(permissionAllowed('media', asks, ORIGIN), true);
  for (const permission of ['notifications', 'geolocation', 'clipboard-read', 'openExternal', 'fileSystem', 'hid', 'serial', 'usb', 'display-capture', 'speaker-selection']) assert.equal(permissionAllowed(permission, asks, ORIGIN), false, permission);
  // The camera, alone or along with the microphone, and anything not named.
  for (const media of [['video'], ['audio', 'video'], ['unknown'], [undefined], []]) assert.equal(permissionAllowed('media', { ...asks, media }, ORIGIN), false, media.join());
  // Another page, another program on this computer, and a page inside acp's.
  for (const url of ['https://example.com/', 'http://127.0.0.1:4317/', `${ORIGIN}.example.com/`, 'about:blank', '', undefined]) assert.equal(permissionAllowed('media', { ...asks, url }, ORIGIN), false, String(url));
  assert.equal(permissionAllowed('media', { ...asks, mainFrame: false }, ORIGIN), false);
  // No server running: there is no page of acp's to trust.
  assert.equal(permissionAllowed('media', asks, undefined), false);
});

test('a Mac build says why it wants the microphone, and may use it when signed', () => {
  // Git on Windows checks files out with CRLF.
  const file = (name: string) => fs.readFileSync(new URL(`../../desktop/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.match(file('electron-builder.yml'), /\n  extendInfo:\n    NSMicrophoneUsageDescription: \S.+\n/);
  assert.doesNotMatch(file('electron-builder.yml'), /NSCameraUsageDescription/);
  assert.match(file('build/entitlements.mac.plist'), /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/);
});

// ---- The window's security settings ----

test('the page gets no Node, no filesystem and a sandbox', () => {
  const prefs = secureWebPreferences('/app/preload.cjs');
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInWorker, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.webSecurity, true);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.allowRunningInsecureContent, false);
  assert.equal(prefs.experimentalFeatures, false);
  assert.equal(prefs.preload, '/app/preload.cjs');
});

test('each OS keeps its native titlebar; Windows and Linux hide nothing', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const options = windowOptions(platform, '/p.cjs');
    assert.equal(options.frame, true, platform);
    assert.equal(options.titleBarStyle, 'default', platform);
    assert.equal(options.show, false, 'shown once ready, so it never flashes white');
    assert.equal(options.webPreferences.sandbox, true);
  }
});

// ---- Content Security Policy ----

test('the hashes of the page’s inline scripts are worked out from its HTML', () => {
  const html = '<html><head><script>\n  var t = 1;\n</script><script type="module" src="/assets/a.js"></script><script>x()</script></head></html>';
  // sha256 of "\n  var t = 1;\n" and of "x()", as browsers compute them.
  assert.deepEqual(inlineScriptHashes(html), ["'sha256-G8hizTZevorhZKzPuENg84jAxZc4YPW7+TrGM8qLpZI='", "'sha256-D6IGS8VMvCoyaR/l0h9tERrBTATY01CoPS7l6xDv0kI='"]);
});

test('a Windows checkout’s CRLF line endings give the hash browsers compute', () => {
  // Browsers turn CRLF and lone CR into LF before they hash an inline script,
  // and Git on Windows checks the page out with CRLF.
  assert.deepEqual(inlineScriptHashes('<script>\r\n  var t = 1;\r\n</script>'), inlineScriptHashes('<script>\n  var t = 1;\n</script>'));
  assert.deepEqual(inlineScriptHashes('<script>\r  var t = 1;\r</script>'), inlineScriptHashes('<script>\n  var t = 1;\n</script>'));
});

test('the policy allows only acp’s own scripts and the page’s known inline ones', () => {
  const policy = contentSecurityPolicy(["'sha256-abc='"]);
  const directive = (name: string) => policy.split(';').map(part => part.trim()).find(part => part.startsWith(`${name} `));
  assert.equal(directive('default-src'), "default-src 'self'");
  assert.equal(directive('script-src'), "script-src 'self' 'sha256-abc='");
  assert.equal(directive('object-src'), "object-src 'none'");
  assert.equal(directive('base-uri'), "base-uri 'none'");
  assert.equal(directive('frame-ancestors'), "frame-ancestors 'none'");
  assert.equal(directive('form-action'), "form-action 'self'");
  assert.equal(directive('connect-src'), "connect-src 'self'");
  assert.ok(!policy.includes("'unsafe-eval'"));
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(policy));
});

// ---- acp's server ----

test('the server is acp’s own CLI running `ui`, in the project folder', () => {
  const launch = serverLaunch({ acpRoot: '/Applications/acp.app/Contents/Resources/acp', project: '/Users/dev/code/shop' });
  assert.equal(launch.entry.replaceAll('\\', '/'), '/Applications/acp.app/Contents/Resources/acp/dist/src/cli/main.js');
  assert.deepEqual(launch.args, ['ui']);
  assert.equal(launch.cwd, '/Users/dev/code/shop');
});

test('the server listens on loopback only, on the port chosen, with the shell’s PATH', () => {
  const env = serverEnvironment({ base: { PATH: '/usr/bin', HOME: '/Users/dev', ACP_UI_HOST: '0.0.0.0', ACP_UI_PORT: '9999', ELECTRON_RUN_AS_NODE: '1' }, port: 51234, shellPath: '/opt/homebrew/bin:/usr/bin' });
  assert.equal(env.ACP_UI_HOST, '127.0.0.1', 'a .env or shell setting cannot expose the app’s server');
  assert.equal(env.ACP_UI_PORT, '51234');
  assert.equal(env.PATH, '/opt/homebrew/bin:/usr/bin');
  assert.equal(env.HOME, '/Users/dev');
  assert.equal('ELECTRON_RUN_AS_NODE' in env, false);
});

test('without a shell PATH the app’s own PATH is kept', () => {
  assert.equal(serverEnvironment({ base: { PATH: '/usr/bin' }, port: 1 }).PATH, '/usr/bin');
});

test('a free port is found on 127.0.0.1 and is never 4317', async () => {
  const port = await freePort();
  assert.ok(port > 1024 && port !== 4317);
  // It really is free: something can listen on it.
  await new Promise<void>((resolve, reject) => { const server = net.createServer().once('error', reject).listen(port, '127.0.0.1', () => server.close(() => resolve())); });
});

test('a server that exits before it is ready says why, in its own words, not only its exit code', () => {
  const tail = errorTail(200);
  tail.add(Buffer.from('noise\n'.repeat(100)));
  tail.add(Buffer.from("acp could not add its folders to Git's ignore list, /p/.git/info/exclude (EACCES).\nMake that file writable\n"));
  const message = tail.exitMessage(1);
  assert.match(message, /^exited with code 1/);
  assert.match(message, /could not add its folders to Git's ignore list/);
  assert.match(message, /Make that file writable/);
  assert.ok(message.length < 400, 'only the end of a long output');
  assert.equal(errorTail().exitMessage(0), 'exited with code 0');
});

test('waitForHealth returns once /healthz answers', async () => {
  let calls = 0;
  const server = http.createServer((request, response) => { calls++; response.writeHead(request.url === '/healthz' && calls > 2 ? 200 : 503).end(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  try {
    await waitForHealth(`http://127.0.0.1:${port}`, { timeoutMs: 5000, intervalMs: 10 });
    assert.ok(calls >= 3);
  } finally { server.close(); }
});

test('waitForHealth gives up after its time limit, or as soon as the server has exited', async () => {
  await assert.rejects(waitForHealth('http://127.0.0.1:9', { timeoutMs: 150, intervalMs: 20 }), /did not start within/);
  await assert.rejects(waitForHealth('http://127.0.0.1:9', { timeoutMs: 5000, intervalMs: 20, exited: () => 'exited with code 1' }), /exited with code 1/);
});

// ---- The login shell's PATH ----

test('the PATH is read between markers, so shell greetings do not matter', () => {
  const output = 'Welcome back!\nnvm: using node 22\n__ACP_PATH__/Users/dev/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin__ACP_PATH__\n';
  assert.equal(parseShellPath(output), '/Users/dev/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin');
  assert.equal(parseShellPath('no markers here'), undefined);
  assert.equal(parseShellPath('__ACP_PATH____ACP_PATH__'), undefined);
});

test('the login shell is asked for PATH on macOS and Linux, never on Windows', () => {
  assert.deepEqual(shellPathCommand('darwin', { SHELL: '/bin/zsh' }), { file: '/bin/zsh', args: ['-ilc', 'printf "__ACP_PATH__%s__ACP_PATH__" "$PATH"'] });
  assert.equal(shellPathCommand('linux', {})?.file, '/bin/sh', 'a missing SHELL falls back to /bin/sh');
  assert.equal(shellPathCommand('win32', { SHELL: 'C:\\bash.exe' }), undefined);
  // A SHELL that is not an absolute path is not run.
  assert.equal(shellPathCommand('linux', { SHELL: 'zsh; rm -rf ~' })?.file, '/bin/sh');
});

// ---- The menu ----

const labels = (items: MenuItem[]) => items.map(item => item.label ?? item.role);
const find = (items: MenuItem[], label: string) => items.find(item => item.label === label || item.role === label);
const flat = (items: MenuItem[]): MenuItem[] => items.flatMap(item => [item, ...flat(item.submenu ?? [])]);

test('macOS has the app menu first and a Window menu', () => {
  const menu = menuTemplate('darwin', { appName: 'acp', dev: false });
  assert.deepEqual(labels(menu), ['acp', 'File', 'Edit', 'View', 'Window', 'Help']);
  const app = flat(find(menu, 'acp')!.submenu!);
  for (const role of ['about', 'hide', 'quit']) assert.ok(app.some(item => item.role === role), role);
});

test('Windows and Linux have File, Edit, View and Help, with Quit in File', () => {
  for (const platform of ['win32', 'linux'] as const) {
    const menu = menuTemplate(platform, { appName: 'acp', dev: false });
    assert.deepEqual(labels(menu), ['File', 'Edit', 'View', 'Help'], platform);
    assert.ok(find(menu, 'File')!.submenu!.some(item => item.role === 'quit'));
  }
});

test('copy and paste work, because the Edit menu has their roles', () => {
  const edit = find(menuTemplate('darwin', { appName: 'acp', dev: false }), 'Edit')!.submenu!;
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) assert.ok(edit.some(item => item.role === role), role);
});

test('Open Project is in File, and developer tools only in development', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const file = find(menuTemplate(platform, { appName: 'acp', dev: false }), 'File')!.submenu!;
    assert.ok(file.some(item => item.action === 'open-project' && item.accelerator === 'CmdOrCtrl+O'));
    assert.ok(!flat(menuTemplate(platform, { appName: 'acp', dev: false })).some(item => item.role === 'toggleDevTools'));
    assert.ok(flat(menuTemplate(platform, { appName: 'acp', dev: true })).some(item => item.role === 'toggleDevTools'));
  }
});

test('recent projects appear under File > Open Recent', () => {
  const file = find(menuTemplate('linux', { appName: 'acp', dev: false, recent: ['/home/dev/a', '/home/dev/b'] }), 'File')!.submenu!;
  const recent = find(file, 'Open Recent')!.submenu!;
  assert.deepEqual(recent.map(item => [item.label, item.action, item.project]), [['/home/dev/a', 'open-recent', '/home/dev/a'], ['/home/dev/b', 'open-recent', '/home/dev/b']]);
});

// ---- Recent projects ----

test('the newest project comes first, without repeats, at most eight', () => {
  let list: string[] = [];
  for (let i = 0; i < 10; i++) list = rememberProject(list, `/p/${i}`);
  list = rememberProject(list, '/p/5');
  assert.equal(list.length, 8);
  assert.equal(list[0], '/p/5');
  assert.equal(list.filter(item => item === '/p/5').length, 1);
});

// ---- What goes into the app ----

test('staging copies acp’s build, the web app and the design skills, without maps or type files', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-stage-'));
  const out = path.join(repo, 'desktop', 'acp');
  const write = (file: string, text = 'x') => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); };
  try {
    for (const file of ['dist/src/cli/main.js', 'dist/src/cli/main.js.map', 'dist/src/cli/main.d.ts', 'dist/tests/x.test.js', 'web/dist/index.html', 'design-library/skills/skills.json', 'design-library/skills/forms/SKILL.md', 'package.json', 'LICENSE']) write(file);
    const result = stageAcp(repo, out);
    const has = (file: string) => fs.existsSync(path.join(out, file));
    for (const file of ['dist/src/cli/main.js', 'web/dist/index.html', 'design-library/skills/skills.json', 'design-library/skills/forms/SKILL.md', 'package.json', 'LICENSE']) assert.ok(has(file), file);
    for (const file of ['dist/src/cli/main.js.map', 'dist/src/cli/main.d.ts', 'dist/tests/x.test.js']) assert.ok(!has(file), file);
    assert.equal(result.web, true);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('staging refuses an unbuilt acp and says when the web app is missing', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-stage-'));
  try {
    assert.throws(() => stageAcp(repo, path.join(repo, 'out')), /acp is not built/);
    fs.mkdirSync(path.join(repo, 'dist', 'src', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'src', 'cli', 'main.js'), '');
    fs.writeFileSync(path.join(repo, 'package.json'), '{}');
    assert.throws(() => stageAcp(repo, path.join(repo, 'out')), /design-library\/skills/);
    fs.mkdirSync(path.join(repo, 'design-library', 'skills'), { recursive: true });
    assert.throws(() => stageAcp(repo, path.join(repo, 'out')), /skills.json/);
    fs.writeFileSync(path.join(repo, 'design-library', 'skills', 'skills.json'), '{}');
    assert.equal(stageAcp(repo, path.join(repo, 'out')).web, false);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('desktop readiness rejects a health response from another instance', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'x-acp-instance': 'someone-else' } });
  try {
    await assert.rejects(waitForHealth('http://127.0.0.1:12345', { instance: 'ours', timeoutMs: 5, intervalMs: 1 }), /did not start/);
    globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'x-acp-instance': 'ours' } });
    await waitForHealth('http://127.0.0.1:12345', { instance: 'ours' });
  } finally { globalThis.fetch = original; }
});

test('desktop authentication is restricted to its own window and current server origin',()=>{
 assert.equal(authorizeDesktopRequest(ORIGIN+'/api/access',ORIGIN,7,7),true);
 assert.equal(authorizeDesktopRequest(ORIGIN+'/api/access',ORIGIN,8,7),false);
 assert.equal(authorizeDesktopRequest('https://example.test/api/access',ORIGIN,7,7),false);
 assert.equal(authorizeDesktopRequest(ORIGIN+'/api/access',undefined,7,7),false);
 assert.equal(authorizeDesktopRequest(ORIGIN+'/api/access',ORIGIN,7,undefined),false);
 assert.equal(authorizeDesktopRequest('http://user:secret@127.0.0.1:51234/api/access',ORIGIN,7,7),false);
});

test('a page is shown only when the server that started for this launch answered it',()=>{
 assert.equal(answeredByInstance({'X-Acp-Instance':['ours']},'ours'),true);
 assert.equal(answeredByInstance({'x-acp-instance':['someone-else']},'ours'),false);
 assert.equal(answeredByInstance({'content-type':['text/html']},'ours'),false);
 assert.equal(answeredByInstance(undefined,'ours'),false);
 assert.equal(answeredByInstance({'x-acp-instance':['ours','ours']},'ours'),false,'one answer names one instance');
});

test('each server log is closed once the server has exited and its output has drained', async () => {
  const { PassThrough } = await import('node:stream');
  const log = new PassThrough();
  let text = '';
  log.on('data', chunk => { text += chunk; });
  const out = new PassThrough();
  const err = new PassThrough();
  out.pipe(log, { end: false });
  err.pipe(log, { end: false });
  let exit!: (why: string) => void;
  const done = closeLogWhenDone(log, [out, err], new Promise<string>(resolve => { exit = resolve; }));
  exit('exited with code 0');
  out.end('last words\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(log.writableEnded, false, 'stderr may still have output');
  err.end();
  await done;
  assert.equal(log.writableEnded, true);
  assert.match(text, /last words\n--- acp exited with code 0\n$/);
});

test('while a server is replaced, nothing answering on an earlier server\'s port reaches the window', () => {
  const ours = { 'x-acp-instance': ['ours'] };
  const retired = new Set(['http://127.0.0.1:5001']);
  // Between stopping one server and verifying the next there is no current server.
  assert.equal(responseVerdict('http://127.0.0.1:5001/', undefined, retired, ours), 'cancel');
  assert.equal(responseVerdict('http://127.0.0.1:5001/', { origin: 'http://127.0.0.1:5002', instance: 'ours' }, retired, ours), 'cancel');
  // The current server's own answers get the policy; an impostor on its port is refused.
  assert.equal(responseVerdict('http://127.0.0.1:5002/', { origin: 'http://127.0.0.1:5002', instance: 'ours' }, retired, ours), 'acp');
  assert.equal(responseVerdict('http://127.0.0.1:5002/', { origin: 'http://127.0.0.1:5002', instance: 'ours' }, retired, { 'x-acp-instance': ['theirs'] }), 'cancel');
  // A server that has exited is no longer acp, even with the right marker.
  assert.equal(responseVerdict('http://127.0.0.1:5002/', { origin: 'http://127.0.0.1:5002', instance: 'ours', gone: true }, retired, ours), 'cancel');
  // A port reused by the next server is acp's again once that server is current.
  assert.equal(responseVerdict('http://127.0.0.1:5001/', { origin: 'http://127.0.0.1:5001', instance: 'ours' }, retired, ours), 'acp');
  // Anything else (an external page opened in the browser) is not this hook's business.
  assert.equal(responseVerdict('https://example.test/', undefined, retired, {}), 'other');
});

test('switching projects unloads the old page before the new server is current', async () => {
  const { replaceServer } = await import('../desktop/src/core/switch.js');
  const order: string[] = [];
  const step = (name: string) => async () => { order.push(name); };
  // The new server may reuse the old port; the old page must be gone before its token is handed out.
  await replaceServer({ stop: step('stop'), unload: step('unload'), start: step('start') }, true);
  assert.deepEqual(order, ['stop', 'unload', 'start']);
  order.length = 0;
  await replaceServer({ stop: step('stop'), unload: step('unload'), start: step('start') }, false);
  assert.deepEqual(order, ['stop', 'start']);
});

test('a switch step that never finishes ends in an error naming it, so the person can try again', async () => {
  const { replaceServer } = await import('../desktop/src/core/switch.js');
  const never = () => new Promise<void>(() => {});
  const done = async () => {};
  const limits = { stop: 50, unload: 50, start: 50, load: 50 };
  const cases: Array<[string, RegExp]> = [['stop', /old server did not stop/], ['unload', /old page did not close/], ['start', /new server did not start/], ['load', /new page did not load/]];
  for (const [stuck, message] of cases) {
    const steps = { stop: done, unload: done, start: done, load: done, [stuck]: never };
    const began = Date.now();
    await assert.rejects(replaceServer(steps, true, limits), message, stuck);
    assert.ok(Date.now() - began < 2000, `${stuck} was given up on in time`);
  }
  // Steps that finish are unaffected, and the page load comes last.
  const order: string[] = [];
  const step = (name: string) => async () => { order.push(name); };
  await replaceServer({ stop: step('stop'), unload: step('unload'), start: step('start'), load: step('load') }, true, limits);
  assert.deepEqual(order, ['stop', 'unload', 'start', 'load']);
});

test('after a switch step that never settles, the next open still runs, and the dialog names that step', async () => {
  const { replaceServer, switchFailure, SwitchStepError } = await import('../desktop/src/core/switch.js');
  const { oneAtATime } = await import('../desktop/src/core/queue.js');
  const open = oneAtATime();
  const limits = { stop: 50, unload: 50, start: 50, load: 50 };
  const done = async () => {};
  const stuck = open(() => replaceServer({ stop: done, unload: () => new Promise<void>(() => {}), start: done, load: done }, true, limits));
  const failure = await stuck.then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof SwitchStepError && failure.step === 'unload');
  const next = await Promise.race([open(async () => 'ran'), new Promise(resolve => setTimeout(() => resolve('blocked'), 1000))]);
  assert.equal(next, 'ran', 'Open, Open Recent and Reload are not held by the stuck step');
  assert.match(switchFailure(failure), /previous page/i);
  assert.match(switchFailure(new SwitchStepError('load', 'x')), /could not show/i);
  assert.match(switchFailure(new Error('boom')), /server could not start/i);
});

test('a page left from a stopped server sends nothing to its port', () => {
  const retired = new Set(['http://127.0.0.1:5001']);
  const current = { origin: 'http://127.0.0.1:5002', instance: 'ours' };
  // An upload or follow-up from the old page must not reach whatever took that port.
  assert.equal(requestAllowed('http://127.0.0.1:5001/api/app/threads', undefined, retired), false);
  assert.equal(requestAllowed('http://127.0.0.1:5001/api/app/threads', current, retired), false);
  // Refused from the moment the server exits (gone), not once its exit message is ready, up to a second later while stderr drains.
  assert.equal(requestAllowed('http://127.0.0.1:5002/api/app/threads', { ...current, gone: true }, retired), false);
  assert.equal(responseVerdict('http://127.0.0.1:5002/', { ...current, gone: true }, retired, { 'x-acp-instance': ['ours'] }), 'cancel');
  // The current, running server is reached as usual, and so is anything that is not acp's.
  assert.equal(requestAllowed('http://127.0.0.1:5002/api/app/threads', current, retired), true);
  assert.equal(requestAllowed('https://example.test/', undefined, retired), true);
  assert.equal(requestAllowed('devtools://devtools/x', current, retired), true);
});

test('the utility bootstrap restores empty variables without carrying credential values',()=>{
 const message=serverBootstrap('/app/main.js',['ui'],{GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'user.name',GIT_CONFIG_VALUE_0:'',API_KEY:'synthetic-value',ABSENT:undefined});
 assert.deepEqual(message,{entry:'/app/main.js',args:['ui'],emptyEnvironment:['GIT_CONFIG_VALUE_0']});
 assert.equal(JSON.stringify(message).includes('synthetic-value'),false);
});

// ---- Electron fuses and the release-exposure check ----

test('the app runs as a session worker only for a well-formed session id, with acp’s own entry', async () => {
  const { parseWorkerArgs, workerArgv } = await import('../desktop/src/core/worker.js');
  assert.equal(parseWorkerArgs(['/app/acp']), undefined, 'a normal start');
  assert.deepEqual(parseWorkerArgs(['/app/acp', '--acp-session-worker', 's-mxhjj7ld62d3']), { sessionId: 's-mxhjj7ld62d3' });
  assert.deepEqual(parseWorkerArgs(['/electron', '/repo/desktop', '--no-sandbox', '--acp-session-worker', 's-abc', '3']), { sessionId: 's-abc', turn: 3 });
  // A turn's launch token (16 hex characters) goes through to the worker, which runs only the launch it was started for.
  assert.deepEqual(parseWorkerArgs(['/app/acp', '--acp-session-worker', 's-abc', '3', '0123456789abcdef']), { sessionId: 's-abc', turn: 3, launch: '0123456789abcdef' });
  assert.deepEqual(workerArgv('/app/acp', '/m.js', { sessionId: 's-abc', turn: 3, launch: '0123456789abcdef' }), ['/app/acp', '/m.js', 'sessions:work', 's-abc', '3', '0123456789abcdef']);
  for (const bad of [['s-abc', '3', 'ABCDEF0123456789'], ['s-abc', '3', '0123'], ['s-abc', '3', '0123456789abcdef', 'x']]) assert.equal(parseWorkerArgs(['/app/acp', '--acp-session-worker', ...bad]), 'invalid', JSON.stringify(bad));
  for (const bad of [[], ['../x'], ['-x'], ['s-abc;rm'], ['S-ABC'], ['s-abc', '0'], ['s-abc', '1e3'], ['s-abc', '2', '/tmp/evil.js'], ['s-' + 'a'.repeat(80)]]) {
    assert.equal(parseWorkerArgs(['/app/acp', '--acp-session-worker', ...bad]), 'invalid', JSON.stringify(bad));
  }
  assert.deepEqual(workerArgv('/app/acp', '/res/acp/dist/src/cli/main.js', { sessionId: 's-abc', turn: 2 }), ['/app/acp', '/res/acp/dist/src/cli/main.js', 'sessions:work', 's-abc', '2']);
  assert.deepEqual(workerArgv('/app/acp', '/m.js', { sessionId: 's-abc' }), ['/app/acp', '/m.js', 'sessions:work', 's-abc']);
});

test('the packaged app turns off running as Node, NODE_OPTIONS and --inspect, and checks its archive', () => {
  const config = fs.readFileSync(new URL('../../desktop/electron-builder.yml', import.meta.url), 'utf8');
  const fuses = config.slice(config.indexOf('electronFuses:')).split('\n').slice(1).filter(line => /^\s+\w+:/.test(line)).map(line => line.trim().split(/:\s*/));
  const set = Object.fromEntries(fuses.filter(([, value]) => value === 'true' || value === 'false'));
  assert.deepEqual({ runAsNode: set.runAsNode, enableNodeOptionsEnvironmentVariable: set.enableNodeOptionsEnvironmentVariable, enableNodeCliInspectArguments: set.enableNodeCliInspectArguments, enableEmbeddedAsarIntegrityValidation: set.enableEmbeddedAsarIntegrityValidation, onlyLoadAppFromAsar: set.onlyLoadAppFromAsar },
    { runAsNode: 'false', enableNodeOptionsEnvironmentVariable: 'false', enableNodeCliInspectArguments: 'false', enableEmbeddedAsarIntegrityValidation: 'true', onlyLoadAppFromAsar: 'true' });
});

const SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
const wire = (states: string) => Buffer.concat([Buffer.from('junk'), Buffer.from(SENTINEL), Buffer.from([1, states.length]), Buffer.from(states), Buffer.from('tail')]);

test('fuses are read from the binary, and every wire in a universal binary must be safe', async () => {
  const { readFuseWires, fuseProblems } = await import('../desktop/src/core/release.js');
  const safe = '00001100';
  assert.deepEqual(readFuseWires(wire(safe))[0].runAsNode, 'off');
  assert.deepEqual(fuseProblems(readFuseWires(wire(safe))), []);
  assert.match(fuseProblems(readFuseWires(wire('10001100'))).join('\n'), /runAsNode is on/);
  assert.match(fuseProblems(readFuseWires(wire('00101100'))).join('\n'), /enableNodeOptionsEnvironmentVariable is on/);
  assert.match(fuseProblems(readFuseWires(wire('00011100'))).join('\n'), /enableNodeCliInspectArguments is on/);
  assert.match(fuseProblems(readFuseWires(wire('00000100'))).join('\n'), /enableEmbeddedAsarIntegrityValidation is off/);
  assert.match(fuseProblems(readFuseWires(Buffer.concat([wire(safe), wire('10001100')]))).join('\n'), /runAsNode is on/, 'the second slice counts too');
  assert.throws(() => readFuseWires(Buffer.from('no fuses here')), /fuse/);
});

/** A minimal asar archive: the header pickle, then the files' bytes. */
function asar(files: Record<string, string>) {
  const tree: Record<string, unknown> = {};
  const bodies: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const parts = name.split('/');
    let folder = tree;
    for (const part of parts.slice(0, -1)) folder = ((folder[part] ??= { files: {} }) as { files: Record<string, unknown> }).files;
    const body = Buffer.from(text);
    folder[parts.at(-1)!] = { size: body.length, offset: String(offset) };
    offset += body.length;
    bodies.push(body);
  }
  const json = Buffer.from(JSON.stringify({ files: tree }));
  const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4);
  json.copy(padded);
  const pickle = Buffer.alloc(8 + padded.length);
  pickle.writeUInt32LE(4 + padded.length, 0);
  pickle.writeUInt32LE(json.length, 4);
  padded.copy(pickle, 8);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(pickle.length, 4);
  return Buffer.concat([head, pickle, ...bodies]);
}

test('the archive is listed and read without any package', async () => {
  const { asarEntries } = await import('../desktop/src/core/release.js');
  const entries = asarEntries(asar({ 'package.json': '{}', 'dist/main.js': 'console.log(1)' }));
  assert.deepEqual(entries.map(entry => [entry.path, entry.data.toString()]), [['package.json', '{}'], ['dist/main.js', 'console.log(1)']]);
});

test('a release must not carry source maps, sources, keys, env files, local state or secrets', async () => {
  const { exposureProblems } = await import('../desktop/src/core/release.js');
  const clean = [{ path: 'app.asar/dist/main.js', data: Buffer.from('const a = 1;') }, { path: 'acp/dist/src/cli/main.js', data: Buffer.from('ok') }, { path: 'acp/web/dist/index.html', data: Buffer.from('<html>') }];
  assert.deepEqual(exposureProblems(clean), []);
  const fake = ['gh', 'p_', 'A'.repeat(36)].join('');
  const bad = [
    { path: 'app.asar/dist/main.js.map', data: Buffer.from('{}') },
    { path: 'acp/src/cli/main.ts', data: Buffer.from('') },
    { path: 'acp/.env', data: Buffer.from('') },
    { path: 'acp/certs/signing.p12', data: Buffer.from('') },
    { path: 'acp/.acp/local/handoff.md', data: Buffer.from('') },
    { path: 'acp/.data/acp.sqlite', data: Buffer.from('') },
    { path: 'acp/.git/config', data: Buffer.from('') },
    { path: 'acp/dist/src/leak.js', data: Buffer.from(`const token = "${fake}";`) },
    { path: 'acp/dist/src/key.js', data: Buffer.from('-----BEGIN PRIVATE KEY-----') },
    // Any text is read, whatever its name: a skill folder's LICENSE has no extension.
    { path: 'acp/design-library/skills/forms/LICENSE', data: Buffer.from(`token ${fake}`) },
    { path: 'acp/design-library/skills/forms/notes.rst', data: Buffer.from(`token ${fake}`) },
    // A known text format is read even with a NUL byte in it.
    { path: 'acp/dist/src/hidden.js', data: Buffer.from(`/*\0*/ const t = "${fake}";`) },
  ];
  const problems = exposureProblems(bad);
  assert.equal(problems.length, bad.length, problems.join('\n'));
  assert.equal(problems.join('\n').includes(fake), false, 'the report never repeats a secret');
  // Binary files (images, fonts) are not read as text, so their bytes never give a false match.
  assert.deepEqual(exposureProblems([{ path: 'acp/web/dist/logo.png', data: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]), Buffer.from(fake)]) }]), []);
});

test('project opens run one after another, and a failed one does not block the next', async () => {
  const { oneAtATime } = await import('../desktop/src/core/queue.js');
  const order: string[] = [];
  const run = oneAtATime();
  const slow = (name: string, ms: number, fail = false) => run(async () => { order.push(`start ${name}`); await new Promise(resolve => setTimeout(resolve, ms)); order.push(`end ${name}`); if (fail) throw new Error(name); return name; });
  const results = await Promise.allSettled([slow('a', 30, true), slow('b', 5), slow('c', 1)]);
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.deepEqual(results.map(result => result.status), ['rejected', 'fulfilled', 'fulfilled']);
});

test('without a window, Windows and Linux quit after startup; macOS keeps its menu bar', async () => {
  const { quitWithoutWindow } = await import('../desktop/src/core/queue.js');
  assert.equal(quitWithoutWindow('win32', false), true);
  assert.equal(quitWithoutWindow('linux', false), true);
  assert.equal(quitWithoutWindow('darwin', false), false);
  assert.equal(quitWithoutWindow('linux', true), false);
});

// ---- The app's icon ----

// Without these files electron-builder ships Electron's own icon.
test('the installers carry acp’s own icon, at the sizes each system needs', () => {
  const icon = (name: string) => fs.readFileSync(path.join(process.cwd(), 'desktop', 'build', name));
  const png = icon('icon.png');
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1024, 1024]);
  const icns = icon('icon.icns');
  assert.equal(icns.toString('latin1', 0, 4), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length, 'the whole file is there');
  assert.ok(icns.includes('ic10'), 'holds the 1024-pixel size');
});

/** The colour at (x, y) of an 8-bit RGBA PNG with no interlace, as [r, g, b, a]. */
function pngPixel(png: Buffer, x: number, y: number): number[] {
  const width = png.readUInt32BE(16);
  assert.deepEqual([png[24], png[25], png[28]], [8, 6, 0], 'an 8-bit RGBA PNG without interlace');
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks));
  const stride = width * 4;
  const rows: Buffer[] = [];
  for (let row = 0; row <= y; row++) {
    const filter = raw[row * (stride + 1)];
    const line = Buffer.from(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)));
    const up = rows[row - 1];
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? line[i - 4] : 0, b = up ? up[i] : 0, c = up && i >= 4 ? up[i - 4] : 0;
      const paeth = () => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
      line[i] = (line[i] + [0, a, b, (a + b) >> 1, paeth()][filter]) & 255;
    }
    rows.push(line);
  }
  return [...rows[y].subarray(x * 4, x * 4 + 4)];
}

// The chosen mark is the letter a as a chat bubble: its middle is the a's
// hole, in the tile's colour, ringed by the mark's green.
test('the icon is the chosen mark: the bowl of the a, with its hole in the middle', () => {
  const png = fs.readFileSync(path.join(process.cwd(), 'desktop', 'build', 'icon.png'));
  const green = (p: number[]) => p[1] > 180 && p[1] > p[0] + 20;
  assert.equal(green(pngPixel(png, 512, 512)), false, 'the hole');
  assert.equal(green(pngPixel(png, 512, 300)), true, 'the bowl above it');
  assert.equal(green(pngPixel(png, 700, 700)), true, 'the bubble\u2019s square corner');
  assert.equal(green(pngPixel(png, 330, 700)), false, 'beside the round side, the tile');
});

// Windows takes the icon from acp.exe's own resources, and an AppImage run
// without desktop integration has no .desktop file to take one from.
test('acp.exe gets acp’s icon while unsigned, and Linux windows carry the icon themselves', () => {
  // Git on Windows checks the file out with CRLF line endings.
  const config = fs.readFileSync(path.join(process.cwd(), 'desktop', 'electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n');
  const win = config.slice(config.indexOf('\nwin:'), config.indexOf('\nnsis:'));
  assert.doesNotMatch(win, /signAndEditExecutable:\s*false/, 'that skips the icon as well as signing');
  assert.match(win, /signExecutable:\s*false/);
  assert.match(config, /- from: build\/icon\.png\n\s+to: icon\.png/, 'the icon ships beside the app for Linux windows');
  assert.equal((windowOptions('linux', '/p.cjs', '/r/icon.png') as { icon?: string }).icon, '/r/icon.png');
  assert.equal('icon' in windowOptions('darwin', '/p.cjs', '/r/icon.png'), false, 'macOS and Windows take it from the app');
  assert.equal('icon' in windowOptions('win32', '/p.cjs', '/r/icon.png'), false);
});
