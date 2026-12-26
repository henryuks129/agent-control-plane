import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFolders, widenPath, prepareEnvironment } from '../src/process/search-path.js';
import { workerLaunch } from '../src/sessions/process.js';

// These describe each operating system to the functions, so every case runs
// on every computer and in every CI runner.
const onDisk = (...folders: string[]) => (folder: string) => folders.includes(folder);

// ---- Where agents are installed ----

test('an Apple silicon Mac finds Homebrew under /opt/homebrew', () => {
  const folders = agentFolders({ platform: 'darwin', home: '/Users/dev', env: {} });
  assert.ok(folders.indexOf('/opt/homebrew/bin') < folders.indexOf('/usr/local/bin'), 'Apple silicon Homebrew comes before the Intel one');
  assert.ok(folders.includes('/usr/local/bin'), 'Intel Homebrew and hand installs still count');
  assert.ok(folders.includes('/Users/dev/.local/bin'), 'Claude Code native installer');
  assert.ok(folders.includes('/Users/dev/.npm-global/bin'), 'npm global folder set by hand');
});

test('Linux finds ~/.local/bin, Linuxbrew and snaps', () => {
  const folders = agentFolders({ platform: 'linux', home: '/home/dev', env: {} });
  for (const folder of ['/home/dev/.local/bin', '/home/linuxbrew/.linuxbrew/bin', '/home/dev/.linuxbrew/bin', '/usr/local/bin', '/snap/bin']) assert.ok(folders.includes(folder), folder);
  assert.ok(!folders.includes('/opt/homebrew/bin'));
});

test('npm_config_prefix and PNPM_HOME are used when set', () => {
  const unix = agentFolders({ platform: 'linux', home: '/home/dev', env: { npm_config_prefix: '/home/dev/.npm', PNPM_HOME: '/home/dev/.pnpm' } });
  assert.ok(unix.includes('/home/dev/.npm/bin'));
  assert.ok(unix.includes('/home/dev/.pnpm'));
  // On Windows npm puts the commands in the prefix folder itself, with no bin.
  const windows = agentFolders({ platform: 'win32', home: 'C:\\Users\\dev', env: { npm_config_prefix: 'D:\\npm' } });
  assert.ok(windows.includes('D:\\npm'));
});

test('Windows finds the npm global folder in AppData', () => {
  const folders = agentFolders({ platform: 'win32', home: 'C:\\Users\\dev', env: { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' } });
  assert.ok(folders.includes('C:\\Users\\dev\\AppData\\Roaming\\npm'));
  assert.ok(!folders.some(folder => folder.startsWith('/')), 'no Unix folders on Windows');
});

// ---- Node version managers ----
// A tool installed with npm lives in the bin folder of the Node version that
// was active then, which may not be the version a new shell uses.

const listing = (folders: Record<string, string[]>) => (folder: string) => folders[folder] ?? [];

test('every installed nvm Node version is searched, newest first', () => {
  const folders = agentFolders({ platform: 'darwin', home: '/Users/dev', env: {}, list: listing({ '/Users/dev/.nvm/versions/node': ['v22.21.1', 'v24.12.0', 'v24.22.3', 'v9.11.2', 'not-a-version'] }) });
  const nvm = folders.filter(folder => folder.includes('/.nvm/'));
  assert.deepEqual(nvm, ['/Users/dev/.nvm/versions/node/v24.22.3/bin', '/Users/dev/.nvm/versions/node/v24.12.0/bin', '/Users/dev/.nvm/versions/node/v22.21.1/bin', '/Users/dev/.nvm/versions/node/v9.11.2/bin']);
});

test('NVM_DIR is used when it is set', () => {
  const folders = agentFolders({ platform: 'linux', home: '/home/dev', env: { NVM_DIR: '/opt/nvm' }, list: listing({ '/opt/nvm/versions/node': ['v22.1.0'] }) });
  assert.ok(folders.includes('/opt/nvm/versions/node/v22.1.0/bin'));
  assert.ok(!folders.some(folder => folder.startsWith('/home/dev/.nvm')));
});

test('fnm, asdf and mise installs are searched too', () => {
  const mac = agentFolders({ platform: 'darwin', home: '/Users/dev', env: {}, list: listing({ '/Users/dev/Library/Application Support/fnm/node-versions': ['v22.3.0'] }) });
  assert.ok(mac.includes('/Users/dev/Library/Application Support/fnm/node-versions/v22.3.0/installation/bin'));
  const linux = agentFolders({ platform: 'linux', home: '/home/dev', env: {}, list: listing({ '/home/dev/.local/share/fnm/node-versions': ['v20.1.0'] }) });
  assert.ok(linux.includes('/home/dev/.local/share/fnm/node-versions/v20.1.0/installation/bin'));
  for (const folder of ['/home/dev/.asdf/shims', '/home/dev/.local/share/mise/shims']) assert.ok(linux.includes(folder), folder);
});

test('a tool under a Node version that is not nvm’s default is found, after the person’s own PATH', () => {
  const env = { PATH: '/Users/dev/.nvm/versions/node/v24.22.3/bin:/usr/bin:/bin' };
  const result = widenPath(env, { platform: 'darwin', home: '/Users/dev', exists: () => true, list: listing({ '/Users/dev/.nvm/versions/node': ['v24.12.0', 'v24.22.3'] }) });
  const parts = result.split(':');
  assert.deepEqual(parts.slice(0, 3), ['/Users/dev/.nvm/versions/node/v24.22.3/bin', '/usr/bin', '/bin'], 'the default Node stays first');
  assert.ok(parts.includes('/Users/dev/.nvm/versions/node/v24.12.0/bin'));
  assert.equal(parts.filter(part => part.endsWith('v24.22.3/bin')).length, 1);
});

// ---- Adding them to PATH ----

test('missing folders that exist are added after the person’s own entries', () => {
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  const result = widenPath(env, { platform: 'darwin', home: '/Users/dev', exists: onDisk('/opt/homebrew/bin', '/Users/dev/.local/bin') });
  assert.equal(result, '/usr/bin:/bin:/usr/sbin:/sbin:/Users/dev/.local/bin:/opt/homebrew/bin');
});

test('folders already on PATH keep their place and are not repeated', () => {
  const env = { PATH: '/usr/local/bin:/usr/bin:/opt/homebrew/bin' };
  const result = widenPath(env, { platform: 'darwin', home: '/Users/dev', exists: onDisk('/opt/homebrew/bin', '/usr/local/bin') });
  assert.equal(result, '/usr/local/bin:/usr/bin:/opt/homebrew/bin');
});

test('a folder ending in a slash counts as already on PATH', () => {
  const result = widenPath({ PATH: '/opt/homebrew/bin/:/usr/bin' }, { platform: 'darwin', home: '/Users/dev', exists: onDisk('/opt/homebrew/bin') });
  assert.equal(result, '/opt/homebrew/bin/:/usr/bin');
});

// Set but empty, unlike an unset PATH, which means the system folders.
// Its one empty entry means the current folder, which stays first.
test('an empty PATH gets the folders that exist, after the current folder it already meant', () => {
  assert.equal(widenPath({ PATH: '' }, { platform: 'linux', home: '/home/dev', exists: onDisk('/usr/local/bin') }), ':/usr/local/bin');
});

test('Windows uses ; and matches folders without regard to case, whatever the variable is called', () => {
  const env = { Path: 'C:\\Windows\\system32;c:\\users\\dev\\appdata\\roaming\\npm', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' };
  const result = widenPath(env, { platform: 'win32', home: 'C:\\Users\\dev', exists: onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm', 'C:\\Users\\dev\\scoop\\shims') });
  assert.equal(result, 'C:\\Windows\\system32;c:\\users\\dev\\appdata\\roaming\\npm;C:\\Users\\dev\\scoop\\shims');
});

test('prepareEnvironment widens PATH under the name the system uses and drops the Electron flag', () => {
  const env: Record<string, string | undefined> = { Path: 'C:\\Windows', ACP_DESKTOP_DISCOVERY: '1', ELECTRON_RUN_AS_NODE: '1', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' };
  prepareEnvironment(env, { platform: 'win32', home: 'C:\\Users\\dev', exists: onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm') });
  assert.equal(env.Path, 'C:\\Windows;C:\\Users\\dev\\AppData\\Roaming\\npm');
  assert.equal(env.PATH, undefined, 'no second PATH variable on Windows');
  assert.equal('ELECTRON_RUN_AS_NODE' in env, false, 'agents acp starts must not inherit it');
});

// ---- Starting a session worker ----

test('outside the desktop app a worker is plain Node with acp’s entry point', () => {
  const launch = workerLaunch('s1', { execPath: '/usr/local/bin/node', execArgv: [], entry: '/acp/dist/src/cli/main.js', env: { PATH: '/usr/bin' }, electron: false });
  assert.deepEqual(launch, { file: '/usr/local/bin/node', args: ['/acp/dist/src/cli/main.js', 'sessions:work', 's1'], env: { PATH: '/usr/bin' } });
});

test('inside the packaged desktop app a worker is the app itself in worker mode, never Node', () => {
  const launch = workerLaunch('s1', { execPath: '/Applications/acp.app/Contents/MacOS/acp', execArgv: ['--inspect'], entry: '/x/main.js', env: { PATH: '/usr/bin' }, electron: true });
  assert.equal(launch.file, '/Applications/acp.app/Contents/MacOS/acp');
  // The RunAsNode fuse is off, so the flag would do nothing; the app picks acp's entry itself.
  assert.deepEqual(launch.args, ['--acp-session-worker', 's1']);
  assert.equal('ELECTRON_RUN_AS_NODE' in launch.env, false);
  assert.equal(launch.env.PATH, '/usr/bin');
});

test('in desktop development the worker names the app folder Electron should load', () => {
  const launch = workerLaunch('s1', { execPath: '/repo/desktop/node_modules/electron/dist/Electron', execArgv: [], entry: '/repo/dist/src/cli/main.js', env: { PATH: '/usr/bin', ACP_DESKTOP_APP: '/repo/desktop' }, electron: true });
  assert.deepEqual(launch.args, ['/repo/desktop', '--acp-session-worker', 's1']);
  assert.equal('ACP_DESKTOP_APP' in launch.env, false, 'agents never see it');
});

test('on macOS the worker is the app the desktop names, not the helper the server runs in', () => {
  // The server is a utility process, so its execPath is the helper app, which never loads acp's main script.
  const launch = workerLaunch('s1', { execPath: '/Applications/acp.app/Contents/Frameworks/acp Helper.app/Contents/MacOS/acp Helper', execArgv: [], entry: '/x/main.js', env: { PATH: '/usr/bin', ACP_DESKTOP_EXEC: '/Applications/acp.app/Contents/MacOS/acp' }, electron: true });
  assert.equal(launch.file, '/Applications/acp.app/Contents/MacOS/acp');
  assert.deepEqual(launch.args, ['--acp-session-worker', 's1']);
  assert.equal('ACP_DESKTOP_EXEC' in launch.env, false, 'agents never see it');
});

test('a loader such as tsx is kept for the worker', () => {
  const launch = workerLaunch('s2', { execPath: 'node', execArgv: ['--import', 'tsx'], entry: '/acp/src/cli/main.ts', env: {}, electron: false });
  assert.deepEqual(launch.args, ['--import', 'tsx', '/acp/src/cli/main.ts', 'sessions:work', 's2']);
});

test('CLI and service invocations preserve their curated executable PATH', () => {
  const env = { PATH: '/trusted/bin', npm_config_prefix: '/untrusted', ELECTRON_RUN_AS_NODE: '1' };
  prepareEnvironment(env, { platform: 'linux', home: '/home/dev', exists: () => true });
  assert.equal(env.PATH, '/trusted/bin');
});

test('workers cannot enable desktop discovery from project configuration', () => {
 const env={PATH:'/trusted/bin',ACP_DESKTOP_DISCOVERY:'1',acp_desktop_discovery:'1'};
 const launch=workerLaunch('s',{execPath:'node',execArgv:[],entry:'/acp/main.js',env,electron:false});
 assert.equal(launch.env.ACP_DESKTOP_DISCOVERY,undefined);assert.equal(launch.env.acp_desktop_discovery,undefined);assert.equal(launch.env.PATH,'/trusted/bin');
 assert.equal(env.ACP_DESKTOP_DISCOVERY,'1','input is not changed');
});

test('with PATH unset, the system folders come before the agent folders', () => {
  const result = widenPath({}, { platform: 'linux', home: '/home/dev', exists: onDisk('/home/dev/.local/bin') });
  assert.equal(result, '/usr/bin:/bin:/home/dev/.local/bin');
});

test('empty PATH components, which mean the current folder, are kept', () => {
  const result = widenPath({ PATH: ':/usr/bin::/bin:' }, { platform: 'linux', home: '/home/dev', exists: onDisk('/home/dev/.local/bin') });
  assert.equal(result, ':/usr/bin::/bin::/home/dev/.local/bin');
});
