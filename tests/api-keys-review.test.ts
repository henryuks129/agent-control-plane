// Edge cases in key storage, redaction and the question runner: a failed
// write never loses settings, a key never leaves on plain HTTP or in a
// prompt, and a save never leaves an old and a new value mixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { apiProviderById } from '../src/keys/providers.js';
import { baseUrlOf, listModels } from '../src/keys/client.js';
import { lineRedactor } from '../src/keys/redact.js';
import { defaultKeyStore, envFileBackend, gitIgnores, KeyStore, type SecretBackend } from '../src/keys/store.js';
import { readSecret } from '../src/keys/prompt.js';
import { answerQuestion } from '../src/keys/run.js';
import { runKeysCommand } from '../src/keys/cli.js';
import { copiedFromDotEnv, withoutDotEnvCopies } from '../src/process/dotenv.js';
import { agentById } from '../src/providers/registry.js';

const KEY = 'sk-test-0123456789abcdefTESTKEY';
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-keys-review-'));
const unix = process.platform !== 'win32' && process.getuid?.() !== 0;

function memoryBackend(name: SecretBackend['name'], values: Record<string, string> = {}, fail: { set?: string; remove?: boolean } = {}) {
  const saved = new Map(Object.entries(values));
  const backend: SecretBackend = {
    name,
    async get(key) { return saved.get(key); },
    async set(key, value) { if (key === fail.set) throw new Error('refused'); saved.set(key, value); },
    async remove(key) { if (fail.remove) throw new Error('could not delete'); return saved.delete(key); },
  };
  return { backend, saved };
}

// ---- .env ----

test('a failed .env write leaves the old file whole', async () => {
  const root = temp();
  const file = path.join(root, '.env');
  fs.writeFileSync(file, 'OTHER=keep\n');
  // The lock is taken and the new text written; only the move into place fails.
  let moves = 0;
  const backend = envFileBackend(file, async () => true, { rename: () => { moves++; throw new Error('disk full'); } });
  await assert.rejects(backend.set('XAI_API_KEY', KEY), /disk full/);
  assert.equal(moves, 1, 'the replacement write was reached');
  assert.equal(fs.readFileSync(file, 'utf8'), 'OTHER=keep\n');
  assert.deepEqual(fs.readdirSync(root), ['.env'], 'no temporary file or lock is left behind');
});

test('an .env acp cannot read is not overwritten', { skip: !unix }, async () => {
  const file = path.join(temp(), '.env');
  fs.writeFileSync(file, 'OTHER=keep\n');
  fs.chmodSync(file, 0o200);
  await assert.rejects(envFileBackend(file, async () => true).set('XAI_API_KEY', KEY), /could not read/);
  fs.chmodSync(file, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), 'OTHER=keep\n');
});

test('a Git error inside a repository does not count as ignored', async () => {
  const root = temp();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
  git('add', '.env');
  assert.equal(await gitIgnores(path.join(root, '.env')), false);
  fs.writeFileSync(path.join(root, '.git', 'config'), '[broken\n');
  assert.equal(await gitIgnores(path.join(root, '.env')), false, 'a damaged config must not let a key into a tracked file');
});

// ---- Plain HTTP ----

test('a key is never sent to another computer over plain HTTP', () => {
  const lmstudio = apiProviderById('lmstudio')!;
  assert.throws(() => baseUrlOf(lmstudio, { key: KEY }, { ACP_LMSTUDIO_URL: 'http://192.168.1.20:1234/v1' }), /plain HTTP/);
  assert.equal(baseUrlOf(lmstudio, { key: KEY }, { ACP_LMSTUDIO_URL: 'https://box.example/v1' }), 'https://box.example/v1');
  assert.equal(baseUrlOf(lmstudio, { key: KEY }, {}), 'http://127.0.0.1:1234/v1', 'this computer is fine');
  assert.equal(baseUrlOf(lmstudio, {}, { ACP_LMSTUDIO_URL: 'http://192.168.1.20:1234/v1' }), 'http://192.168.1.20:1234/v1', 'no key, nothing to leak');
});

// ---- Redaction ----

test('an echoed key cut by the length limit is still removed', async () => {
  const key = `sk-${'x'.repeat(100)}`;
  const body = `${'.'.repeat(450)}${key} more`;
  const error = await listModels(apiProviderById('moonshot')!, { key }, async () => new Response(body, { status: 401 })).catch(e => e as Error);
  assert.ok(error instanceof Error);
  assert.ok(!error.message.includes('x'.repeat(20)), error.message);
});

test('output is redacted line by line, even when a key arrives in two pieces', () => {
  let written = '';
  const out = lineRedactor([KEY], text => { written += text; });
  out.write(`key: ${KEY.slice(0, 10)}`);
  out.write(`${KEY.slice(10)}\nnext`);
  out.end();
  assert.ok(!written.includes(KEY));
  assert.match(written, /\[redacted\]\nnext$/);
});

// ---- The hidden prompt ----

test('a CRLF line split across two pieces of input gives the next answer whole', async () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  const first = readSecret('key: ', input, output);
  (input as unknown as PassThrough).write('dummy-key\r');
  assert.equal(await first, 'dummy-key');
  const second = readSecret('account: ', input, output);
  (input as unknown as PassThrough).write('\naccount-id\n');
  assert.equal(await second, 'account-id');
});

// ---- Saving and removing ----

test('a save that fails part way leaves one whole set, never old and new mixed', async () => {
  const keychain = memoryBackend('keychain', { CLOUDFLARE_API_TOKEN: 'old-token-123', CLOUDFLARE_ACCOUNT_ID: 'old-account' }, { set: 'CLOUDFLARE_ACCOUNT_ID' });
  const dotenv = memoryBackend('.env');
  const store = new KeyStore({ backends: [keychain.backend, dotenv.backend] });
  const cloudflare = apiProviderById('cloudflare')!;
  assert.equal(await store.save(cloudflare, 'new-token-456', { CLOUDFLARE_ACCOUNT_ID: 'new-account' }), '.env');
  assert.deepEqual(await store.credentials(cloudflare), { key: 'new-token-456', extra: { CLOUDFLARE_ACCOUNT_ID: 'new-account' } });
  assert.deepEqual(Object.fromEntries(keychain.saved), { CLOUDFLARE_API_TOKEN: 'old-token-123', CLOUDFLARE_ACCOUNT_ID: 'old-account' }, 'the old set was put back whole for other projects, and does not shadow the new one here');
});

test('removing says when a store could not remove the key, and a shell key stays', async () => {
  const keychain = memoryBackend('keychain', { XAI_API_KEY: KEY }, { remove: true });
  const store = new KeyStore({ backends: [keychain.backend], env: { XAI_API_KEY: KEY } });
  const result = await store.remove(apiProviderById('xai')!);
  assert.deepEqual(result.removed, []);
  assert.equal(result.failed[0]?.source, 'keychain');
  assert.equal(result.environment, true);
  const command = await runKeysCommand('keys:remove', ['xai'], { dataDir: temp() }, { store, readSecret: async () => '' });
  assert.equal(command.exitCode, 1);
  assert.match(command.output, /Could not remove it from the system keychain/);
  assert.match(command.output, /still set in your shell/);
});

test('a key the config loader copied from .env is not taken for the shell\'s', async () => {
  copiedFromDotEnv.add('MOONSHOT_API_KEY');
  try {
    const store = defaultKeyStore(temp(), { MOONSHOT_API_KEY: KEY, XAI_API_KEY: KEY }, { keychain: null, stateDir: temp() });
    // Only the environment is read here: the keychain and .env hold nothing for these names.
    const shell = (store as unknown as { env: Record<string, string> }).env;
    assert.equal(shell.MOONSHOT_API_KEY, undefined);
    assert.equal(shell.XAI_API_KEY, KEY);
  } finally { copiedFromDotEnv.delete('MOONSHOT_API_KEY'); }
});

// ---- OpenCode ----

test('OpenCode 2 runs an API-key model on a private server; OpenCode 1 needs nothing', () => {
  const opencode = agentById('opencode')!;
  assert.deepEqual(opencode.apiModelArgs?.('2.0.1'), ['--standalone']);
  assert.deepEqual(opencode.apiModelArgs?.('1.19.6'), []);
  assert.deepEqual(opencode.apiModelArgs?.(undefined), []);
});

// ---- The question runner ----

function project() {
  const root = temp();
  fs.writeFileSync(path.join(root, '.env'), `MOONSHOT_API_KEY=${KEY}\n`);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(root, 'big.txt'), 'y'.repeat(300 * 1024));
  return root;
}

const store = () => new KeyStore({ backends: [memoryBackend('keychain', { MOONSHOT_API_KEY: KEY }).backend] });

test('a file that holds keys is never sent, under any name', async () => {
  const root = project();
  fs.symlinkSync(path.join(root, '.env'), path.join(root, 'settings.txt'));
  const fetch = async () => { throw new Error('nothing may be sent'); };
  for (const file of ['.env', 'settings.txt', '.data/api-token']) {
    if (file.startsWith('.data')) { fs.mkdirSync(path.join(root, '.data'), { recursive: true }); fs.writeFileSync(path.join(root, file), 'token'); }
    await assert.rejects(answerQuestion({ root, dataDir: path.join(root, '.data'), model: 'moonshot/kimi-k3', request: 'q', files: [file] }, { store: store(), fetch }), /never sent/, file);
  }
});

test('the runner sends resolved names and only the part of a file it may send', async () => {
  const root = project();
  let sent = '';
  const fetch = async (_url: string, init?: RequestInit) => { sent = String(init?.body); return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); };
  await answerQuestion({ root, dataDir: path.join(root, '.data'), model: 'moonshot/kimi-k3', request: 'q', files: ['docs/../src/a.ts', 'big.txt'] }, { store: store(), fetch });
  assert.match(sent, /## src\/a\.ts/);
  assert.match(sent, /cut: \d+ more bytes not sent/);
  assert.ok(sent.length < 200 * 1024);
});

test('a question gives up after the time it was given', async () => {
  const root = project();
  const fetch = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
  const started = Date.now();
  // A real request's socket keeps Node running while it waits; this fake has
  // none, and the time-out's own timer does not hold the process open.
  const hold = setTimeout(() => {}, 10_000);
  try {
    await assert.rejects(answerQuestion({ root, dataDir: path.join(root, '.data'), model: 'moonshot/kimi-k3', request: 'q', files: [], timeoutMs: 50 }, { store: store(), fetch }), /no answer/);
  } finally { clearTimeout(hold); }
  assert.ok(Date.now() - started < 5_000);
});

// ---- Follow-ups: Git metadata elsewhere, and copies of .env values ----

test('a Git error fails closed when Git may keep its metadata elsewhere', async () => {
  const folder = temp(); // no .git anywhere above a fresh temporary folder
  const failing = async () => ({ code: 128, stdout: '', stderr: 'fatal: bad config', missing: false });
  assert.equal(await gitIgnores(path.join(folder, '.env'), {}, failing), true, 'surely no repository');
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) {
    assert.equal(await gitIgnores(path.join(folder, '.env'), { [name]: '/elsewhere' }, failing), false, name);
  }
});

test('removing a key drops the copy acp made from .env, and never a shell value', async () => {
  const env: NodeJS.ProcessEnv = { MOONSHOT_API_KEY: KEY, XAI_API_KEY: KEY };
  copiedFromDotEnv.add('MOONSHOT_API_KEY');
  try {
    const store = defaultKeyStore(temp(), env, { keychain: null, stateDir: temp() });
    await store.remove(apiProviderById('moonshot')!);
    await store.remove(apiProviderById('xai')!);
    assert.equal(env.MOONSHOT_API_KEY, undefined, 'programs started later no longer get the removed key');
    assert.equal(copiedFromDotEnv.has('MOONSHOT_API_KEY'), false);
    assert.equal(env.XAI_API_KEY, KEY, 'the shell\'s own value is not acp\'s to remove');
  } finally { copiedFromDotEnv.delete('MOONSHOT_API_KEY'); }
});

test('a session worker is started without the copies from .env, which it loads itself', () => {
  copiedFromDotEnv.add('MOONSHOT_API_KEY');
  try {
    const env = withoutDotEnvCopies({ MOONSHOT_API_KEY: KEY, XAI_API_KEY: KEY, PATH: '/bin' });
    assert.equal(env.MOONSHOT_API_KEY, undefined);
    assert.equal(env.XAI_API_KEY, KEY);
  } finally { copiedFromDotEnv.delete('MOONSHOT_API_KEY'); }
  assert.match(fs.readFileSync(new URL('../../src/sessions/process.ts', import.meta.url), 'utf8'), /env: workerEnv\(where\)/);
});

test('a key from any source is checked before use, so redaction can always find it', async () => {
  const ollama = apiProviderById('ollama')!;
  for (const bad of ['abc', 'line-one-key\nline-two']) {
    const store = new KeyStore({ backends: [], env: { OLLAMA_API_KEY: bad } });
    await assert.rejects(store.credentials(ollama), /OLLAMA_API_KEY .*does not look like an API key/, JSON.stringify(bad));
  }
  const shortExtra = new KeyStore({ backends: [], env: { CLOUDFLARE_API_TOKEN: KEY, CLOUDFLARE_ACCOUNT_ID: 'a\nb' } });
  await assert.rejects(shortExtra.credentials(apiProviderById('cloudflare')!), /CLOUDFLARE_ACCOUNT_ID/);
  assert.deepEqual(await new KeyStore({ backends: [], env: { OLLAMA_API_KEY: KEY } }).credentials(ollama), { key: KEY, extra: {} });
});

test('a long line shortened by redaction does not show part of a key across two writes', () => {
  const key = 'A'.repeat(1024);
  let shown = '';
  const out = lineRedactor([key], text => { shown += text; });
  // Redacting 64 whole keys leaves far fewer characters than the tail kept back.
  out.write(key.repeat(64) + key.slice(0, 300));
  out.write(key.slice(300) + '\n');
  out.end();
  assert.ok(!shown.includes('A'.repeat(4)), shown.slice(0, 200));
  assert.equal(shown, `${'[redacted]'.repeat(65)}\n`);
});
