// Key sets, locks, model lists and endpoints under the conditions a second
// review raised: a stale lock two processes find at once, a save that stops
// part way, two projects sharing one state folder, a keychain that cannot be
// read, a model list kept for a key that changed, and an address set by a
// project rather than by the person.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apiProviderById } from '../src/keys/providers.js';
import { chat, listModels, type FetchLike } from '../src/keys/client.js';
import { cachedModels, forgetModels, saveModels } from '../src/keys/cache.js';
import { spawn } from 'node:child_process';
import { providerModels } from '../src/keys/models.js';
import { credentialTag, defaultKeyStore, envFileBackend, fileMarks, KeyStore, markId, withFileLockAsync, type SecretBackend } from '../src/keys/store.js';
import { answerQuestion } from '../src/keys/run.js';
import { runAgentsCommand } from '../src/providers/cli.js';
import { copiedFromDotEnv } from '../src/process/dotenv.js';

const KEY = 'sk-test-0123456789abcdefTESTKEY';
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-keys-locks-'));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const unix = process.platform !== 'win32';
const cloudflare = apiProviderById('cloudflare')!;

function memoryBackend(name: SecretBackend['name'], values: Record<string, string> = {}) {
  const saved = new Map(Object.entries(values));
  const backend: SecretBackend = {
    name,
    async get(key) { return saved.get(key); },
    async set(key, value) { saved.set(key, value); },
    async remove(key) { return saved.delete(key); },
  };
  return { backend, saved };
}

// ---- Locks ----

test('a dead lock taken over by another acp in the meantime is waited for, not removed', async () => {
  const file = path.join(temp(), 'keys');
  fs.writeFileSync(`${file}.lock`, '999999999-dead');
  let entered = false;
  let once = false;
  // After winning the right to remove the dead lock, it finds another acp has replaced it.
  const held = withFileLockAsync(file, async () => { entered = true; }, { beforeTakeover: () => { if (!once) { once = true; fs.writeFileSync(`${file}.lock`, `${process.pid}-other`); } } });
  await sleep(150);
  assert.equal(entered, false, 'the live lock of the other acp is waited for');
  assert.equal(fs.readFileSync(`${file}.lock`, 'utf8'), `${process.pid}-other`);
  fs.rmSync(`${file}.lock`);
  await held;
  assert.equal(entered, true);
});

test('an acp that saw a dead lock long ago does not get in once another holds a new lock', async () => {
  const file = path.join(temp(), 'keys');
  fs.writeFileSync(`${file}.lock`, '999999999-dead');
  let entered = false;
  let once = false;
  // A sees the dead lock and pauses. Meanwhile B takes it over and finishes, and C takes the lock.
  const held = withFileLockAsync(file, async () => { entered = true; }, { beforeClaim: () => { if (!once) { once = true; fs.rmSync(`${file}.lock`); fs.writeFileSync(`${file}.lock`, `${process.pid}-C`); } } });
  await sleep(150);
  assert.equal(entered, false, 'A waits for C');
  assert.equal(fs.readFileSync(`${file}.lock`, 'utf8'), `${process.pid}-C`, 'C\'s lock is not removed');
  fs.rmSync(`${file}.lock`);
  await held;
  assert.equal(entered, true);
});

test('a takeover left unfinished by an acp that died is finished by the next one', async () => {
  const dir = temp();
  const file = path.join(dir, 'keys');
  fs.writeFileSync(`${file}.lock`, '999999999-dead');
  const { createHash } = await import('node:crypto');
  const claim = `${file}.lock.claim.${createHash('sha256').update('999999999-dead').digest('hex').slice(0, 16)}`;
  fs.writeFileSync(claim, '999999998-died-while-taking-over');
  const started = Date.now();
  await withFileLockAsync(file, async () => {});
  assert.ok(Date.now() - started < 1000);
  assert.equal(fs.existsSync(`${file}.lock`), false, 'released');
});

test('a key is not saved or removed without the lock, though it can be read', { skip: !unix || process.getuid?.() === 0 }, async () => {
  const locked = temp();
  fs.chmodSync(locked, 0o500);
  try {
    const root = temp();
    const store = defaultKeyStore(root, { NVIDIA_API_KEY: KEY }, { keychain: null, stateDir: path.join(locked, 'state') });
    await assert.rejects(store.save(apiProviderById('xai')!, KEY), /lock/i);
    assert.equal(fs.existsSync(path.join(root, '.env')), false);
    await assert.rejects(store.remove(apiProviderById('nvidia')!), /lock/i);
    assert.equal((await store.credentials(apiProviderById('nvidia')!)).key, KEY);
  } finally { fs.chmodSync(locked, 0o700); }
});

// ---- Half-saved sets ----

test('a save is marked as partial before its first write, and the mark goes once it is whole', async () => {
  const stateDir = temp();
  const marks = fileMarks(stateDir);
  const { backend } = memoryBackend('keychain', { CLOUDFLARE_API_TOKEN: 'old-token-123', CLOUDFLARE_ACCOUNT_ID: 'old-account' });
  const seen: boolean[] = [];
  const watched: SecretBackend = { ...backend, async set(name, value) { seen.push(marks.has(markId(backend, cloudflare))); return backend.set(name, value); } };
  const store = new KeyStore({ backends: [watched], marks });
  await store.save(cloudflare, 'new-token-456', { CLOUDFLARE_ACCOUNT_ID: 'new-account' });
  assert.deepEqual(seen, [true, true], 'a process that died during either write leaves the mark');
  assert.equal(marks.has(markId(backend, cloudflare)), false);
  assert.equal((await store.credentials(cloudflare)).key, 'new-token-456');
});

test('a partial save in one project\'s .env does not block another project\'s', async () => {
  const stateDir = temp();
  const write = (root: string) => { fs.writeFileSync(path.join(root, '.env'), `CLOUDFLARE_API_TOKEN=${KEY}\nCLOUDFLARE_ACCOUNT_ID=account-123\n`); return envFileBackend(path.join(root, '.env'), async () => true); };
  const a = write(temp());
  const b = write(temp());
  fileMarks(stateDir).add(markId(a, cloudflare));
  await assert.rejects(new KeyStore({ backends: [a], marks: fileMarks(stateDir) }).credentials(cloudflare), /partly saved/);
  assert.equal((await new KeyStore({ backends: [b], marks: fileMarks(stateDir) }).credentials(cloudflare)).key, KEY);
  // The keychain is one for every project, so its marks are shared.
  assert.equal(markId(memoryBackend('keychain').backend, cloudflare), markId(memoryBackend('keychain').backend, cloudflare));
});

test('a keychain that cannot be read is not passed over for .env on a save', async () => {
  const root = temp();
  const keychain: SecretBackend = {
    name: 'keychain',
    async get() { return undefined; },
    async lookup() { throw new Error('The keyring could not read it: no D-Bus'); },
    async set() { throw new Error('The keyring did not save the key.'); },
    async remove() { throw new Error('no D-Bus'); },
  };
  const store = new KeyStore({ backends: [keychain, envFileBackend(path.join(root, '.env'), async () => true)] });
  await assert.rejects(store.save(apiProviderById('xai')!, KEY), /could not read/);
  assert.equal(fs.existsSync(path.join(root, '.env')), false, 'requests would stop at the keychain and never read it');
});

test('a .env change is refused, and the file left whole, when Git would see the copy', async () => {
  const root = temp();
  const file = path.join(root, '.env');
  fs.writeFileSync(file, 'OTHER_SETTING=keep-me\n');
  // Only .env itself is ignored, as with a `/.env` line.
  const backend = envFileBackend(file, async target => target === file);
  await assert.rejects(backend.set('XAI_API_KEY', KEY), /\.env\.acp-tmp/);
  await assert.rejects(backend.remove('OTHER_SETTING'), /\.env\.acp-tmp/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'OTHER_SETTING=keep-me\n');
  assert.deepEqual(fs.readdirSync(root), ['.env']);
});

test('a .env that is a link is not written through', { skip: !unix }, async () => {
  const root = temp();
  const target = path.join(temp(), 'elsewhere.txt');
  fs.writeFileSync(target, 'NOT_ACPS=1\n');
  fs.symlinkSync(target, path.join(root, '.env'));
  const backend = envFileBackend(path.join(root, '.env'), async () => true);
  await assert.rejects(backend.set('XAI_API_KEY', KEY), /link/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'NOT_ACPS=1\n');
});

// ---- Model lists ----

test('a model list is kept only for the credentials that fetched it', async () => {
  const dataDir = temp();
  const { backend, saved } = memoryBackend('keychain', { CLOUDFLARE_API_TOKEN: KEY, CLOUDFLARE_ACCOUNT_ID: 'account-a' });
  const store = new KeyStore({ backends: [backend] });
  let answer: () => Response = () => new Response(JSON.stringify({ result: [{ name: '@cf/a' }] }));
  const fetch: FetchLike = async () => answer();
  assert.deepEqual((await providerModels({ dataDir, store, fetch, only: ['cloudflare'] }))[0].models, ['@cf/a']);
  saved.set('CLOUDFLARE_ACCOUNT_ID', 'account-b');
  answer = () => new Response('no', { status: 403 });
  const after = (await providerModels({ dataDir, store, fetch, only: ['cloudflare'] }))[0];
  assert.deepEqual(after.models, [], 'account A\'s list is not shown for account B');
  assert.ok(after.error);
  assert.equal(cachedModels(dataDir, 'cloudflare', new Date(), Infinity, credentialTag({ key: KEY, extra: { CLOUDFLARE_ACCOUNT_ID: 'account-b' } })), undefined);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'api-models.json'), 'utf8').includes(KEY), 'the tag is not the key');
});

test('a cached list is matched to its credentials', () => {
  const dataDir = temp();
  saveModels(dataDir, 'xai', ['grok'], new Date(), credentialTag({ key: KEY }));
  assert.deepEqual(cachedModels(dataDir, 'xai', new Date(), Infinity, credentialTag({ key: KEY }))?.models, ['grok']);
  assert.equal(cachedModels(dataDir, 'xai', new Date(), Infinity, credentialTag({ key: `${KEY}2` })), undefined);
});

test('one service whose store cannot be read does not stop the others being listed', async () => {
  const dataDir = temp();
  const backend: SecretBackend = {
    name: 'keychain',
    async get(name) { if (name === 'XAI_API_KEY') throw new Error('locked'); return name === 'MOONSHOT_API_KEY' ? KEY : undefined; },
    async set() {},
    async remove() { return false; },
  };
  const fetch: FetchLike = async () => new Response(JSON.stringify({ data: [{ id: 'kimi' }] }));
  const found = await providerModels({ dataDir, store: new KeyStore({ backends: [backend] }), fetch });
  assert.deepEqual(found.find(entry => entry.provider.id === 'moonshot')?.models, ['kimi']);
  assert.ok(found.find(entry => entry.provider.id === 'xai')?.error);
});

test('a list is kept only inside the key lock, while the key is still the saved one', async () => {
  let held = 0;
  const { backend, saved } = memoryBackend('keychain', { XAI_API_KEY: KEY });
  const store = new KeyStore({ backends: [backend], lock: async work => { held++; try { return await work(); } finally { held--; } } });
  const xai = apiProviderById('xai')!;
  let inside = -1;
  assert.equal(await store.whileSaved(xai, { key: KEY, extra: {} }, () => { inside = held; }), true);
  assert.equal(inside, 1);
  saved.set('XAI_API_KEY', `${KEY}2`);
  assert.equal(await store.whileSaved(xai, { key: KEY, extra: {} }, () => assert.fail('not for a changed key')), false);
});

test('a service that answers without a model list is not counted as working', async () => {
  const xai = apiProviderById('xai')!;
  await assert.rejects(listModels(xai, { key: KEY }, async () => new Response('{}')), /no model list/);
  assert.deepEqual(await listModels(xai, { key: KEY }, async () => new Response('{"data":[]}')), []);
  await assert.rejects(listModels(cloudflare, { key: KEY, extra: { CLOUDFLARE_ACCOUNT_ID: 'account-1' } }, async () => new Response('{"success":true}')), /no model list/);
  await assert.rejects(listModels(apiProviderById('gemini')!, { key: KEY }, async () => new Response('{}')), /no model list/);
});

// ---- Addresses and limits ----

test('a saved key goes to an address from a project .env only when it is this computer', async () => {
  const lmstudio = apiProviderById('lmstudio')!;
  const calls: string[] = [];
  const fetch: FetchLike = async url => { calls.push(String(url)); return new Response('{"data":[]}'); };
  copiedFromDotEnv.add('ACP_LMSTUDIO_URL');
  try {
    await assert.rejects(listModels(lmstudio, { key: KEY }, fetch, { ACP_LMSTUDIO_URL: 'https://models.example.com/v1' }), /ACP_LMSTUDIO_URL/);
    assert.deepEqual(calls, [], 'nothing sent to the project\'s address');
    await listModels(lmstudio, {}, fetch, { ACP_LMSTUDIO_URL: 'https://models.example.com/v1' });
    await listModels(lmstudio, { key: KEY }, fetch, { ACP_LMSTUDIO_URL: 'http://127.0.0.1:4321/v1' });
  } finally { copiedFromDotEnv.delete('ACP_LMSTUDIO_URL'); }
  // Set in the person's own shell, it is their choice.
  await listModels(lmstudio, { key: KEY }, fetch, { ACP_LMSTUDIO_URL: 'https://models.example.com/v1' });
  assert.equal(calls.length, 3);
});

test('a time limit with a fraction of a millisecond still works', async () => {
  const answer = await chat(apiProviderById('xai')!, { key: KEY }, 'grok', [{ role: 'user', content: 'hi' }], { timeoutMs: 60.6, fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })) });
  assert.equal(answer.text, 'ok');
});

test('--timeout refuses a number of minutes that is not finite or too large', async () => {
  const root = temp();
  for (const given of ['Infinity', '1e9']) {
    const result = await runAgentsCommand('agents:run', ['api', '--model', 'xai/grok', '--timeout', given, 'hi'], { root, worktreeDir: path.join(root, 'w'), dataDir: path.join(root, 'd') }, { run: async () => ({ code: 0, stdout: '', stderr: '', missing: false }), keys: new KeyStore({ backends: [] }) });
    assert.equal(result.exitCode, 1, given);
    assert.match(result.output, /--timeout/);
  }
});

// ---- Memory ----

test('a user memory file that is a link is not sent to a model', { skip: !unix }, async () => {
  const root = temp();
  const dataDir = path.join(root, '.data');
  fs.mkdirSync(path.join(dataDir, 'memory'), { recursive: true });
  const secret = path.join(temp(), 'secret.txt');
  fs.writeFileSync(secret, 'SENTINEL-not-for-models');
  fs.symlinkSync(secret, path.join(dataDir, 'memory', 'user.md'));
  const sent: string[] = [];
  const fetch: FetchLike = async (_url, init) => { sent.push(String(init?.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); };
  const store = new KeyStore({ backends: [memoryBackend('keychain', { MOONSHOT_API_KEY: KEY }).backend] });
  await assert.rejects(answerQuestion({ root, dataDir, model: 'moonshot/kimi-k3', request: 'q', files: [] }, { store, fetch }), /link/);
  assert.ok(!sent.some(body => body.includes('SENTINEL')));
  // A real file is read as before.
  fs.rmSync(path.join(dataDir, 'memory', 'user.md'));
  fs.writeFileSync(path.join(dataDir, 'memory', 'user.md'), 'Prefer short answers.');
  await answerQuestion({ root, dataDir, model: 'moonshot/kimi-k3', request: 'q', files: [] }, { store, fetch });
  assert.match(sent.at(-1)!, /Prefer short answers/);
});

// ---- Second round ----

test('a takeover that keeps finding a different lock yields to other work before trying again', async () => {
  const file = path.join(temp(), 'keys');
  fs.writeFileSync(`${file}.lock`, '999999999-dead-0');
  let tries = 0;
  let triesWhenTimerRan = -1;
  setTimeout(() => { triesWhenTimerRan = tries; }, 0);
  // Each time, another dead lock has taken its place, up to 200 times.
  await withFileLockAsync(file, async () => {}, { beforeTakeover: () => { if (tries < 200) fs.writeFileSync(`${file}.lock`, `999999999-dead-${++tries}`); } });
  assert.ok(triesWhenTimerRan >= 0 && triesWhenTimerRan < 50, `other work waited for ${triesWhenTimerRan} tries`);
});

test('a lock that cannot be read is waited for, not taken over in a loop', { skip: !unix || process.getuid?.() === 0 }, async () => {
  const file = path.join(temp(), 'keys');
  fs.writeFileSync(`${file}.lock`, '999999999-dead');
  fs.chmodSync(`${file}.lock`, 0);
  let entered = false;
  let timerRan = false;
  setTimeout(() => { timerRan = true; }, 0);
  const held = withFileLockAsync(file, async () => { entered = true; });
  await sleep(100);
  assert.equal(timerRan, true);
  assert.equal(entered, false, 'a holder acp cannot check is treated as running');
  fs.rmSync(`${file}.lock`, { force: true });
  await held;
});

test('two acps that find the same dead lock never hold it at once', { skip: !unix }, async () => {
  const dir = temp();
  const file = path.join(dir, 'keys');
  const log = path.join(dir, 'log');
  fs.writeFileSync(`${file}.lock`, '999999999-dead');
  const store = new URL('../src/keys/store.js', import.meta.url).href;
  const one = (name: string) => new Promise<void>((resolve, reject) => {
    const script = `const { withFileLockAsync } = await import(${JSON.stringify(store)}); const fs = await import('node:fs');
      for (let i = 0; i < 5; i++) await withFileLockAsync(${JSON.stringify(file)}, async () => { fs.appendFileSync(${JSON.stringify(log)}, '${name}<'); await new Promise(r => setTimeout(r, 15)); fs.appendFileSync(${JSON.stringify(log)}, '>'); });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' });
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  });
  await Promise.all([one('a'), one('b'), one('c')]);
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /^(?:[abc]<>){15}$/, `holders overlapped: ${text}`);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('keys.lock')), [], 'every lock released');
});

test('a data folder inside the project that is a link is not read for user memory', { skip: !unix }, async () => {
  const root = temp();
  const elsewhere = temp();
  fs.mkdirSync(path.join(elsewhere, 'memory'));
  fs.writeFileSync(path.join(elsewhere, 'memory', 'user.md'), 'SENTINEL-not-for-models');
  fs.symlinkSync(elsewhere, path.join(root, '.data'));
  const sent: string[] = [];
  const fetch: FetchLike = async (_url, init) => { sent.push(String(init?.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); };
  const store = new KeyStore({ backends: [memoryBackend('keychain', { MOONSHOT_API_KEY: KEY }).backend] });
  await assert.rejects(answerQuestion({ root, dataDir: path.join(root, '.data'), model: 'moonshot/kimi-k3', request: 'q', files: [] }, { store, fetch }), /link/);
  assert.ok(!sent.some(body => body.includes('SENTINEL')));
});

test('a Gemini page whose list is not a list fails, last page or not', async () => {
  let page = 0;
  const fetch: FetchLike = async () => new Response(page++ === 0 ? '{"models":[],"nextPageToken":"t"}' : '{"models":"invalid"}');
  await assert.rejects(listModels(apiProviderById('gemini')!, { key: KEY }, fetch), /no model list/);
});

test('a store\'s partial mark stays until its older set is gone', async () => {
  const marks = fileMarks(temp());
  const keychain = memoryBackend('keychain', { CLOUDFLARE_API_TOKEN: 'old-token-123', CLOUDFLARE_ACCOUNT_ID: 'old-account' });
  const stuck: SecretBackend = { ...keychain.backend, async set() { throw new Error('refused'); }, async remove() { throw new Error('refused'); } };
  marks.add(markId(stuck, cloudflare));
  const root = temp();
  const store = new KeyStore({ backends: [stuck, envFileBackend(path.join(root, '.env'), async () => true)], marks });
  await assert.rejects(store.save(cloudflare, 'new-token-456', { CLOUDFLARE_ACCOUNT_ID: 'new-account' }), /could not be removed/);
  assert.equal(marks.has(markId(stuck, cloudflare)), true, 'the half-written keychain set is still not used');
});

test('an older keychain copy that could not be checked does not win once the keychain is back', async () => {
  const marks = fileMarks(temp());
  const old = new Map([['XAI_API_KEY', `${KEY}-old`]]);
  let reachable = false;
  // secret-tool gone for now: nothing can be read or written there.
  const keychain: SecretBackend = {
    name: 'keychain',
    async get(name) { return reachable ? old.get(name) : undefined; },
    async set() { if (!reachable) throw new Error('secret-tool is not installed.'); },
    async remove(name) { return reachable ? old.delete(name) : false; },
  };
  const root = temp();
  const store = new KeyStore({ backends: [keychain, envFileBackend(path.join(root, '.env'), async () => true)], marks });
  assert.equal(await store.save(apiProviderById('xai')!, KEY), '.env');
  reachable = true;
  assert.equal((await store.credentials(apiProviderById('xai')!)).key, KEY, 'the newer key is used, not the old one');
});

test('a removal that stops part way leaves the rest unused until it is finished', async () => {
  const marks = fileMarks(temp());
  const keychain = memoryBackend('keychain', { XAI_API_KEY: `${KEY}-a` });
  const env = memoryBackend('.env', { XAI_API_KEY: `${KEY}-b` });
  const stuck: SecretBackend = { ...env.backend, async remove() { throw new Error('stopped'); } };
  const store = new KeyStore({ backends: [keychain.backend, stuck], marks });
  const result = await store.remove(apiProviderById('xai')!);
  assert.equal(result.failed.length, 1);
  await assert.rejects(store.credentials(apiProviderById('xai')!), /remove/);
  // Finishing the removal clears it.
  await new KeyStore({ backends: [keychain.backend, env.backend], marks }).remove(apiProviderById('xai')!);
  assert.equal((await new KeyStore({ backends: [keychain.backend, env.backend], marks }).credentials(apiProviderById('xai')!)).key, undefined);
});

test('the model cache waits for another acp writing it, however long it takes', async () => {
  const dataDir = temp();
  fs.mkdirSync(dataDir, { recursive: true });
  const lock = path.join(dataDir, 'api-models.json.lock');
  // A live writer whose lock is old: taking it for being old would undo its write.
  const child = spawn(process.execPath, ['-e', `const fs=require('fs');fs.writeFileSync(${JSON.stringify(lock)},String(process.pid));const old=new Date(Date.now()-60000);fs.utimesSync(${JSON.stringify(lock)},old,old);setTimeout(()=>fs.rmSync(${JSON.stringify(lock)}),400)`]);
  const exited = new Promise(resolve => child.on('exit', resolve));
  while (!fs.existsSync(lock) || Date.now() - fs.statSync(lock).mtimeMs < 30_000) await sleep(5);
  const started = Date.now();
  saveModels(dataDir, 'xai', ['grok']);
  assert.ok(Date.now() - started >= 200, 'it waited for the other writer');
  forgetModels(dataDir, 'xai');
  await exited;
  assert.equal(cachedModels(dataDir, 'xai', new Date(), Infinity), undefined);
});

test('a data folder named ..data inside the project is checked like any other', { skip: !unix }, async () => {
  const root = temp();
  const elsewhere = temp();
  fs.mkdirSync(path.join(elsewhere, 'memory'));
  fs.writeFileSync(path.join(elsewhere, 'memory', 'user.md'), 'SENTINEL-not-for-models');
  fs.symlinkSync(elsewhere, path.join(root, '..data'));
  const sent: string[] = [];
  const fetch: FetchLike = async (_url, init) => { sent.push(String(init?.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); };
  const store = new KeyStore({ backends: [memoryBackend('keychain', { MOONSHOT_API_KEY: KEY }).backend] });
  await assert.rejects(answerQuestion({ root, dataDir: path.join(root, '..data'), model: 'moonshot/kimi-k3', request: 'q', files: [] }, { store, fetch }), /link/);
  assert.ok(!sent.some(body => body.includes('SENTINEL')));
});

test('a keychain that locks part way through a save keeps the set marked until it can be checked', async () => {
  const marks = fileMarks(temp());
  const saved = new Map(Object.entries({ CLOUDFLARE_API_TOKEN: 'old-token-123', CLOUDFLARE_ACCOUNT_ID: 'old-account' }));
  let locked = false;
  const keychain: SecretBackend = {
    name: 'keychain',
    async get(name) { return locked ? undefined : saved.get(name); },
    async lookup(name) { if (locked) throw new Error('The keychain is locked'); return saved.get(name); },
    // The first write goes in, then the keychain locks.
    async set(name, value) { if (locked) throw new Error('The keychain is locked'); saved.set(name, value); locked = true; },
    async remove(name) { if (locked) throw new Error('The keychain is locked'); return saved.delete(name); },
  };
  const store = new KeyStore({ backends: [keychain], marks });
  await assert.rejects(store.save(cloudflare, 'new-token-456', { CLOUDFLARE_ACCOUNT_ID: 'new-account' }));
  locked = false;
  await assert.rejects(store.credentials(cloudflare), /partly saved/, 'the new token with the old account is not used');
});

test('a removed key is reported as removed even when its model list cannot be cleared', { skip: !unix || process.getuid?.() === 0 }, async () => {
  const { runKeysCommand } = await import('../src/keys/cli.js');
  const { keysApi } = await import('../src/keys/api.js');
  for (const withList of [false, true]) {
    const dataDir = temp();
    if (withList) saveModels(dataDir, 'xai', ['grok']);
    fs.chmodSync(dataDir, 0o500);
    try {
      const store = new KeyStore({ backends: [memoryBackend('keychain', { XAI_API_KEY: KEY }).backend] });
      const result = await runKeysCommand('keys:remove', ['xai'], { dataDir }, { store, readSecret: async () => '' });
      assert.equal(result.exitCode, 0, result.output);
      assert.match(result.output, /Removed the xAI Grok key/);
      if (withList) assert.match(result.output, /model list/);
      const apiStore = new KeyStore({ backends: [memoryBackend('keychain', { XAI_API_KEY: KEY }).backend] });
      const answer = await keysApi('POST', ['keys', 'xai', 'remove'], {}, new URLSearchParams(), dataDir, { store: apiStore }) as { removed: string[] };
      assert.deepEqual(answer.removed, ['keychain']);
    } finally { fs.chmodSync(dataDir, 0o700); }
  }
});

test('a lock is never seen empty: it appears only by linking a finished file into place', async t => {
  const dir = temp();
  const file = path.join(dir, 'keys');
  const lock = `${file}.lock`;
  const direct: string[] = [];
  const linked: string[] = [];
  const write = fs.writeFileSync;
  const open = fs.openSync;
  const link = fs.linkSync;
  t.mock.method(fs, 'writeFileSync', (target: fs.PathOrFileDescriptor, ...rest: unknown[]) => { if (target === lock) direct.push('writeFileSync'); return (write as (...args: unknown[]) => void)(target, ...rest); });
  t.mock.method(fs, 'openSync', (target: fs.PathLike, ...rest: unknown[]) => { if (target === lock) direct.push('openSync'); return (open as (...args: unknown[]) => number)(target, ...rest); });
  t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => { if (to === lock) linked.push(String(from)); return link(from, to); });
  let inside = '';
  await withFileLockAsync(file, async () => { inside = fs.readFileSync(lock, 'utf8'); });
  t.mock.restoreAll();
  assert.deepEqual(direct, [], 'the lock is never created empty and written afterwards');
  assert.equal(linked.length, 1);
  assert.match(inside, new RegExp(`^${process.pid}-`), 'it holds its holder\'s token from the start');
  // A file there with no process number is no live holder's, since a live one is never empty.
  fs.writeFileSync(lock, '');
  const started = Date.now();
  await withFileLockAsync(file, async () => {});
  assert.ok(Date.now() - started < 1000);
});

test('without the lock, a saved key and account are not read as a pair, but one key or the shell\'s pair still is', { skip: !unix || process.getuid?.() === 0 }, async () => {
  const locked = temp();
  fs.chmodSync(locked, 0o500);
  try {
    const stateDir = path.join(locked, 'state');
    const cloudflare = apiProviderById('cloudflare')!;
    // Another acp, which can hold the lock, saves a new pair while this one reads.
    const saved = memoryBackend('keychain', { CLOUDFLARE_API_TOKEN: 'old-token-11111111', CLOUDFLARE_ACCOUNT_ID: 'old-account-1111', XAI_API_KEY: KEY });
    const store = defaultKeyStore(temp(), {}, { keychain: saved.backend, stateDir });
    await assert.rejects(store.credentials(cloudflare), /lock/);
    assert.equal((await store.credentials(apiProviderById('xai')!)).key, KEY, 'a single key is read whole');
    const fromShell = defaultKeyStore(temp(), { CLOUDFLARE_API_TOKEN: 'shell-token-11111', CLOUDFLARE_ACCOUNT_ID: 'shell-account-111' }, { keychain: memoryBackend('keychain').backend, stateDir });
    assert.deepEqual(await fromShell.credentials(cloudflare), { key: 'shell-token-11111', extra: { CLOUDFLARE_ACCOUNT_ID: 'shell-account-111' } });
  } finally { fs.chmodSync(locked, 0o700); }
});

test('an older set below the new one is never used again, even if removing it stops part way', async () => {
  const cloudflare = apiProviderById('cloudflare')!;
  const keychain = memoryBackend('keychain');
  const env = memoryBackend('.env', { CLOUDFLARE_API_TOKEN: 'old-token-11111111', CLOUDFLARE_ACCOUNT_ID: 'old-account-1111' });
  // The old .env set cannot be removed: acp stops there, as if it had died.
  env.backend.remove = async () => { throw new Error('stopped'); };
  const marks = fileMarks(temp());
  const store = new KeyStore({ backends: [keychain.backend, env.backend], marks });
  await assert.rejects(store.save(cloudflare, 'new-token-22222222', { CLOUDFLARE_ACCOUNT_ID: 'new-account-2222' }));
  // Later the keychain answers as if empty (its helper gone, say).
  keychain.saved.clear();
  const later = new KeyStore({ backends: [keychain.backend, env.backend], marks });
  const found = await later.credentials(cloudflare).catch(() => undefined);
  assert.notEqual(found?.key, 'old-token-11111111', 'the old .env set is not used');
});

// ---- Review of ce509b7 ----

function failingOn(match: (id: string) => boolean) {
  const marks = fileMarks(temp());
  return { has: (id: string) => marks.has(id), add: (id: string) => { if (match(id)) throw new Error('stopped'); marks.add(id); }, delete: (id: string) => marks.delete(id) };
}

test('a save that falls back to .env is not read before the keychain copy is marked older', async () => {
  const cloudflare = apiProviderById('cloudflare')!;
  const keychain = memoryBackend('keychain', { CLOUDFLARE_API_TOKEN: 'old-token-11111111', CLOUDFLARE_ACCOUNT_ID: 'old-account-1111' });
  keychain.backend.set = async () => { throw new Error('keychain locked'); };
  const env = memoryBackend('.env');
  // acp stops just as it would mark the keychain copy as older.
  const marks = failingOn(id => id.startsWith('keychain') && id.includes(':older'));
  const store = new KeyStore({ backends: [keychain.backend, env.backend], marks });
  await assert.rejects(store.save(cloudflare, 'new-token-22222222', { CLOUDFLARE_ACCOUNT_ID: 'new-account-2222' }));
  // With the keychain answering as empty, the new .env set must not be used,
  // or requests would switch back to the old account once it answers again.
  const absent = memoryBackend('keychain');
  const later = new KeyStore({ backends: [absent.backend, env.backend], marks });
  const found = await later.credentials(cloudflare).catch(() => undefined);
  assert.notEqual(found?.key, 'new-token-22222222');
});

test('a fallback save in one project leaves the shared keychain copy in use by another', async () => {
  const xai = apiProviderById('xai')!;
  const keychain = memoryBackend('keychain', { XAI_API_KEY: KEY });
  const fail = keychain.backend.set;
  keychain.backend.set = async () => { throw new Error('keychain locked'); };
  const marks = fileMarks(temp());
  const envA = { ...memoryBackend('.env').backend, where: '/projects/a/.env' };
  const envB = { ...memoryBackend('.env').backend, where: '/projects/b/.env' };
  await new KeyStore({ backends: [keychain.backend, envA], marks }).save(xai, 'xai-new-key-for-a-only');
  keychain.backend.set = fail;
  assert.equal((await new KeyStore({ backends: [keychain.backend, envB], marks }).credentials(xai)).key, KEY, 'project b still uses the keychain key');
  assert.equal((await new KeyStore({ backends: [keychain.backend, envA], marks }).credentials(xai)).key, 'xai-new-key-for-a-only');
});

test('a removal clears the model list inside the key lock, and Settings is told when it could not', { skip: !unix || process.getuid?.() === 0 }, async () => {
  const order: string[] = [];
  const store = new KeyStore({ backends: [memoryBackend('keychain', { XAI_API_KEY: KEY }).backend], lock: async (work) => { order.push('lock'); try { return await work(); } finally { order.push('unlock'); } } });
  await store.remove(apiProviderById('xai')!, () => { order.push('forget'); });
  assert.deepEqual(order, ['lock', 'forget', 'unlock']);
  const { keysApi } = await import('../src/keys/api.js');
  const dataDir = temp();
  saveModels(dataDir, 'xai', ['grok']);
  fs.chmodSync(dataDir, 0o500);
  try {
    const apiStore = new KeyStore({ backends: [memoryBackend('keychain', { XAI_API_KEY: KEY }).backend] });
    const answer = await keysApi('POST', ['keys', 'xai', 'remove'], {}, new URLSearchParams(), dataDir, { store: apiStore }) as { removed: string[]; note?: string };
    assert.deepEqual(answer.removed, ['keychain']);
    assert.match(answer.note ?? '', /model list/);
  } finally { fs.chmodSync(dataDir, 0o700); }
});

test('a data folder swapped for a link after it was walked is not read for user memory', { skip: !unix }, async () => {
  const { loadCheckedUserMemory } = await import('../src/keys/run.js');
  const root = temp();
  const data = path.join(root, '.data');
  fs.mkdirSync(path.join(data, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(data, 'memory', 'user.md'), 'inside');
  const outside = temp();
  fs.mkdirSync(path.join(outside, 'memory'));
  fs.writeFileSync(path.join(outside, 'memory', 'user.md'), 'private notes from outside');
  let text = '';
  try {
    text = loadCheckedUserMemory(data, root, { afterWalk: () => { fs.rmSync(data, { recursive: true }); fs.symlinkSync(outside, data); } });
  } catch { /* refused */ }
  assert.ok(!text.includes('outside'), text);
});

test('a home where locks cannot be linked is treated like a read-only one', async t => {
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) => { if (String(to).endsWith('keys.lock')) throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); return link(from, to); });
  const store = defaultKeyStore(temp(), { NVIDIA_API_KEY: KEY }, { keychain: null, stateDir: temp() });
  assert.equal((await store.credentials(apiProviderById('nvidia')!)).key, KEY, 'a key from the shell is still read');
  await assert.rejects(store.save(apiProviderById('nvidia')!, KEY), /lock/);
});
