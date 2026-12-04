import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFolders, widenPath, prepareEnvironment } from '../src/core/search-path.js';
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

test('an empty PATH gets the folders that exist', () => {
  assert.equal(widenPath({}, { platform: 'linux', home: '/home/dev', exists: onDisk('/usr/local/bin') }), '/usr/local/bin');
});

test('Windows uses ; and matches folders without regard to case, whatever the variable is called', () => {
  const env = { Path: 'C:\\Windows\\system32;c:\\users\\dev\\appdata\\roaming\\npm', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' };
  const result = widenPath(env, { platform: 'win32', home: 'C:\\Users\\dev', exists: onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm', 'C:\\Users\\dev\\scoop\\shims') });
  assert.equal(result, 'C:\\Windows\\system32;c:\\users\\dev\\appdata\\roaming\\npm;C:\\Users\\dev\\scoop\\shims');
});

test('prepareEnvironment widens PATH under the name the system uses and drops the Electron flag', () => {
  const env: Record<string, string | undefined> = { Path: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1', APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' };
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

test('inside the desktop app a worker runs Electron’s binary as Node', () => {
  const launch = workerLaunch('s1', { execPath: '/Applications/acp.app/Contents/MacOS/acp', execArgv: [], entry: '/x/main.js', env: { PATH: '/usr/bin' }, electron: true });
  assert.equal(launch.file, '/Applications/acp.app/Contents/MacOS/acp');
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(launch.env.PATH, '/usr/bin');
});

test('a loader such as tsx is kept for the worker', () => {
  const launch = workerLaunch('s2', { execPath: 'node', execArgv: ['--import', 'tsx'], entry: '/acp/src/cli/main.ts', env: {}, electron: false });
  assert.deepEqual(launch.args, ['--import', 'tsx', '/acp/src/cli/main.ts', 'sessions:work', 's2']);
});
