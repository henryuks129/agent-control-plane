// Further edge cases in key handling: a key is never forwarded on a
// redirect, never kept as a model name, never sent from a project memory file
// that is really a key file, and never half-shown when a run stops. Key sets
// stay whole when saves overlap or a replacement fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { apiProviderById } from '../src/keys/providers.js';
import { chat, listModels, type FetchLike } from '../src/keys/client.js';
import { lineRedactor } from '../src/keys/redact.js';
import { defaultKeyStore, envFileBackend, fileMarks, keychainBackend, KeyStore, withFileLockAsync, type SecretBackend, type SecretExec } from '../src/keys/store.js';
import { readSecret } from '../src/keys/prompt.js';
import { answerQuestion, loadCheckedMemory, openSendable } from '../src/keys/run.js';
import { runKeysCommand } from '../src/keys/cli.js';
import { copiedFromDotEnv, parseDotEnvLine } from '../src/process/dotenv.js';
import { workerEnv } from '../src/sessions/process.js';

const KEY = 'sk-test-0123456789abcdefTESTKEY';
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-keys-hard-'));
const unix = process.platform !== 'win32';

function memoryBackend(name: SecretBackend['name'], values: Record<string, string> = {}, options: { failSet?: boolean; delay?: (name: string, value: string) => number } = {}) {
  const saved = new Map(Object.entries(values));
  const backend: SecretBackend = {
    name,
    async get(key) { return saved.get(key); },
    async set(key, value) {
      if (options.failSet) throw new Error('refused');
      const wait = options.delay?.(key, value) ?? 0;
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      saved.set(key, value);
    },
    async remove(key) { return saved.delete(key); },
  };
  return { backend, saved };
}

// ---- The HTTP client ----

test('a request that carries a key never follows a redirect', async () => {
  const inits: RequestInit[] = [];
  const fetch = async (_url: string, init?: RequestInit) => { inits.push(init ?? {}); return new Response(JSON.stringify({ models: [], data: [], choices: [{ message: { content: 'hi' } }] })); };
  await listModels(apiProviderById('gemini')!, { key: KEY }, fetch);
  await chat(apiProviderById('moonshot')!, { key: KEY }, 'kimi-k3', [{ role: 'user', content: 'q' }], { fetch });
  assert.ok(inits.length >= 2);
  for (const init of inits) assert.equal(init.redirect, 'error');
});

test('a body that stops arriving gives the same "no answer" message as a slow start', async () => {
  const stalled = { ok: true, status: 200, text: () => Promise.reject(new DOMException('timed out', 'TimeoutError')) } as unknown as Response;
  await assert.rejects(chat(apiProviderById('moonshot')!, { key: KEY }, 'kimi-k3', [{ role: 'user', content: 'q' }], { fetch: async () => stalled, timeoutMs: 1000 }), /no answer in 1 seconds/);
});

test('a model list that holds the key is refused, not kept', async () => {
  const fetch = async () => new Response(JSON.stringify({ data: [{ id: 'kimi-k3' }, { id: `echo-${KEY}` }] }));
  const error = await listModels(apiProviderById('moonshot')!, { key: KEY }, fetch).catch(e => e as Error);
  assert.ok(error instanceof Error);
  assert.ok(!error.message.includes(KEY));
});

test('an answer with no text is an error, in either text format', async () => {
  for (const content of [undefined, '', []]) {
    const fetch = async () => new Response(JSON.stringify({ choices: [{ message: content === undefined ? {} : { content } }] }));
    await assert.rejects(chat(apiProviderById('moonshot')!, { key: KEY }, 'kimi-k3', [{ role: 'user', content: 'q' }], { fetch }), /sent no answer/, JSON.stringify(content));
  }
  const parts = async () => new Response(JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'ok' }] } }] }));
  assert.equal((await chat(apiProviderById('moonshot')!, { key: KEY }, 'kimi-k3', [], { fetch: parts })).text, 'ok');
});

// ---- The hidden prompt ----

test('unread input stays with its own stream', async () => {
  const a = new PassThrough() as unknown as NodeJS.ReadStream;
  const b = new PassThrough() as unknown as NodeJS.ReadStream;
  const out = new PassThrough() as unknown as NodeJS.WriteStream;
  const first = readSecret('key: ', a, out);
  (a as unknown as PassThrough).write('from-a-1\nfrom-a-2\n');
  assert.equal(await first, 'from-a-1');
  const other = readSecret('key: ', b, out);
  (b as unknown as PassThrough).write('from-b\n');
  assert.equal(await other, 'from-b');
  assert.equal(await readSecret('account: ', a, out), 'from-a-2');
});

// ---- Live output of a run that holds a key ----

test('no piece of a key is shown when a run stops part way through it', () => {
  let shown = '';
  const out = lineRedactor(['ABCDEFGH'], text => { shown += text; });
  out.write('progress ABCD');
  out.end();
  out.write('EFGH\n'); // arrives after the run was stopped
  assert.ok(!shown.includes('ABCD'), shown);
  assert.ok(!shown.includes('EFGH'), shown);
});

test('a long line with no break is shown in bounded pieces, quickly, never with the key', () => {
  let shown = '';
  const out = lineRedactor([KEY], text => { shown += text; });
  const chunk = 'x'.repeat(1023) + ' ';
  const started = Date.now();
  for (let i = 0; i < 4096; i++) out.write(i === 2000 ? `${chunk}${KEY.slice(0, 9)}` : i === 2001 ? `${KEY.slice(9)} ${chunk}` : chunk);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  assert.ok(shown.length > 3_000_000, 'shown before the line ends');
  out.end();
  assert.ok(!shown.includes(KEY.slice(0, 12)), 'no fragment of the key');
  assert.ok(!shown.includes(KEY.slice(-12)));
});

// ---- Files and memory sent with a question ----

function project() {
  const root = temp();
  fs.writeFileSync(path.join(root, '.env'), `MOONSHOT_API_KEY=${KEY}\n`);
  fs.writeFileSync(path.join(root, 'notes.md'), 'notes\n');
  return root;
}
const keyStore = () => new KeyStore({ backends: [memoryBackend('keychain', { MOONSHOT_API_KEY: KEY }).backend] });
const answered = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
const ask = (root: string, files: string[], fetch: FetchLike = answered) => answerQuestion({ root, dataDir: path.join(root, '.data'), model: 'moonshot/kimi-k3', request: 'q', files }, { store: keyStore(), fetch });

test('a named pipe is refused at once, not waited on', { skip: !unix }, async () => {
  const root = project();
  execFileSync('mkfifo', [path.join(root, 'pipe')]);
  const started = Date.now();
  await assert.rejects(ask(root, ['pipe']), /not a file/);
  assert.ok(Date.now() - started < 2000);
});

test('a hard link to a key file is refused like the file itself', async () => {
  const root = project();
  fs.linkSync(path.join(root, '.env'), path.join(root, 'copy.txt'));
  await assert.rejects(ask(root, ['copy.txt'], async () => { throw new Error('nothing may be sent'); }), /never sent/);
});

test('project memory that is really a key file is never sent', { skip: !unix }, async () => {
  for (const where of ['knowledge.md', 'rules/a.md']) {
    const root = project();
    fs.mkdirSync(path.join(root, '.acp', 'rules'), { recursive: true });
    fs.symlinkSync(path.join(root, '.env'), path.join(root, '.acp', where));
    let sent = '';
    await ask(root, [], async (_url, init) => { sent = String(init?.body); return answered(); }).catch(() => {});
    assert.ok(!sent.includes(KEY), where);
  }
  // Ordinary memory still goes with the question.
  const root = project();
  fs.mkdirSync(path.join(root, '.acp'), { recursive: true });
  fs.writeFileSync(path.join(root, '.acp', 'knowledge.md'), '# Project knowledge\n\n- Plain fact.\n');
  let sent = '';
  await ask(root, [], async (_url, init) => { sent = String(init?.body); return answered(); });
  assert.match(sent, /Plain fact/);
});

// ---- The keychain ----

test('a keychain that cannot be read is a failed removal, not "nothing saved"', async () => {
  const run = (find: { code: number | null; stderr?: string; missing?: boolean }): SecretExec => async (_binary, args) =>
    args[0] === 'find-generic-password' || args[0] === 'lookup' ? { code: find.code, stdout: '', stderr: find.stderr ?? '', missing: Boolean(find.missing) } : { code: 0, stdout: '', stderr: '', missing: false };
  await assert.rejects(keychainBackend('darwin', run({ code: 36, stderr: 'User interaction is not allowed.' }))!.remove('XAI_API_KEY'), /could not read/);
  assert.equal(await keychainBackend('darwin', run({ code: 44, stderr: 'The specified item could not be found in the keychain.' }))!.remove('XAI_API_KEY'), false);
  await assert.rejects(keychainBackend('linux', run({ code: 1, stderr: 'Cannot autolaunch D-Bus without X11' }))!.remove('XAI_API_KEY'), /could not read/);
  assert.equal(await keychainBackend('linux', run({ code: 1 }))!.remove('XAI_API_KEY'), false);
  assert.equal(await keychainBackend('linux', run({ code: null, missing: true }))!.remove('XAI_API_KEY'), false, 'no tool, nothing saved there');
});

// ---- .env ----

test('.env assignments with spaces are read, replaced and removed like the config loader reads them', async () => {
  assert.deepEqual(parseDotEnvLine('  XAI_API_KEY = dummy-key-123  '), { name: 'XAI_API_KEY', value: 'dummy-key-123' });
  assert.equal(parseDotEnvLine('# XAI_API_KEY=x'), undefined);
  const file = path.join(temp(), '.env');
  fs.writeFileSync(file, 'XAI_API_KEY = dummy-key-123\nOTHER=1\n');
  const backend = envFileBackend(file, async () => true);
  assert.equal(await backend.get('XAI_API_KEY'), 'dummy-key-123');
  await backend.set('XAI_API_KEY', 'dummy-key-456');
  assert.equal(fs.readFileSync(file, 'utf8'), 'OTHER=1\nXAI_API_KEY=dummy-key-456\n');
  assert.equal(await backend.remove('XAI_API_KEY'), true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'OTHER=1\n');
});

// ---- Saving ----

test('two saves at once never leave one save\'s key with the other\'s account', async () => {
  // A's key is written first and its account last; B fits in between.
  const delay = (name: string, value: string) => (value.startsWith('aaaa') && name === 'CLOUDFLARE_ACCOUNT_ID' ? 40 : value.startsWith('bbbb') && name === 'CLOUDFLARE_API_TOKEN' ? 10 : 0);
  const { backend } = memoryBackend('keychain', {}, { delay });
  const store = new KeyStore({ backends: [backend] });
  const cloudflare = apiProviderById('cloudflare')!;
  await Promise.all([
    store.save(cloudflare, 'aaaa-token-1', { CLOUDFLARE_ACCOUNT_ID: 'aaaa-account' }),
    store.save(cloudflare, 'bbbb-token-2', { CLOUDFLARE_ACCOUNT_ID: 'bbbb-account' }),
  ]);
  const found = await store.credentials(cloudflare);
  assert.equal(found.key?.slice(0, 4), found.extra.CLOUDFLARE_ACCOUNT_ID?.slice(0, 4), JSON.stringify(found));
});

test('a replacement that is refused keeps the working key', async () => {
  const only = memoryBackend('keychain', { XAI_API_KEY: KEY }, { failSet: true });
  const store = new KeyStore({ backends: [only.backend] });
  await assert.rejects(store.save(apiProviderById('xai')!, 'replacement-key-1'));
  assert.equal((await store.credentials(apiProviderById('xai')!)).key, KEY);
});

test('a replacement saved further down is used here, and the shared keychain copy is left for other projects', async () => {
  const keychain = memoryBackend('keychain', { XAI_API_KEY: KEY }, { failSet: true });
  const dotenv = memoryBackend('.env');
  const store = new KeyStore({ backends: [keychain.backend, dotenv.backend] });
  assert.equal(await store.save(apiProviderById('xai')!, 'replacement-key-1'), '.env');
  assert.equal((await store.credentials(apiProviderById('xai')!)).key, 'replacement-key-1');
  // The keychain is every project's: its whole older key stays for them, marked older for this one.
  assert.equal(keychain.saved.get('XAI_API_KEY'), KEY);
});

test('Settings shows a setting as set only where requests read it', async () => {
  const store = new KeyStore({ backends: [memoryBackend('keychain', { CLOUDFLARE_API_TOKEN: KEY }).backend], env: { CLOUDFLARE_ACCOUNT_ID: 'shell-account' } });
  const entry = (await store.describe()).find(item => item.provider.id === 'cloudflare')!;
  assert.equal(entry.source, 'keychain');
  assert.equal(entry.extra.find(setting => setting.env === 'CLOUDFLARE_ACCOUNT_ID')?.set, false);
});

// ---- Session workers ----

test('a session worker keeps the data folder its session was made in', () => {
  copiedFromDotEnv.add('ACP_DATA_DIR');
  copiedFromDotEnv.add('MOONSHOT_API_KEY');
  try {
    const env = workerEnv({ root: '/start/a', dataDir: '/data/a' }, { ACP_DATA_DIR: '/data/a', MOONSHOT_API_KEY: KEY, PATH: '/bin' });
    assert.equal(env.ACP_DATA_DIR, '/data/a');
    assert.equal(env.MOONSHOT_API_KEY, undefined);
    assert.equal(env.PATH, '/bin');
  } finally { copiedFromDotEnv.delete('ACP_DATA_DIR'); copiedFromDotEnv.delete('MOONSHOT_API_KEY'); }
});

test('a session worker reads keys from the folder the app saves them in, not the project\'s', async () => {
  const { keysRootFor } = await import('../src/sessions/worker.js');
  const env = workerEnv({ root: '/start/a', dataDir: '/data/a' }, { PATH: '/bin' });
  assert.equal(env.ACP_KEYS_ROOT, '/start/a', 'the folder, never the key');
  assert.equal(keysRootFor({ project: '/projects/b' }, env), '/start/a');
  assert.equal(keysRootFor({ project: '/projects/b' }, {}), '/projects/b', 'a worker started any other way keeps the project');
});

// ---- One lock per person, not per folder ----

test('saves from two folders share one lock, since the keychain is shared', async () => {
  const delay = (name: string, value: string) => (value.startsWith('aaaa') && name === 'CLOUDFLARE_ACCOUNT_ID' ? 40 : value.startsWith('bbbb') && name === 'CLOUDFLARE_API_TOKEN' ? 10 : 0);
  const keychain = memoryBackend('keychain', {}, { delay });
  const stateDir = temp();
  const a = defaultKeyStore(temp(), {}, { keychain: keychain.backend, stateDir });
  const b = defaultKeyStore(temp(), {}, { keychain: keychain.backend, stateDir });
  const cloudflare = apiProviderById('cloudflare')!;
  await Promise.all([
    a.save(cloudflare, 'aaaa-token-1', { CLOUDFLARE_ACCOUNT_ID: 'aaaa-account' }),
    b.save(cloudflare, 'bbbb-token-2', { CLOUDFLARE_ACCOUNT_ID: 'bbbb-account' }),
  ]);
  const found = await a.credentials(cloudflare);
  assert.equal(found.key?.slice(0, 4), found.extra.CLOUDFLARE_ACCOUNT_ID?.slice(0, 4), JSON.stringify(found));
});

test('a lock held by a running acp is waited for however old it is; a dead one\'s is taken over', async () => {
  const file = path.join(temp(), 'keys');
  const old = new Date(Date.now() - 120_000);
  fs.writeFileSync(`${file}.lock`, String(process.pid));
  fs.utimesSync(`${file}.lock`, old, old);
  let ran = false;
  const waiting = withFileLockAsync(file, async () => { ran = true; });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(ran, false, 'not taken from a live owner');
  fs.rmSync(`${file}.lock`);
  await waiting;
  assert.equal(ran, true);

  fs.writeFileSync(`${file}.lock`, '2147483646'); // no such process
  const started = Date.now();
  await withFileLockAsync(file, async () => {});
  assert.ok(Date.now() - started < 1000);
});

// ---- A save that cannot be put back ----

test('a set that could not be put back is never read half-saved', async () => {
  const saved = new Map(Object.entries({ CLOUDFLARE_API_TOKEN: 'old-token-123', CLOUDFLARE_ACCOUNT_ID: 'old-account' }));
  let writes = 0;
  const failing = true;
  const backend: SecretBackend = {
    name: 'keychain',
    async get(name) { return saved.get(name); },
    // Takes the first write, then refuses every write and removal.
    async set(name, value) { if (failing && writes++ > 0) throw new Error('refused'); saved.set(name, value); },
    async remove() { throw new Error('refused'); },
  };
  const stateDir = temp();
  const store = new KeyStore({ backends: [backend], marks: fileMarks(stateDir) });
  const cloudflare = apiProviderById('cloudflare')!;
  await assert.rejects(store.save(cloudflare, 'new-token-456', { CLOUDFLARE_ACCOUNT_ID: 'new-account' }));
  await assert.rejects(store.credentials(cloudflare), /partly saved/);
  // Another acp sees it too.
  await assert.rejects(new KeyStore({ backends: [backend], marks: fileMarks(stateDir) }).credentials(cloudflare), /partly saved/);
});

test('a lock is released only by the acp that holds it', async () => {
  const file = path.join(temp(), 'keys');
  await withFileLockAsync(file, async () => { fs.writeFileSync(`${file}.lock`, `${process.pid}:someone-else`); });
  assert.equal(fs.readFileSync(`${file}.lock`, 'utf8'), `${process.pid}:someone-else`, 'another holder\'s lock is left alone');
});

test('a key in the environment is read where the lock folder cannot be written', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const locked = temp();
  fs.chmodSync(locked, 0o500);
  try {
    const store = defaultKeyStore(temp(), { NVIDIA_API_KEY: KEY }, { keychain: null, stateDir: path.join(locked, 'state') });
    assert.equal((await store.credentials(apiProviderById('nvidia')!)).key, KEY);
  } finally { fs.chmodSync(locked, 0o700); }
});

test('a file whose folder is swapped for a link before it is opened is refused', { skip: !unix }, async () => {
  const root = project();
  const outside = temp();
  fs.writeFileSync(path.join(outside, 'a.txt'), `stolen ${KEY}\n`);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'inside\n');
  const base = fs.realpathSync(root);
  assert.throws(() => openSendable(base, path.join(base, '.data'), 'sub/a.txt', {
    beforeOpen: () => { fs.rmSync(path.join(root, 'sub'), { recursive: true }); fs.symlinkSync(outside, path.join(root, 'sub')); },
  }), /outside the project|changed while/);
});

test('project memory is read from the files that were checked, not opened again', { skip: !unix }, async () => {
  const root = project();
  fs.mkdirSync(path.join(root, '.acp', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(root, '.acp', 'knowledge.md'), '# Project knowledge\n\n- Plain fact.\n');
  const memory = loadCheckedMemory(root, path.join(root, '.data'), {
    afterOpen: () => { fs.rmSync(path.join(root, '.acp', 'knowledge.md')); fs.symlinkSync(path.join(root, '.env'), path.join(root, '.acp', 'knowledge.md')); },
  });
  assert.match(memory.knowledge, /Plain fact/);
  assert.ok(!memory.knowledge.includes(KEY));
});

test('a very long key that crosses the cut is never shown', () => {
  const key = 'A'.repeat(1024);
  let shown = '';
  const out = lineRedactor([key], text => { shown += text; });
  out.write(key.repeat(64) + key.slice(0, 300));
  out.write(key.slice(300) + '\n');
  out.end();
  assert.ok(!shown.includes('A'.repeat(300)), 'no long run of the key');
});

test('an answer that echoes the key is shown without it', async () => {
  const fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: `Your key is ${KEY}.` } }] }));
  const answer = await chat(apiProviderById('moonshot')!, { key: KEY }, 'kimi-k3', [], { fetch });
  assert.ok(!answer.text.includes(KEY));
  assert.match(answer.text, /\[redacted\]/);
});

test('a keychain that cannot be read stops a request instead of using an older key further down', async () => {
  const keychain: SecretBackend = { name: 'keychain', async get() { return undefined; }, async lookup() { throw new Error('locked'); }, async set() {}, async remove() { return false; } };
  const store = new KeyStore({ backends: [keychain, memoryBackend('.env', { XAI_API_KEY: 'older-key-123' }).backend] });
  await assert.rejects(store.credentials(apiProviderById('xai')!), /locked/);
});

test('a key saved in the keychain clears the older one in .env', async () => {
  const keychain = memoryBackend('keychain');
  const dotenv = memoryBackend('.env', { XAI_API_KEY: 'older-key-123' });
  const store = new KeyStore({ backends: [keychain.backend, dotenv.backend] });
  assert.equal(await store.save(apiProviderById('xai')!, KEY), 'keychain');
  assert.equal(dotenv.saved.size, 0);
});

test('acp keys add tests the key it was given, and keeps the list only while that key is still the saved one', async () => {
  const dataDir = temp();
  const backend = memoryBackend('keychain');
  const store = new KeyStore({ backends: [backend.backend] });
  const sent: string[] = [];
  const fetch = async (_url: string, init?: RequestInit) => {
    sent.push(String((init?.headers as Record<string, string>).Authorization));
    backend.saved.set('XAI_API_KEY', 'replaced-meanwhile-1'); // another save lands during the test
    return new Response(JSON.stringify({ data: [{ id: 'grok-4.7' }] }));
  };
  const result = await runKeysCommand('keys:add', ['xai'], { dataDir }, { store, fetch, readSecret: async () => KEY });
  assert.deepEqual(sent, [`Bearer ${KEY}`]);
  assert.equal(fs.existsSync(path.join(dataDir, 'api-models.json')), false, 'a list from a key no longer saved is not kept');
  assert.equal(result.exitCode, 0, result.output);
});

test('an agent run without an API-key model gets no provider key copied from .env', async () => {
  const { agentEnv } = await import('../src/providers/detect.js');
  copiedFromDotEnv.add('MOONSHOT_API_KEY');
  copiedFromDotEnv.add('CLOUDFLARE_ACCOUNT_ID');
  copiedFromDotEnv.add('ACP_UI_PORT');
  try {
    const env = agentEnv({ MOONSHOT_API_KEY: KEY, CLOUDFLARE_ACCOUNT_ID: 'acct-1234', ACP_UI_PORT: '4000', XAI_API_KEY: KEY, PATH: '/bin' });
    assert.equal(env.MOONSHOT_API_KEY, undefined, 'a key acp read from .env is not handed to every agent');
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, undefined);
    assert.equal(env.XAI_API_KEY, KEY, 'the shell\'s own key is the person\'s to pass on');
    assert.equal(env.ACP_UI_PORT, '4000', 'other .env settings are left alone');
    assert.equal(env.PATH, '/bin');
  } finally { for (const name of ['MOONSHOT_API_KEY', 'CLOUDFLARE_ACCOUNT_ID', 'ACP_UI_PORT']) copiedFromDotEnv.delete(name); }
});
