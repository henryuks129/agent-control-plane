// API-key model providers: definitions, key storage, model lists, the
// `acp keys` and `acp models` commands, and how the models are run.
// Every HTTP call is mocked; no real key is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { API_PROVIDERS, apiProviderById, splitApiModel } from '../src/keys/providers.js';
import { redact } from '../src/keys/redact.js';
import { KeyStore, keychainBackend, envFileBackend, type SecretExec } from '../src/keys/store.js';
import { chat, listModels, testProvider, type FetchLike } from '../src/keys/client.js';
import { cachedModels, saveModels } from '../src/keys/cache.js';
import { runKeysCommand } from '../src/keys/cli.js';
import { opencodeLaunch } from '../src/keys/opencode.js';
import { resolveCommand } from '../src/cli/command.js';
import { chooseModel } from '../src/routing/route.js';
import { DEFAULT_ROUTING, type RoutingConfig } from '../src/routing/tiers.js';
import { unknownUsage } from '../src/routing/usage.js';

const KEY = 'sk-test-0123456789abcdefTESTKEY';
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-keys-'));

/** A fetch that answers from a table of URL prefixes and records each call. */
function fakeFetch(routes: Record<string, { status?: number; body: unknown }>, calls: Array<{ url: string; init?: RequestInit }> = []): FetchLike {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    const match = Object.keys(routes).sort((a, b) => b.length - a.length).find(prefix => String(url).startsWith(prefix));
    if (!match) return new Response('not found', { status: 404 });
    const { status = 200, body } = routes[match];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
}

/** A key store kept in memory, as the keychain would be. */
function memoryStore(values: Record<string, string> = {}, env: Record<string, string> = {}) {
  const saved = new Map(Object.entries(values));
  return new KeyStore({
    backends: [{
      name: 'keychain',
      async get(name) { return saved.get(name); },
      async set(name, value) { saved.set(name, value); },
      async remove(name) { return saved.delete(name); },
    }],
    env,
  });
}

// ---- Definitions ----

test('every provider names its route, auth, flags and key variable', () => {
  const ids = API_PROVIDERS.map(provider => provider.id);
  for (const id of ['nvidia', 'cloudflare', 'xai', 'moonshot', 'zai', 'gemini', 'openrouter', 'kilo', 'ollama', 'lmstudio']) assert.ok(ids.includes(id), id);
  for (const provider of API_PROVIDERS) {
    assert.match(provider.baseUrl, /^https?:\/\//, provider.id);
    assert.ok(provider.keyEnv && /^[A-Z][A-Z0-9_]*$/.test(provider.keyEnv), provider.id);
    assert.equal(typeof provider.capabilities.chat, 'boolean');
    assert.equal(typeof provider.capabilities.tools, 'boolean');
    assert.equal(typeof provider.capabilities.vision, 'boolean');
    assert.equal(typeof provider.capabilities.streaming, 'boolean');
    assert.ok(provider.docs.length > 0, `${provider.id} cites its docs`);
    assert.ok(provider.models.route || provider.models.fixed?.length, `${provider.id} can list models`);
  }
  assert.equal(apiProviderById('ollama')?.keyRequired, false);
  assert.equal(apiProviderById('nvidia')?.keyRequired, true);
});

test('an API model is named provider/model, and the model may hold slashes', () => {
  assert.deepEqual(splitApiModel('nvidia/moonshotai/kimi-k3'), { provider: apiProviderById('nvidia'), model: 'moonshotai/kimi-k3' });
  assert.equal(splitApiModel('nobody/model'), undefined);
  assert.equal(splitApiModel('nvidia'), undefined);
});

// ---- Redaction ----

test('redaction removes the key, bearer tokens and key parameters', () => {
  const text = `failed: ${KEY} Authorization: Bearer abc.def-123 https://x.test/models?key=AIzaSECRET&pageSize=5 x-goog-api-key: AIzaOTHER`;
  const clean = redact(text, [KEY]);
  assert.ok(!clean.includes(KEY));
  assert.ok(!clean.includes('abc.def-123'));
  assert.ok(!clean.includes('AIzaSECRET'));
  assert.ok(!clean.includes('AIzaOTHER'));
  assert.match(clean, /pageSize=5/);
});

// ---- Key storage ----

test('the macOS keychain gets the key on standard input, never as an argument', async () => {
  const calls: Array<{ binary: string; args: string[]; input?: string }> = [];
  const exec: SecretExec = async (binary, args, input) => {
    calls.push({ binary, args, input });
    if (args[0] === 'find-generic-password') return { code: 0, stdout: `${KEY}\n`, stderr: '', missing: false };
    return { code: 0, stdout: '', stderr: '', missing: false };
  };
  const backend = keychainBackend('darwin', exec)!;
  await backend.set('NVIDIA_API_KEY', KEY);
  assert.equal(await backend.get('NVIDIA_API_KEY'), KEY);
  for (const call of calls) assert.ok(!call.args.some(arg => arg.includes(KEY)), 'the key is never an argument');
  assert.ok(calls[0].input?.includes(KEY), 'the key goes through standard input');
});

test('Linux secret-tool reads the key from standard input', async () => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const exec: SecretExec = async (_binary, args, input) => { calls.push({ args, input }); return { code: 0, stdout: '', stderr: '', missing: false }; };
  await keychainBackend('linux', exec)!.set('XAI_API_KEY', KEY);
  assert.equal(calls[0].args[0], 'store');
  assert.equal(calls[0].input, KEY);
  assert.ok(!calls[0].args.includes(KEY));
});

test('the .env file is used only when Git ignores it, and keeps other lines', async () => {
  const root = temp();
  fs.writeFileSync(path.join(root, '.env'), '# mine\nOTHER=1\nNVIDIA_API_KEY=old\n');
  const ignored = envFileBackend(path.join(root, '.env'), async () => true);
  await ignored.set('NVIDIA_API_KEY', KEY);
  const text = fs.readFileSync(path.join(root, '.env'), 'utf8');
  assert.match(text, /# mine\nOTHER=1\n/);
  assert.equal(text.match(/NVIDIA_API_KEY=/g)?.length, 1);
  assert.equal(await ignored.get('NVIDIA_API_KEY'), KEY);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, '.env')).mode & 0o777, 0o600);
  assert.equal(await ignored.remove('NVIDIA_API_KEY'), true);
  assert.equal(await ignored.get('NVIDIA_API_KEY'), undefined);
  assert.match(fs.readFileSync(path.join(root, '.env'), 'utf8'), /OTHER=1/);

  const tracked = envFileBackend(path.join(root, '.env'), async () => false);
  await assert.rejects(tracked.set('NVIDIA_API_KEY', KEY), /not ignored by Git/);
});

test('a key with spaces or quotes is refused before it is stored', async () => {
  const store = memoryStore();
  await assert.rejects(store.save(apiProviderById('xai')!, 'bad key"'), /does not look like an API key/);
});

test('the store reports where a key came from, never the key', async () => {
  const store = memoryStore({ NVIDIA_API_KEY: KEY }, { XAI_API_KEY: KEY });
  const list = await store.describe();
  const nvidia = list.find(entry => entry.provider.id === 'nvidia')!;
  assert.equal(nvidia.source, 'keychain');
  assert.equal(list.find(entry => entry.provider.id === 'xai')!.source, 'environment');
  assert.equal(list.find(entry => entry.provider.id === 'moonshot')!.source, null);
  assert.ok(!JSON.stringify(list).includes(KEY));
  assert.ok(!nvidia.masked.includes(KEY.slice(0, 10)));
});

// ---- Model lists ----

test('an OpenAI-style list reads data[].id with a bearer key', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = fakeFetch({ 'https://api.moonshot.ai/v1/models': { body: { data: [{ id: 'kimi-k3' }, { id: 'kimi-k3.1-pro' }] } } }, calls);
  const models = await listModels(apiProviderById('moonshot')!, { key: KEY }, fetch);
  assert.deepEqual(models, ['kimi-k3', 'kimi-k3.1-pro']);
  assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
});

test('Gemini lists with the key in a header, every page, only models that generate text', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: String(url), init });
    const page2 = String(url).includes('pageToken=next');
    return new Response(JSON.stringify(page2
      ? { models: [{ name: 'models/gemini-pro', supportedGenerationMethods: ['generateContent'] }] }
      : { models: [{ name: 'models/gemini-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embedder', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'next' }));
  };
  const models = await listModels(apiProviderById('gemini')!, { key: KEY }, fetch);
  assert.deepEqual(models, ['gemini-flash', 'gemini-pro']);
  for (const call of calls) {
    assert.ok(!call.url.includes(KEY), 'the key is never in the address');
    assert.equal((call.init?.headers as Record<string, string>)['x-goog-api-key'], KEY);
  }
});

test('Cloudflare needs the account ID and lists text-generation models', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = fakeFetch({ 'https://api.cloudflare.com/client/v4/accounts/acc123/ai/models/search': { body: { success: true, result: [{ name: '@cf/meta/llama-4' }] } } }, calls);
  const provider = apiProviderById('cloudflare')!;
  await assert.rejects(listModels(provider, { key: KEY }, fetch), /CLOUDFLARE_ACCOUNT_ID/);
  assert.deepEqual(await listModels(provider, { key: KEY, extra: { CLOUDFLARE_ACCOUNT_ID: 'acc123' } }, fetch), ['@cf/meta/llama-4']);
  assert.match(calls[0].url, /task=Text(%20|\+)Generation/);
});

test('a provider with no list route gives its documented models', async () => {
  const provider = apiProviderById('zai')!;
  const models = await listModels(provider, { key: KEY }, async () => { throw new Error('no call expected'); });
  assert.ok(models.length > 0);
});

test('a local server needs no key', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = fakeFetch({ 'http://127.0.0.1:11434/v1/models': { body: { data: [{ id: 'qwen3:8b' }] } } }, calls);
  assert.deepEqual(await listModels(apiProviderById('ollama')!, {}, fetch), ['qwen3:8b']);
  assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, undefined);
});

test('an error from the service never carries the key', async () => {
  const fetch = fakeFetch({ 'https://integrate.api.nvidia.com/v1/models': { status: 401, body: `invalid key ${KEY}` } });
  const error = await listModels(apiProviderById('nvidia')!, { key: KEY }, fetch).catch(e => e as Error);
  assert.ok(error instanceof Error);
  assert.match(error.message, /401/);
  assert.ok(!error.message.includes(KEY));
});

test('a missing key is said plainly, with the command that adds it', async () => {
  await assert.rejects(listModels(apiProviderById('xai')!, {}, fakeFetch({})), /acp keys add xai/);
});

test('testing a key reports the model count, or the redacted reason', async () => {
  const good = await testProvider(apiProviderById('openrouter')!, { key: KEY }, fakeFetch({ 'https://openrouter.ai/api/v1/key': { body: { data: {} } }, 'https://openrouter.ai/api/v1/models': { body: { data: [{ id: 'a/b' }] } } }));
  assert.deepEqual(good, { ok: true, models: ['a/b'] });
  const bad = await testProvider(apiProviderById('openrouter')!, { key: KEY }, fakeFetch({ 'https://openrouter.ai/api/v1/key': { status: 401, body: `bad ${KEY}` } }));
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes(KEY));
});

test('chat sends OpenAI-style messages and reads the answer', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = fakeFetch({ 'https://api.x.ai/v1/chat/completions': { body: { choices: [{ message: { content: 'hi' } }], usage: { total_tokens: 3 } } } }, calls);
  const result = await chat(apiProviderById('xai')!, { key: KEY }, 'grok-4.7', [{ role: 'user', content: 'hello' }], { fetch });
  assert.equal(result.text, 'hi');
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.model, 'grok-4.7');
  assert.equal(body.messages[0].content, 'hello');
});

// ---- Model cache ----

test('model lists are cached on disk and expire', () => {
  const dataDir = temp();
  saveModels(dataDir, 'nvidia', ['a', 'b'], new Date('2026-01-01T00:00:00Z'));
  assert.deepEqual(cachedModels(dataDir, 'nvidia', new Date('2026-01-01T01:00:00Z'))?.models, ['a', 'b']);
  assert.equal(cachedModels(dataDir, 'nvidia', new Date('2026-01-03T00:00:00Z')), undefined);
});

// ---- Commands ----

test('`acp keys add` and friends are one word with a second word', () => {
  assert.deepEqual(resolveCommand(['keys']), { command: 'keys:list', args: [] });
  assert.deepEqual(resolveCommand(['keys', 'add', 'xai']), { command: 'keys:add', args: ['xai'] });
  assert.deepEqual(resolveCommand(['keys', 'remove', 'xai']), { command: 'keys:remove', args: ['xai'] });
  assert.deepEqual(resolveCommand(['keys', 'test']), { command: 'keys:test', args: [] });
  assert.deepEqual(resolveCommand(['models', '--refresh']), { command: 'models:list', args: ['--refresh'] });
});

test('acp keys add reads the key without echoing it, saves and tests it', async () => {
  const dataDir = temp();
  const store = memoryStore();
  const fetch = fakeFetch({ 'https://api.moonshot.ai/v1/models': { body: { data: [{ id: 'kimi-k3' }] } } });
  const result = await runKeysCommand('keys:add', ['moonshot'], { dataDir }, { store, fetch, readSecret: async () => KEY, now: () => new Date() });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(!result.output.includes(KEY));
  assert.match(result.output, /1 model/);
  assert.equal(await store.read('MOONSHOT_API_KEY'), KEY);

  const list = await runKeysCommand('keys:list', [], { dataDir }, { store, fetch, readSecret: async () => '', now: () => new Date() });
  assert.match(list.output, /moonshot/);
  assert.ok(!list.output.includes(KEY));

  const models = await runKeysCommand('models:list', [], { dataDir }, { store, fetch: fakeFetch({}), readSecret: async () => '', now: () => new Date() });
  assert.match(models.output, /moonshot\/kimi-k3/, 'served from the cache');

  const removed = await runKeysCommand('keys:remove', ['moonshot'], { dataDir }, { store, fetch, readSecret: async () => '', now: () => new Date() });
  assert.equal(removed.exitCode, 0);
  assert.equal(await store.read('MOONSHOT_API_KEY'), undefined);
});

test('acp keys add refuses an unknown provider and an empty key', async () => {
  const deps = { store: memoryStore(), fetch: fakeFetch({}), readSecret: async () => '', now: () => new Date() };
  assert.equal((await runKeysCommand('keys:add', ['nobody'], { dataDir: temp() }, deps)).exitCode, 1);
  assert.match((await runKeysCommand('keys:add', ['xai'], { dataDir: temp() }, deps)).output, /No key/);
});

// ---- Using the models ----

test('OpenCode gets the provider as inline settings and the key only in its environment', async () => {
  const store = memoryStore({ NVIDIA_API_KEY: KEY });
  const launch = await opencodeLaunch('acp-nvidia/moonshotai/kimi-k3', store);
  assert.ok(launch);
  assert.equal(launch.env.NVIDIA_API_KEY, KEY);
  const config = launch.env.OPENCODE_CONFIG_CONTENT;
  assert.ok(!config.includes(KEY), 'the settings refer to the variable, not the key');
  const parsed = JSON.parse(config);
  const provider = parsed.provider['acp-nvidia'];
  assert.equal(provider.options.baseURL, 'https://integrate.api.nvidia.com/v1');
  assert.equal(provider.options.apiKey, '{env:NVIDIA_API_KEY}');
  assert.ok(provider.models['moonshotai/kimi-k3']);
  assert.equal(await opencodeLaunch('opencode/free-model', store), undefined, 'other models are left alone');
  await assert.rejects(opencodeLaunch('acp-xai/grok-4.7', store), /acp keys add xai/);
});

test('routing picks an API-key model listed in a tier when its key is saved', () => {
  const config: RoutingConfig = { ...DEFAULT_ROUTING, models: [{ agent: 'api', model: 'nvidia/meta/llama-4', tier: 'small' }] };
  const size = { size: 'S' as const, score: 0, reasons: [] };
  const choice = chooseModel({ size, config, available: { api: true }, usage: unknownUsage, apiProblem: () => undefined });
  assert.equal(choice.agent, 'api');
  assert.equal(choice.model, 'nvidia/meta/llama-4');
  assert.throws(() => chooseModel({ size, config, available: { api: true }, usage: unknownUsage, apiProblem: () => 'no key saved for nvidia' }), /no key saved for nvidia/);
  // An edit goes through OpenCode, so it needs OpenCode ready.
  assert.throws(() => chooseModel({ size, config, available: { api: true }, usage: unknownUsage, apiProblem: () => undefined, mode: 'edit' }), /OpenCode/);
  assert.equal(chooseModel({ size, config, available: { api: true, opencode: true }, usage: unknownUsage, apiProblem: () => undefined, mode: 'edit' }).agent, 'api');
});
