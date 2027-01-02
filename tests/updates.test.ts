// In-app updates: the app checks a signed list of the release's files,
// downloads its own installer, and swaps itself only when every check passes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { checkManifest, installerFor, newer, UntrustedList, UpdateRefused } from '../desktop/src/core/update/manifest.js';
import { download } from '../desktop/src/core/update/download.js';
import { bundleDigest, expectStart, macStartPattern, macSwapScript, macRefusal, placeBesideApp, reportStart, stageMacUpdate } from '../desktop/src/core/update/mac.js';
import { debInstallScript, installKind, installPlan, othersCanWrite, placeAppImage, privateDir, startDetached } from '../desktop/src/core/update/install.js';
import { fetchSmall, tellPerson, verifyInstaller, NoUpdateKey } from '../desktop/src/core/update/updater.js';
import { finishRestore, readRestore, restoreScript, SNAPSHOT_SCRIPT, writeRestore } from '../desktop/src/core/update/restore.js';
import { UPDATE_KEYS } from '../desktop/src/core/update/keys.js';
import { busyWords, groupAlive, installGate, listWorkers, parseWorkers, stopForUpdate, stopWorkerGroup, withWorkingThreads } from '../desktop/src/core/update/agents.js';

const made: string[] = [];
const scratch = (name: string) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), `acp-update-${name}-`)); made.push(dir); return dir; };
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

/** A throwaway key for these tests only; the real one is the owner's. */
function testKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  return { raw, signed: (bytes: Buffer) => sign(null, bytes, privateKey).toString('base64') };
}

const FILES = ['acp-mac-apple-silicon.zip', 'acp-mac-intel.zip', 'acp-windows-x64.exe', 'acp-linux-x64.AppImage'].map(name => ({ name, size: 10, sha256: 'a'.repeat(64) }));
const manifest = (fields: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ version: '0.3.2', key: 'k1', notes: 'Faster starts', files: FILES, ...fields }));

test('versions compare by number, and a pre-release is older than its release', () => {
  assert.equal(newer('0.3.2', '0.3.1'), true);
  assert.equal(newer('0.10.0', '0.9.9'), true, 'by number, not by text');
  assert.equal(newer('0.3.1', '0.3.1'), false);
  assert.equal(newer('0.3.0', '0.3.1'), false);
  assert.equal(newer('1.0.0', '1.0.0-beta.1'), true);
  assert.equal(newer('1.0.0-beta.1', '1.0.0'), false);
  assert.equal(newer('nonsense', '0.3.1'), false);
  assert.equal(newer('1.0.0-beta.10', '1.0.0-beta.9'), true, 'numeric parts by number');
  assert.equal(newer('1.0.0-beta.9', '1.0.0-beta.10'), false);
  assert.equal(newer('1.0.0-beta', '1.0.0-alpha.5'), true);
  assert.equal(newer('1.0.0-beta.2', '1.0.0-beta'), true, 'more parts come after fewer');
  assert.equal(newer('1.0.0-rc.1', '1.0.0-1'), true, 'words come after numbers');
});

test('only a list signed with a key built into the app, for a newer version, is accepted', () => {
  const key = testKey();
  const keys = { k1: key.raw };
  const bytes = manifest();
  const accepted = checkManifest(bytes, key.signed(bytes), keys, '0.3.1');
  assert.equal(accepted.version, '0.3.2');
  assert.equal(accepted.files.length, FILES.length);

  const refused = (run: () => unknown, reason: RegExp) => assert.throws(run, (error: unknown) => error instanceof UpdateRefused && reason.test(error.message));
  refused(() => checkManifest(bytes, testKey().signed(bytes), keys, '0.3.1'), /signature/);
  refused(() => checkManifest(Buffer.concat([bytes, Buffer.from(' ')]), key.signed(bytes), keys, '0.3.1'), /signature/);
  refused(() => checkManifest(bytes, 'not base64 at all!', keys, '0.3.1'), /signature/);
  const other = manifest({ key: 'k9' });
  // After the key changes, a copy that knows only the old key is told how to get back on track.
  refused(() => checkManifest(other, key.signed(other), keys, '0.3.1'), /key this app does not know.*download acp once from its releases page/s);
  // While the key changes, an app holding both keys accepts a list signed with either.
  const newer = testKey();
  const bridged = manifest({ key: 'k2' });
  assert.equal(checkManifest(bridged, newer.signed(bridged), { k1: key.raw, k2: newer.raw }, '0.3.1').key, 'k2');
  refused(() => checkManifest(bytes, key.signed(bytes), {}, '0.3.1'), /key/);
  refused(() => checkManifest(bytes, key.signed(bytes), keys, '0.3.2'), /not newer/);
  refused(() => checkManifest(bytes, key.signed(bytes), keys, '0.4.0'), /not newer/);
  for (const files of [[], [{ name: '../evil.zip', size: 1, sha256: 'a'.repeat(64) }], [{ name: 'acp-mac-intel.zip', size: -1, sha256: 'a'.repeat(64) }], [{ name: 'acp-mac-intel.zip', size: 1, sha256: 'xyz' }]]) {
    const bad = manifest({ files });
    refused(() => checkManifest(bad, key.signed(bad), keys, '0.3.1'), /file/);
  }
  const unsafeVersion = manifest({ version: '0.3.2/../../x' });
  refused(() => checkManifest(unsafeVersion, key.signed(unsafeVersion), keys, '0.3.1'), /version/);
});

test('the shipped app holds only real public keys: 32 bytes each', () => {
  for (const [id, raw] of Object.entries(UPDATE_KEYS)) {
    assert.match(id, /^[a-z0-9-]+$/);
    assert.equal(Buffer.from(raw, 'base64').length, 32, id);
  }
});

test('each install takes its own release file', () => {
  assert.equal(installerFor('darwin', 'arm64', 'mac-app'), 'acp-mac-apple-silicon.zip');
  assert.equal(installerFor('darwin', 'x64', 'mac-app'), 'acp-mac-intel.zip');
  assert.equal(installerFor('win32', 'x64', 'nsis'), 'acp-windows-x64.exe');
  assert.equal(installerFor('win32', 'arm64', 'nsis'), 'acp-windows-arm64.exe');
  assert.equal(installerFor('linux', 'x64', 'appimage'), 'acp-linux-x64.AppImage');
  assert.equal(installerFor('linux', 'arm64', 'deb'), 'acp-linux-arm64.deb');
  assert.equal(installerFor('linux', 'ia32', 'deb'), null);
  assert.equal(installKind('linux', '/tmp/.mount_acpX/acp', { APPIMAGE: '/home/a/acp.AppImage', APPDIR: '/tmp/.mount_acpX' }), 'appimage');
  assert.equal(installKind('linux', '/opt/acp/acp', { APPIMAGE: '/home/u/Editor.AppImage', APPDIR: '/tmp/.mount_EdX' }), 'deb', 'an AppImage variable inherited from another program is not this app');
  assert.equal(installKind('linux', '/home/a/linux-unpacked/acp', { APPIMAGE: '/home/u/Editor.AppImage', APPDIR: '/tmp/.mount_EdX' }), null);
  assert.equal(installKind('linux', '/tmp/.mount_acpX/acp', { APPIMAGE: '/home/a/acp.AppImage' }), null, 'without the mount it runs from, it is not known to be the AppImage');
  assert.equal(installKind('linux', '/opt/acp/acp', {}), 'deb');
  assert.equal(installKind('linux', '/home/a/linux-unpacked/acp', {}), null, 'an unpacked folder cannot update itself');
  assert.equal(installKind('darwin', '/Applications/acp.app/Contents/MacOS/acp', {}), 'mac-app');
  assert.equal(installKind('win32', 'C:\\Users\\a\\AppData\\Local\\Programs\\acp\\acp.exe', {}), 'nsis');
});

/** Serves `body` once per request, cut short after `cut` bytes when given. */
async function serve(body: Buffer, cut?: number) {
  const server = http.createServer((_request, response) => {
    // The app stops reading a download that is too large; that is not this server's error.
    response.on('error', () => undefined);
    response.writeHead(200, { 'content-length': String(body.length) });
    if (cut === undefined) return void response.end(body);
    response.write(body.subarray(0, cut), () => response.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/file`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test('a download is kept only when it is whole and its hash matches', async () => {
  const dir = scratch('download');
  const body = Buffer.from('the installer bytes, all of them');
  const file = { name: 'acp-mac-intel.zip', size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
  const whole = await serve(body);
  try {
    const seen: number[] = [];
    const saved = await download(whole.url, dir, file, { allowHttp: true, onProgress: done => seen.push(done) });
    assert.equal(saved, path.join(dir, file.name));
    assert.deepEqual(fs.readFileSync(saved), body);
    assert.equal(seen.at(-1), body.length);
    fs.rmSync(saved);
    await assert.rejects(download(whole.url, dir, { ...file, sha256: 'b'.repeat(64) }, { allowHttp: true }), /hash/);
    await assert.rejects(download(whole.url, dir, { ...file, size: body.length - 5 }, { allowHttp: true }), /size/);
    await assert.rejects(download(whole.url, dir, file), /https/, 'only https outside tests');
  } finally { await whole.close(); }
  const half = await serve(body, 10);
  try { await assert.rejects(download(half.url, dir, file, { allowHttp: true })); } finally { await half.close(); }
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing half-written is left, and nothing under the real name');
});

test('the Mac swap replaces the app after it quits, waits for the new app to say it started, and keeps the old one otherwise', { skip: process.platform === 'win32' }, () => {
  for (const name of ['acp.app', 'acp (1).app', 'acp+.app']) {
    const dir = scratch('swap');
    const app = path.join(dir, name);
    const placed = `${app}.acp-new`;
    const make = (where: string, version: string) => { fs.mkdirSync(path.join(where, 'Contents', 'MacOS'), { recursive: true }); fs.writeFileSync(path.join(where, 'Contents', 'version'), version); };
    const script = path.join(dir, 'swap.sh');
    const log = path.join(dir, 'swap.log');
    const startedFile = path.join(dir, 'update-started');
    // A process id that has already ended stands in for the quitting app.
    const ended = spawnSync('true').pid ?? 999999;
    // Stand-ins for `open`: a new app that starts and says so, and one that never does.
    const opened = path.join(dir, 'opened');
    const starts = path.join(dir, 'starts.sh');
    fs.writeFileSync(starts, `#!/bin/sh\necho "$1" >> ${JSON.stringify(opened)}\nprintf nonce-1 > ${JSON.stringify(startedFile)}\n`, { mode: 0o755 });
    const silent = path.join(dir, 'silent.sh');
    fs.writeFileSync(silent, `#!/bin/sh\necho "$1" >> ${JSON.stringify(opened)}\n`, { mode: 0o755 });
    const run = (opener: string) => {
      fs.writeFileSync(script, macSwapScript());
      fs.rmSync(startedFile, { force: true });
      execFileSync('/bin/sh', [script, String(ended), app, placed, log, opener, startedFile, 'nonce-1', macStartPattern(app, 'acp'), '2']);
    };
    const version = () => fs.readFileSync(path.join(app, 'Contents', 'version'), 'utf8');

    make(app, 'old'); make(placed, 'new');
    run(starts);
    assert.equal(version(), 'new', name);
    assert.equal(fs.existsSync(`${app}.acp-old`), false, 'the old copy is removed once the new one has said it started');
    assert.equal(fs.existsSync(script), false, 'the script removes itself');

    // Nothing placed: the old app stays and opens again.
    run(starts);
    assert.equal(version(), 'new');
    assert.match(fs.readFileSync(log, 'utf8'), /kept/);

    // The new app never says it started, while an agent worker of the old
    // app runs from the same path: the old app is still put back, and the
    // worker is left running.
    make(placed, 'newer');
    const worker = spawn('/bin/bash', ['-c', 'exec -a "$0" sleep 30', `${app}/Contents/MacOS/acp --acp-session-worker`], { stdio: 'ignore' });
    try {
      run(silent);
      assert.equal(version(), 'new', `${name}: the app that worked is back`);
      assert.equal(fs.existsSync(`${app}.acp-old`), false);
      assert.match(fs.readFileSync(log, 'utf8'), /did not start/);
      assert.equal(worker.exitCode, null, 'the worker is not stopped');
      assert.doesNotThrow(() => process.kill(worker.pid!, 0));
    } finally {
      worker.kill();
    }
  }
});

test('the process the swap may stop is only the app itself, whatever its name, never an agent worker', { skip: process.platform === 'win32' }, () => {
  for (const app of ['/Applications/acp.app', '/Applications/acp (1).app', '/Users/a/acp+.app', '/Users/a/a.b[1]$x.app']) {
    const pattern = macStartPattern(app, 'acp');
    const matches = (line: string) => spawnSync('grep', ['-E', pattern], { input: `${line}\n` }).status === 0;
    assert.equal(matches(`${app}/Contents/MacOS/acp`), true, app);
    assert.equal(matches(`${app}/Contents/MacOS/acp --acp-session-worker`), false);
    assert.equal(matches(`${app}x/Contents/MacOS/acp`), false);
    assert.equal(matches(`/other${app}/Contents/MacOS/acp`), false);
  }
});

test('the new app says it started only for the version that was installed', () => {
  const dir = scratch('handshake');
  const expected = expectStart(dir, '0.3.2');
  assert.equal(fs.existsSync(expected.file), false);
  reportStart(dir, '0.3.1');
  assert.equal(fs.existsSync(expected.file), false, 'the old version starting again says nothing');
  reportStart(dir, '0.3.2');
  assert.equal(fs.readFileSync(expected.file, 'utf8'), expected.nonce);
  assert.match(expected.nonce, /^[0-9a-f]{32}$/);
  reportStart(dir, '0.3.2');
  assert.equal(fs.readFileSync(expected.file, 'utf8'), expected.nonce, 'a second start changes nothing');
});

test('the checked Mac app is copied beside the installed one first, so the swap only renames on one disk', { skip: process.platform !== 'darwin' }, async () => {
  const dir = scratch('beside');
  const staged = path.join(scratch('beside-staged'), 'acp.app');
  fs.mkdirSync(path.join(staged, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(staged, 'Contents', 'MacOS', 'acp'), 'new', { mode: 0o755 });
  const app = path.join(dir, 'acp.app');
  fs.mkdirSync(path.join(app, 'Contents'), { recursive: true });
  const placed = await placeBesideApp(staged, app, await bundleDigest(staged));
  assert.equal(placed, `${app}.acp-new`);
  assert.equal(await bundleDigest(placed), await bundleDigest(staged));
  // A copy that cannot be made (no room, no right to write) changes nothing.
  const locked = scratch('beside-locked');
  const lockedApp = path.join(locked, 'acp.app');
  fs.mkdirSync(path.join(lockedApp, 'Contents'), { recursive: true });
  fs.chmodSync(locked, 0o555);
  try {
    await assert.rejects(placeBesideApp(staged, lockedApp, await bundleDigest(staged)));
    assert.deepEqual(fs.readdirSync(locked), ['acp.app']);
  } finally { fs.chmodSync(locked, 0o755); }
  // A copy that does not match what was checked is removed, and refused.
  await assert.rejects(placeBesideApp(staged, app, 'f'.repeat(64)), UpdateRefused);
  assert.equal(fs.existsSync(`${app}.acp-new`), false);
});

test('the Mac app refuses to update from a place it cannot replace itself in', () => {
  assert.match(macRefusal('/private/var/folders/x/T/AppTranslocation/ABC/d/acp.app', () => true) ?? '', /Applications/);
  assert.match(macRefusal('/Applications/acp.app', () => false) ?? '', /cannot replace/);
  assert.equal(macRefusal('/Applications/acp.app', () => true), null);
});

test('Windows runs its installer silently and starts again; an AppImage replaces itself; a .deb asks for the system password', () => {
  assert.deepEqual(installPlan('nsis', 'C:\\t\\acp-windows-x64.exe', { exe: 'C:\\acp\\acp.exe' }), { file: 'C:\\t\\acp-windows-x64.exe', args: ['/S', '--force-run'], replace: null, relaunch: null });
  assert.deepEqual(installPlan('appimage', '/home/a/.acp-0.3.2.AppImage', { exe: '/tmp/.mount/acp', appImage: '/home/a/acp.AppImage' }), { file: null, args: [], replace: { from: '/home/a/.acp-0.3.2.AppImage', to: '/home/a/acp.AppImage' }, relaunch: '/home/a/acp.AppImage' });
  assert.deepEqual(installPlan('deb', '/tmp/acp-linux-x64.deb', { exe: '/opt/acp/acp' }, 'ab'.repeat(32)), { file: 'pkexec', args: ['/bin/sh', '-c', debInstallScript(), 'acp-install', '/tmp/acp-linux-x64.deb', 'ab'.repeat(32)], replace: null, relaunch: '/opt/acp/acp' });
});

test('after a restart the app comes back to the same project and page, drafts included', () => {
  const dir = scratch('restore');
  const file = path.join(dir, 'restore.json');
  const now = 1_000_000;
  writeRestore(file, { project: '/code/app', url: '/threads/t1', storage: { 'acp-draft:t1': 'half a thought', 'acp-theme': 'dark' } }, now);
  const back = readRestore(file, now + 5_000);
  assert.deepEqual(back, { project: '/code/app', url: '/threads/t1', storage: { 'acp-draft:t1': 'half a thought', 'acp-theme': 'dark' } });
  assert.equal(fs.existsSync(file), true, 'kept until the new page has taken it, so a start that fails can try again');
  finishRestore(file);
  assert.equal(fs.existsSync(file), false);
  writeRestore(file, { project: '/code/app', url: '/threads/t1', storage: {} }, now);
  assert.equal(readRestore(file, now + 11 * 60_000), null, 'an old file is not a restart');
  writeRestore(file, { project: '/code/app', url: '//evil.example/x', storage: { other: 'x' } }, now);
  assert.deepEqual(readRestore(file, now), { project: '/code/app', url: '/', storage: {} }, 'only a path on the app itself, and only acp’s own keys');
  writeRestore(file, { project: '/code/app', url: '/threads/t1', storage: { 'acp-draft:t1': 'x' } }, now);
  assert.deepEqual(readRestore(file, now + 1_000), readRestore(file, now + 2_000), 'a second read, before the page has taken it, brings back the same thing');
  assert.match(SNAPSHOT_SCRIPT, /localStorage/);
  const script = restoreScript({ 'acp-draft:t1': 'it\'s "quoted"\n</script>' }, '/threads/t1');
  // The script sets exactly the saved values, whatever they hold.
  const store = new Map<string, string>();
  const location = { replace: (to: string) => store.set('@at', to) };
  const later: (() => void)[] = [];
  // executeJavaScript answers with the script's last value, as eval does.
  const inPage = (code: string) => new Function('localStorage', 'location', 'setTimeout', `return eval(${JSON.stringify(code)})`);
  const accepted = inPage(script)({ setItem: (k: string, v: string) => store.set(k, v) }, location, (run: () => void) => later.push(run));
  assert.equal(accepted, true, 'the page says it took the values before it moves on');
  later.forEach(run => run());
  assert.equal(store.get('acp-draft:t1'), 'it\'s "quoted"\n</script>');
  assert.equal(store.get('@at'), '/threads/t1');
  // A full storage loses that value, not the page.
  const moved: string[] = [];
  const full = restoreScript({ 'acp-draft:a': 'x', 'acp-draft:b': 'y' }, '/threads/t2');
  inPage(full)({ setItem: () => { throw new Error('QuotaExceededError'); } }, { replace: (to: string) => moved.push(to) }, (run: () => void) => run());
  assert.deepEqual(moved, ['/threads/t2']);
});

test('an update is looked for in the latest release, and its installer fetched from that version’s own release', async () => {
  const { findUpdate } = await import('../desktop/src/core/update/updater.js');
  const key = testKey();
  const bytes = manifest();
  const asked: string[] = [];
  const fetchText = async (url: string) => { asked.push(url); return url.endsWith('.sig') ? Buffer.from(key.signed(bytes)) : bytes; };
  const base = { feed: 'https://example.test/releases', keys: { k1: key.raw }, platform: 'darwin' as const, arch: 'x64', kind: 'mac-app' as const, fetchBytes: fetchText };
  const found = await findUpdate({ ...base, current: '0.3.1' });
  assert.deepEqual(asked, ['https://example.test/releases/latest/download/acp-update.json', 'https://example.test/releases/latest/download/acp-update.json.sig']);
  assert.equal(found?.manifest.version, '0.3.2');
  assert.equal(found?.file.name, 'acp-mac-intel.zip');
  assert.equal(found?.url, 'https://example.test/releases/download/v0.3.2/acp-mac-intel.zip');
  assert.equal(await findUpdate({ ...base, current: '0.3.2' }), null, 'nothing newer is no update, not an error');
  // With no key built in nothing is fetched, even when the person asks: the list could not be trusted anyway.
  const before = asked.length;
  await assert.rejects(findUpdate({ ...base, current: '0.3.1', keys: {} }), NoUpdateKey);
  assert.equal(asked.length, before, 'nothing is fetched without a key');
  await assert.rejects(findUpdate({ ...base, current: '0.3.1', platform: 'linux', kind: 'deb' }), /no installer/i, 'the list must hold this install’s file');
  assert.equal(await findUpdate({ ...base, current: '0.3.1', keys: {}, quietWithoutKeys: true }), null, 'an app built with no key never updates, quietly');
});

test('the menu offers to check for updates, and names the version once one is found', async () => {
  const { menuTemplate } = await import('../desktop/src/core/menu.js');
  const labels = (items: Array<{ label?: string; action?: string; submenu?: unknown[] }>): Array<[string | undefined, string | undefined]> => items.flatMap(item => [[item.label, item.action] as [string | undefined, string | undefined], ...labels((item.submenu ?? []) as never)]);
  const mac = labels(menuTemplate('darwin', { appName: 'acp', dev: false }) as never);
  assert.deepEqual(mac.find(([, action]) => action === 'check-updates'), ['Check for Updates…', 'check-updates']);
  const found = labels(menuTemplate('win32', { appName: 'acp', dev: false, update: '0.3.2' }) as never);
  assert.deepEqual(found.find(([, action]) => action === 'check-updates'), ['Install Update 0.3.2…', 'check-updates']);
  const waiting = labels(menuTemplate('linux', { appName: 'acp', dev: false, update: '0.3.2', waiting: true }) as never);
  assert.deepEqual(waiting.find(([, action]) => action === 'check-updates'), ['Update 0.3.2 Installs When Your Agents Finish…', 'check-updates']);
});

test('the release job writes and signs the update list the app accepts, and never prints the key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const dir = scratch('release');
  fs.writeFileSync(path.join(dir, 'acp-mac-intel.zip'), 'zip bytes');
  fs.writeFileSync(path.join(dir, 'acp-windows-x64.exe'), 'exe bytes');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), 'not an installer');
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const script = path.join(process.cwd(), 'desktop', 'scripts', 'update-manifest.mjs');
  const out = execFileSync(process.execPath, [script, dir, '0.3.2', 'k1'], { env: { ...process.env, ACP_UPDATE_SIGNING_KEY: pem, ACP_UPDATE_NOTES: 'Faster starts' }, encoding: 'utf8' });
  assert.doesNotMatch(out, /PRIVATE KEY/);
  const bytes = fs.readFileSync(path.join(dir, 'acp-update.json'));
  const list = checkManifest(bytes, fs.readFileSync(path.join(dir, 'acp-update.json.sig'), 'utf8'), { k1: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') }, '0.3.1');
  assert.deepEqual(list.files.map(file => file.name), ['acp-mac-intel.zip', 'acp-windows-x64.exe'], 'installers only');
  assert.equal(list.files[0].sha256, createHash('sha256').update('zip bytes').digest('hex'));
  assert.equal(list.notes, 'Faster starts');
  const missing = spawnSync(process.execPath, [script, dir, '0.3.2', 'k1'], { env: { ...process.env, ACP_UPDATE_SIGNING_KEY: '' }, encoding: 'utf8' });
  assert.notEqual(missing.status, 0, 'no key, no list');
});

test('the key script writes the private key only to its file, readable by its owner, and prints the public key', { skip: process.platform === 'win32' }, () => {
  const dir = scratch('key');
  const file = path.join(dir, 'acp-update-key.pem');
  const script = path.join(process.cwd(), 'desktop', 'scripts', 'update-key.mjs');
  const out = execFileSync(process.execPath, [script, file], { encoding: 'utf8' });
  assert.doesNotMatch(out, /PRIVATE KEY/);
  // Not \b: a key can start with + or /, where no word boundary is.
  const printed = /(?:^|\s)([A-Za-z0-9+/]{43}=)/m.exec(out)?.[1];
  assert.ok(printed, out);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const bytes = manifest({ key: 'k1' });
  const signature = sign(null, bytes, fs.readFileSync(file, 'utf8')).toString('base64');
  assert.equal(checkManifest(bytes, signature, { k1: printed }, '0.3.1').version, '0.3.2', 'the printed key checks what the file signs');
  assert.notEqual(spawnSync(process.execPath, [script, file]).status, 0, 'never overwrites a key');
});

test('a connection that fails before anything arrives is tried again; a cut download is not', async () => {
  const dir = scratch('retry');
  const body = Buffer.from('installer bytes');
  const file = { name: 'acp-mac-intel.zip', size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
  let requests = 0;
  // The first connection is dropped at once, as a server closing an idle kept-alive one does.
  const server = http.createServer((request, response) => {
    requests++;
    if (requests === 1) return void request.socket.destroy();
    response.writeHead(200, { 'content-length': String(body.length) });
    response.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/f`;
  try {
    const saved = await download(url, dir, file, { allowHttp: true });
    assert.deepEqual(fs.readFileSync(saved), body);
    assert.equal(requests, 2);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('the update list is read only up to its limit, never in full first', async () => {
  // A server that never stops sending: reading it whole would never end.
  const server = http.createServer((_request, response) => {
    response.writeHead(200);
    const send = () => { if (response.write(Buffer.alloc(64 * 1024))) setImmediate(send); else response.once('drain', send); };
    response.on('error', () => undefined);
    send();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/acp-update.json`;
  try {
    const started = Date.now();
    await assert.rejects(fetchSmall(url, 1024), (error: Error) => error instanceof UpdateRefused && /too large/.test(error.message));
    assert.ok(Date.now() - started < 5_000, 'it stops as soon as there is too much');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('the installer or helper has started before the app quits, and a launch that fails is an error', { skip: process.platform === 'win32' }, async () => {
  await startDetached('/bin/sh', ['-c', 'exit 0']);
  await assert.rejects(startDetached(path.join(scratch('launch'), 'missing'), []));
});

test('an update is kept where only this user can change it', { skip: process.platform === 'win32' }, () => {
  const base = path.join(scratch('private'), 'updates');
  const one = privateDir(base);
  assert.equal(fs.statSync(base).mode & 0o777, 0o700);
  assert.equal(path.dirname(one), base);
  assert.notEqual(privateDir(base), one, 'each update gets a folder of its own');
  fs.chmodSync(base, 0o777);
  privateDir(base);
  assert.equal(fs.statSync(base).mode & 0o777, 0o700, 'a folder others could write in is closed again');
  const shared = scratch('shared');
  fs.chmodSync(shared, 0o775);
  assert.equal(othersCanWrite(shared), true);
  fs.chmodSync(shared, 0o755);
  assert.equal(othersCanWrite(shared), false);
});

test('an AppImage replaces itself only with the checked file, and a failure leaves the old one runnable', { skip: process.platform === 'win32' }, () => {
  const body = Buffer.from('#!/bin/sh\necho new\n');
  const sha = createHash('sha256').update(body).digest('hex');
  for (const copy of [false, true]) {
    const where = scratch('appimage');
    const target = path.join(where, 'acp-linux-x64.AppImage');
    fs.writeFileSync(target, 'old', { mode: 0o755 });
    const staged = path.join(privateDir(path.join(where, 'private')), 'acp-linux-x64.AppImage');
    fs.writeFileSync(staged, body, { mode: 0o600 });
    // A file that is not the checked one is refused; the old AppImage stays as it was.
    if (copy) {
      assert.throws(() => placeAppImage(staged, target, 'b'.repeat(64), { copy }), UpdateRefused);
      assert.equal(fs.readFileSync(target, 'utf8'), 'old');
      assert.equal(fs.statSync(target).mode & 0o777, 0o755);
    }
    placeAppImage(staged, target, sha, { copy });
    assert.deepEqual(fs.readFileSync(target), body);
    assert.equal(fs.statSync(target).mode & 0o777, 0o755);
    assert.deepEqual(fs.readdirSync(where).sort(), ['acp-linux-x64.AppImage', 'private'], 'nothing left beside it');
  }
});

test('the Mac update is unpacked and checked in a folder only this user can change', { skip: process.platform !== 'darwin' }, async () => {
  const dir = scratch('stage');
  const bundle = path.join(dir, 'src', 'acp.app');
  fs.mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
  const plist = (id: string, version: string) => fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
  const zip = path.join(dir, 'acp.zip');
  plist('org.runacp.desktop', '0.3.2');
  execFileSync('ditto', ['-c', '-k', '--keepParent', bundle, zip]);
  const into = privateDir(path.join(dir, 'updates'));
  const staged = await stageMacUpdate(zip, '/Applications/acp.app', '0.3.2', into);
  assert.equal(staged, path.join(into, 'acp.app'));
  assert.equal(fs.statSync(path.dirname(into)).mode & 0o777, 0o700);
  plist('org.example.other', '0.3.2');
  fs.rmSync(zip);
  execFileSync('ditto', ['-c', '-k', '--keepParent', bundle, zip]);
  const again = privateDir(path.join(dir, 'updates'));
  // The release's zip holds acp.app whatever the installed copy is called.
  plist('org.runacp.desktop', '0.3.2');
  fs.rmSync(zip);
  execFileSync('ditto', ['-c', '-k', '--keepParent', bundle, zip]);
  const renamed = privateDir(path.join(dir, 'updates'));
  assert.equal(await stageMacUpdate(zip, '/Applications/acp (1).app', '0.3.2', renamed), path.join(renamed, 'acp.app'));
  plist('org.example.other', '0.3.2');
  fs.rmSync(zip);
  execFileSync('ditto', ['-c', '-k', '--keepParent', bundle, zip]);
  await assert.rejects(stageMacUpdate(zip, '/Applications/acp.app', '0.3.2', again), /not acp/);
  assert.equal(fs.existsSync(again), false, 'a refused update leaves nothing behind');
});

test('the file that is installed is checked again against the signed list just before it is installed', async () => {
  const dir = scratch('verify');
  const key = testKey();
  const body = Buffer.from('the installer');
  const entry = { name: 'acp-windows-x64.exe', size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
  const bytes = manifest({ files: [entry] });
  const found = { manifest: checkManifest(bytes, key.signed(bytes), { k1: key.raw }, '0.3.1'), file: entry, url: 'https://x.test/acp-windows-x64.exe', signed: { bytes, signature: key.signed(bytes) } };
  const file = path.join(dir, entry.name);
  fs.writeFileSync(file, body);
  await verifyInstaller(file, found, { k1: key.raw }, '0.3.1');
  // Changed after the download was checked: refused.
  fs.writeFileSync(file, 'the installer, changed');
  await assert.rejects(verifyInstaller(file, found, { k1: key.raw }, '0.3.1'), UpdateRefused);
  fs.writeFileSync(file, body);
  // A list whose signature no longer checks (a key taken out, the bytes changed) is refused too.
  await assert.rejects(verifyInstaller(file, found, {}, '0.3.1'), UpdateRefused);
  await assert.rejects(verifyInstaller(file, { ...found, signed: { bytes: Buffer.concat([bytes, Buffer.from(' ')]), signature: found.signed.signature } }, { k1: key.raw }, '0.3.1'), UpdateRefused);
});

test('an unpacked Mac app has one digest for its whole contents, so a change after the check shows', { skip: process.platform === 'win32' }, async () => {
  const dir = scratch('digest');
  const app = path.join(dir, 'acp.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'acp'), 'binary', { mode: 0o755 });
  fs.symlinkSync('MacOS/acp', path.join(app, 'Contents', 'link'));
  const first = await bundleDigest(app);
  assert.equal(await bundleDigest(app), first);
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'acp'), 'binary!', { mode: 0o755 });
  assert.notEqual(await bundleDigest(app), first, 'a changed file');
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'acp'), 'binary', { mode: 0o755 });
  fs.chmodSync(path.join(app, 'Contents', 'MacOS', 'acp'), 0o777);
  assert.notEqual(await bundleDigest(app), first, 'a changed mode');
  fs.chmodSync(path.join(app, 'Contents', 'MacOS', 'acp'), 0o755);
  fs.writeFileSync(path.join(app, 'Contents', 'extra'), '');
  assert.notEqual(await bundleDigest(app), first, 'an added file');
  fs.rmSync(path.join(app, 'Contents', 'extra'));
  fs.rmSync(path.join(app, 'Contents', 'link'));
  fs.symlinkSync('MacOS', path.join(app, 'Contents', 'link'));
  assert.notEqual(await bundleDigest(app), first, 'a link pointed elsewhere');
});

test('a .deb is copied where only root can write, checked there, and that copy is installed', { skip: process.platform === 'win32' || spawnSync('sha256sum', ['--version']).status !== 0 }, () => {
  const dir = scratch('deb');
  const deb = path.join(dir, 'acp-linux-x64.deb');
  fs.writeFileSync(deb, 'the package');
  const hash = createHash('sha256').update('the package').digest('hex');
  // A stand-in dpkg notes the file it was given and what it held.
  const bin = scratch('deb-bin');
  const noted = path.join(dir, 'noted');
  fs.writeFileSync(path.join(bin, 'dpkg'), `#!/bin/sh\nprintf '%s %s' "$2" "$(cat "$2")" > ${JSON.stringify(noted)}\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: scratch('deb-tmp') };
  const run = (sha: string) => spawnSync('/bin/sh', ['-c', debInstallScript(), 'acp-install', deb, sha], { env });
  assert.equal(run(hash).status, 0);
  const [file, held] = fs.readFileSync(noted, 'utf8').split(' ');
  assert.notEqual(file, deb, 'the copy is installed, not the file the user could change');
  assert.equal(held, 'the');
  assert.equal(fs.existsSync(file), false, 'the copy is removed');
  fs.rmSync(noted);
  assert.notEqual(run('0'.repeat(64)).status, 0, 'a file that does not match is not installed');
  assert.equal(fs.existsSync(noted), false);
});

test('the restart record keeps the page on the app, however its path is written', () => {
  const dir = scratch('restore-url');
  const file = path.join(dir, 'restore.json');
  for (const url of ['/\t/evil.example', '/\n/evil.example', '/\\evil.example', '//evil.example', 'https://evil.example/', '/%2F/evil.example']) {
    writeRestore(file, { project: '/code/app', url, storage: {} }, 1);
    const back = readRestore(file, 2)!.url;
    assert.equal(new URL(back, 'http://127.0.0.1:4100/').origin, 'http://127.0.0.1:4100', JSON.stringify(url));
  }
  writeRestore(file, { project: '/code/app', url: '/threads/t1?x=1#y', storage: {} }, 1);
  assert.equal(readRestore(file, 2)!.url, '/threads/t1?x=1#y');
});

test('a list this app cannot trust is told to the person even when nobody asked; a server or network failure is not', async () => {
  const key = testKey();
  const bytes = manifest({ key: 'k-new' });
  const unknown = (() => { try { checkManifest(bytes, key.signed(bytes), { k1: key.raw }, '0.3.1'); } catch (error) { return error; } })();
  assert.ok(unknown instanceof UntrustedList);
  assert.equal(tellPerson(unknown, false), true);
  const badSig = (() => { try { checkManifest(manifest(), key.signed(Buffer.from('other')), { k1: key.raw }, '0.3.1'); } catch (error) { return error; } })();
  assert.equal(tellPerson(badSig, false), true);
  assert.equal(tellPerson(new UpdateRefused('0.3.2 has no installer for this computer'), false), false);
  assert.equal(tellPerson(new Error('fetch failed'), false), false);
  assert.equal(tellPerson(new Error('fetch failed'), true), true);
  // A server error, or a release without the list, is not a refused list.
  for (const status of [404, 503]) {
    const server = http.createServer((_request, response) => { response.writeHead(status); response.end(); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const error = await fetchSmall(`http://127.0.0.1:${(server.address() as { port: number }).port}/acp-update.json`).catch((caught: unknown) => caught);
      assert.ok(error instanceof Error && !(error instanceof UpdateRefused), String(status));
      assert.equal(tellPerson(error, false), false);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }
});

test('an unpacked Mac app may not hold a link that leaves it', { skip: process.platform === 'win32' }, async () => {
  const app = path.join(scratch('outward'), 'acp.app');
  fs.mkdirSync(path.join(app, 'Contents', 'Frameworks'), { recursive: true });
  fs.symlinkSync('../Frameworks', path.join(app, 'Contents', 'inside'));
  await bundleDigest(app);
  fs.symlinkSync('/etc', path.join(app, 'Contents', 'outside'));
  await assert.rejects(bundleDigest(app), UpdateRefused);
  fs.rmSync(path.join(app, 'Contents', 'outside'));
  fs.symlinkSync('../../..', path.join(app, 'Contents', 'up'));
  await assert.rejects(bundleDigest(app), UpdateRefused);
});

test('agent workers are read from the process list, in every project, by the app’s own binary and flag', () => {
  const exe = '/Applications/acp.app/Contents/MacOS/acp';
  const listing = [
    `  101 ${exe}`,
    `  102 ${exe} --acp-session-worker s-abc1`,
    `  103 /Applications/acp.app/Contents/Frameworks/acp Helper.app/Contents/MacOS/acp Helper --type=renderer`,
    `  104 /usr/local/bin/node /x/acp --acp-session-worker s-other`,
    `  105 ${exe} /opt/app --acp-session-worker s-def2 3 0123456789abcdef`,
    'garbage line',
  ].join('\n');
  assert.deepEqual(parseWorkers(listing, exe), [{ pid: 102, sessionId: 's-abc1' }, { pid: 105, sessionId: 's-def2', turn: 3 }], 'the turn, when the command line carries it');
  // Windows: the CIM listing gives the command line as the process was started.
  const win = 'C:\\Users\\a\\AppData\\Local\\Programs\\acp\\acp.exe';
  assert.deepEqual(parseWorkers(`7 "${win}" --acp-session-worker s-w1\r\n8 "${win}" --type=gpu-process\r\n`, win), [{ pid: 7, sessionId: 's-w1' }]);
  // An AppImage mounts afresh at each start: workers of an earlier start run from another mount.
  const mounted = '/tmp/.mount_acpNew123/acp';
  const appImage = parseWorkers([
    `5 /tmp/.mount_acpOld456/acp --acp-session-worker s-old`,
    `6 ${mounted} --acp-session-worker s-new`,
    `7 /tmp/.mount_Editor9/acp --acp-session-worker s-x`,
    `8 /tmp/.mount_acpOld456/other --acp-session-worker s-y`,
  ].join('\n'), mounted, { appImageMounts: '/tmp' });
  assert.deepEqual(appImage.map(worker => worker.sessionId), ['s-old', 's-new', 's-x'], 'any acp mount: an Editor AppImage holds no acp binary at its top');
});

test('when the process list cannot be read, nothing is assumed to be running', async () => {
  assert.equal(await listWorkers('darwin', '/a/acp', async () => { throw new Error('ps failed'); }), null);
  assert.deepEqual(await listWorkers('linux', '/opt/acp/acp', async () => '1 /opt/acp/acp --acp-session-worker s-x\n'), [{ pid: 1, sessionId: 's-x' }]);
  const asked: string[][] = [];
  await listWorkers('win32', 'C:\\acp\\acp.exe', async (file, args) => { asked.push([file, ...args]); return ''; });
  assert.equal(asked[0][0], 'powershell.exe');
  assert.match(asked[0].join(' '), /Win32_Process/);
});

test('an update installs only once the server is held and no agent works; otherwise it waits and lets go', async () => {
  const calls: string[] = [];
  const gate = (workers: Array<{ pid: number; sessionId: string }> | null) => installGate({
    hold: async on => { calls.push(on ? 'hold' : 'release'); },
    list: async () => { calls.push('list'); return workers; },
  });
  assert.deepEqual(await gate([]), { state: 'go' });
  assert.deepEqual(calls, ['hold', 'list'], 'held first, so no turn starts after the check; still held for the restart');
  calls.length = 0;
  assert.deepEqual(await gate([{ pid: 1, sessionId: 's-a' }]), { state: 'busy', workers: [{ pid: 1, sessionId: 's-a' }] });
  assert.deepEqual(calls, ['hold', 'list', 'release']);
  calls.length = 0;
  assert.deepEqual(await gate(null), { state: 'unknown' }, 'unreadable is not idle');
  assert.deepEqual(calls, ['hold', 'list', 'release']);
  // A hold that fails is not a hold: wait, and let go in case it reached the server.
  calls.length = 0;
  assert.deepEqual(await installGate({ hold: async on => { calls.push(on ? 'hold' : 'release'); if (on) throw new Error('answer lost'); }, list: async () => [] }), { state: 'unknown' });
  assert.deepEqual(calls, ['hold', 'release']);
});

test('what will stop is named, with agents of other projects counted', () => {
  const names = new Map([['s-a', 'fix-login'], ['s-b', 'add-tests']]);
  assert.equal(busyWords([{ pid: 1, sessionId: 's-a' }], names), 'fix-login');
  assert.equal(busyWords([{ pid: 1, sessionId: 's-a' }, { pid: 2, sessionId: 's-b' }, { pid: 3, sessionId: 's-z' }], names), 'fix-login, add-tests and 1 agent in another project');
  assert.equal(busyWords([{ pid: 3, sessionId: 's-z' }, { pid: 4, sessionId: 's-y' }], names), '2 agents in other projects');
});

test('stopping an agent ends its worker’s whole process group, and waits until it has gone', { skip: process.platform === 'win32' }, async () => {
  // A stand-in worker that leads its own group and has started an agent of its own.
  const start = () => { const child = spawn('/bin/sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' }); child.unref(); return child.pid!; };
  const single = start();
  await new Promise(resolve => setTimeout(resolve, 200));
  process.kill(single);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(groupAlive(single), true, 'a signal to the worker alone leaves its agent running');
  process.kill(-single, 'SIGKILL');
  const pid = start();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await stopWorkerGroup(pid, { graceMs: 3_000 }), true);
  assert.equal(groupAlive(pid), false, 'nothing of the group is left');
});

test('this project’s threads that acp counts as working count too, even with no worker left; unreadable threads are not idle', () => {
  const workers = [{ pid: 9, sessionId: 's-a', turn: 2 }];
  assert.deepEqual(withWorkingThreads(workers, [{ id: 's-a', status: 'working', turns: 2 }, { id: 's-b', status: 'working', turns: 4 }, { id: 's-c', status: 'done', turns: 1 }]),
    [{ pid: 9, sessionId: 's-a', turn: 2 }, { pid: 0, sessionId: 's-b', turn: 4 }]);
  assert.equal(withWorkingThreads(workers, null), null);
  assert.equal(withWorkingThreads(null, []), null);
  assert.deepEqual(withWorkingThreads(workers, undefined), workers, 'no server: workers alone');
});

test('stopping for an update holds first, looks again, stops only what was shown, as acp’s own stop with its turn', async () => {
  const calls: string[] = [];
  const shown = [{ pid: 11, sessionId: 's-a', turn: 2 }, { pid: 12, sessionId: 's-b', turn: 1 }, { pid: 13, sessionId: 's-gone', turn: 1 }, { pid: 0, sessionId: 's-orphan', turn: 5 }];
  const stopped = await stopForUpdate(shown, new Set(['s-a', 's-orphan']), {
    hold: async on => { calls.push(on ? 'hold' : 'release'); },
    // s-b's pid now belongs to another worker; s-gone has ended.
    list: async () => { calls.push('list'); return [{ pid: 11, sessionId: 's-a', turn: 2 }, { pid: 12, sessionId: 's-other', turn: 1 }, { pid: 0, sessionId: 's-orphan', turn: 5 }]; },
    stopThread: async (id, turn) => { calls.push(`stop ${id} ${turn}`); if (id === 's-orphan') throw new Error('409'); },
    stopGroup: async pid => { calls.push(`group ${pid}`); return true; },
    groupAlive: () => false,
    log: line => calls.push(`log ${line}`),
  });
  assert.deepEqual(calls, ['hold', 'list', 'stop s-a 2', 'group 11', 'stop s-orphan 5', 'log acp refused to stop s-orphan: 409']);
  assert.equal(stopped, 1);
  // If the second look fails, nothing is stopped.
  const none = await stopForUpdate(shown, new Set(), { hold: async () => {}, list: async () => null, stopThread: async () => {}, stopGroup: async () => { throw new Error('must not'); }, groupAlive: () => false, log: () => {} });
  assert.equal(none, 0);
});
