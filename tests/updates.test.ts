// In-app updates: the app checks a signed list of the release's files,
// downloads its own installer, and swaps itself only when every check passes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { checkManifest, installerFor, newer, UpdateRefused } from '../desktop/src/core/update/manifest.js';
import { download } from '../desktop/src/core/update/download.js';
import { bundleDigest, macSwapScript, macRefusal, stageMacUpdate } from '../desktop/src/core/update/mac.js';
import { installKind, installPlan, othersCanWrite, placeAppImage, privateDir, startDetached } from '../desktop/src/core/update/install.js';
import { fetchSmall, verifyInstaller } from '../desktop/src/core/update/updater.js';
import { finishRestore, readRestore, restoreScript, SNAPSHOT_SCRIPT, writeRestore } from '../desktop/src/core/update/restore.js';
import { UPDATE_KEYS } from '../desktop/src/core/update/keys.js';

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
  assert.equal(installKind('linux', '/home/a/acp.AppImage', { APPIMAGE: '/home/a/acp.AppImage' }), 'appimage');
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

test('the Mac swap replaces the app after it quits, and keeps the old one if the swap fails', { skip: process.platform === 'win32' }, () => {
  const dir = scratch('swap');
  const app = path.join(dir, 'acp.app');
  const staged = path.join(dir, '.acp-update', 'acp.app');
  const make = (where: string, version: string) => { fs.mkdirSync(path.join(where, 'Contents'), { recursive: true }); fs.writeFileSync(path.join(where, 'Contents', 'version'), version); };
  const script = path.join(dir, 'swap.sh');
  fs.writeFileSync(script, macSwapScript());
  const opened = path.join(dir, 'opened');
  // A process id that has already ended stands in for the quitting app; a stand-in for `open` so nothing really opens.
  const ended = spawnSync('true').pid ?? 999999;
  const opener = path.join(dir, 'open.sh');
  fs.writeFileSync(opener, `#!/bin/sh\ntouch ${JSON.stringify(opened)}\n`, { mode: 0o755 });
  // A stand-in for the check that the new app is running.
  const started = path.join(dir, 'started.sh');
  fs.writeFileSync(started, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const run = (check = started) => execFileSync('/bin/sh', [script, String(ended), app, staged, path.join(dir, 'swap.log'), opener, check]);

  make(app, 'old'); make(staged, 'new');
  run();
  assert.equal(fs.readFileSync(path.join(app, 'Contents', 'version'), 'utf8'), 'new');
  assert.ok(fs.existsSync(opened), 'the new app is opened');
  assert.equal(fs.existsSync(path.join(dir, 'acp.app.acp-old')), false, 'the old copy is removed once the new one is in place');
  assert.equal(fs.existsSync(path.join(dir, '.acp-update')), false);

  fs.rmSync(opened);
  fs.writeFileSync(script, macSwapScript());
  // The staged app has gone: the swap fails, and the old app stays and still opens.
  run();
  assert.equal(fs.readFileSync(path.join(app, 'Contents', 'version'), 'utf8'), 'new');
  assert.ok(fs.existsSync(opened), 'the app that is there opens again');
  assert.match(fs.readFileSync(path.join(dir, 'swap.log'), 'utf8'), /kept/);
  assert.equal(fs.existsSync(script), false, 'the script removes itself');

  // The new app is in place but does not start: the old one is put back and opened.
  fs.rmSync(opened);
  make(staged, 'newer');
  const neverStarts = path.join(dir, 'never.sh');
  fs.writeFileSync(neverStarts, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(script, macSwapScript());
  run(neverStarts);
  assert.equal(fs.readFileSync(path.join(app, 'Contents', 'version'), 'utf8'), 'new', 'the app that worked is back');
  assert.ok(fs.existsSync(opened), 'and it is opened');
  assert.equal(fs.existsSync(path.join(dir, 'acp.app.acp-old')), false);
  assert.match(fs.readFileSync(path.join(dir, 'swap.log'), 'utf8'), /did not start/);
});

test('the Mac app refuses to update from a place it cannot replace itself in', () => {
  assert.match(macRefusal('/private/var/folders/x/T/AppTranslocation/ABC/d/acp.app', () => true) ?? '', /Applications/);
  assert.match(macRefusal('/Applications/acp.app', () => false) ?? '', /cannot replace/);
  assert.equal(macRefusal('/Applications/acp.app', () => true), null);
});

test('Windows runs its installer silently and starts again; an AppImage replaces itself; a .deb asks for the system password', () => {
  assert.deepEqual(installPlan('nsis', 'C:\\t\\acp-windows-x64.exe', { exe: 'C:\\acp\\acp.exe' }), { file: 'C:\\t\\acp-windows-x64.exe', args: ['/S', '--force-run'], replace: null, relaunch: null });
  assert.deepEqual(installPlan('appimage', '/home/a/.acp-0.3.2.AppImage', { exe: '/tmp/.mount/acp', appImage: '/home/a/acp.AppImage' }), { file: null, args: [], replace: { from: '/home/a/.acp-0.3.2.AppImage', to: '/home/a/acp.AppImage' }, relaunch: '/home/a/acp.AppImage' });
  assert.deepEqual(installPlan('deb', '/tmp/acp-linux-x64.deb', { exe: '/opt/acp/acp' }), { file: 'pkexec', args: ['dpkg', '-i', '/tmp/acp-linux-x64.deb'], replace: null, relaunch: '/opt/acp/acp' });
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
  await assert.rejects(findUpdate({ ...base, current: '0.3.1', keys: {} }), /key/);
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
  fs.symlinkSync('/bin/sh', path.join(app, 'Contents', 'link'));
  assert.notEqual(await bundleDigest(app), first, 'a link pointed elsewhere');
});
