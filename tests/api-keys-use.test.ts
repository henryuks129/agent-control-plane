// Using API-key models: the key reaches a program only through its
// environment, a question is answered by acp's own runner, an edit goes
// through OpenCode, and the web app's API never hands a key back.
// Every HTTP call is mocked; no real key is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { KeyStore } from '../src/keys/store.js';
import type { FetchLike } from '../src/keys/client.js';
import { answerQuestion } from '../src/keys/run.js';
import { commandRunner, type CommandResult, type CommandRunner } from '../src/providers/detect.js';
import { runAgentsCommand } from '../src/providers/cli.js';
import { createAppApi } from '../src/app/api.js';
import type { ApiModelsResponse, KeysResponse } from '../src/app/contracts.js';
import { startSession, type SessionDeps } from '../src/sessions/service.js';
import { readEvents, runTurn } from '../src/sessions/worker.js';

const KEY = 'sk-test-0123456789abcdefTESTKEY';

function tempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-keys-use-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(root, 'notes.md'), 'The answer is forty-two.\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, worktreeDir: path.join(root, 'worktrees'), dataDir: path.join(root, '.data') };
}

function memoryStore(values: Record<string, string> = {}) {
  const saved = new Map(Object.entries(values));
  return new KeyStore({
    backends: [{
      name: 'keychain',
      async get(name) { return saved.get(name); },
      async set(name, value) { saved.set(name, value); },
      async remove(name) { return saved.delete(name); },
    }],
    env: {},
  });
}

/** What a run printed live to the terminal, which the returned summary does not hold. */
async function printed<T>(work: () => Promise<T>): Promise<{ result: T; text: string }> {
  let text = '';
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const capture = (chunk: string | Uint8Array) => { text += String(chunk); return true; };
  process.stdout.write = capture as typeof process.stdout.write;
  process.stderr.write = capture as typeof process.stderr.write;
  try { return { result: await work(), text }; } finally { process.stdout.write = out; process.stderr.write = err; }
}

function fakeFetch(routes: Record<string, { status?: number; body: unknown }>, calls: Array<{ url: string; init?: RequestInit }> = []): FetchLike {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    const match = Object.keys(routes).sort((a, b) => b.length - a.length).find(prefix => String(url).startsWith(prefix));
    if (!match) return new Response('not found', { status: 404 });
    const { status = 200, body } = routes[match];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
}

const ok = (stdout = '', code: number | null = 0): CommandResult => ({ code, stdout, stderr: '', missing: false });
const missing: CommandResult = { code: null, stdout: '', stderr: '', missing: true };

interface Call { binary: string; args: string[]; input?: string; env?: Record<string, string> }

/** OpenCode installed with its free models; nothing else. Records each turn with its environment. */
function fakeOpencode(version = '1.19.6') {
  const calls: Call[] = [];
  const run: CommandRunner = async (binary, args, opts = {}) => {
    const key = `${binary} ${args.join(' ')}`;
    if (key === 'opencode --version') return ok(version);
    if (key === 'opencode auth list') return ok('0 credentials\n');
    if (key === 'opencode models --verbose') return ok('opencode/free-one\n{\n  "cost": { "input": 0, "output": 0 }\n}\n');
    if (binary !== 'opencode' || key.endsWith('--version')) return missing;
    calls.push({ binary, args, input: opts.input, env: opts.env });
    const all = [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } }),
      // A careless tool could print the key it was given; acp must not keep it.
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', text: `Done. authorization: "${Object.values(opts.env ?? {}).filter(value => !value.startsWith('{')).join(' ')}"` } }),
    ].join('\n') + '\n';
    opts.onStdout?.(all);
    return ok(all);
  };
  return { run, calls };
}

/** Every file under a folder, as one string, to look for a key that should not be there. */
function everything(folder: string): string {
  if (!fs.existsSync(folder)) return '';
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

const MOONSHOT_CHAT = 'https://api.moonshot.ai/v1/chat/completions';

// ---- The key reaches a program only through its environment ----

test('the command runner adds the given variables to the program\'s environment', async () => {
  const run = commandRunner();
  const result = await run(process.execPath, ['-e', 'process.stdout.write(process.env.ACP_TEST_VALUE ?? "none")'], { env: { ACP_TEST_VALUE: 'given' } });
  assert.equal(result.stdout, 'given');
  assert.equal(process.env.ACP_TEST_VALUE, undefined, 'acp\'s own environment is not changed');
});

// ---- Questions: acp's own runner ----

test('a question is answered by acp\'s own runner, with memory and the named files', async () => {
  const project = tempProject();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = fakeFetch({ [MOONSHOT_CHAT]: { body: { choices: [{ message: { content: 'Forty-two.' } }] } } }, calls);
  const answer = await answerQuestion({ root: project.root, dataDir: project.dataDir, model: 'moonshot/kimi-k3', request: 'What is the answer?', files: ['notes.md'] }, { store: memoryStore({ MOONSHOT_API_KEY: KEY }), fetch });
  assert.equal(answer.text, 'Forty-two.');
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.model, 'kimi-k3');
  const sent = body.messages.map((message: { content: string }) => message.content).join('\n');
  assert.match(sent, /What is the answer\?/);
  assert.match(sent, /forty-two/, 'the named file is sent');
  assert.ok(!sent.includes(KEY), 'the key is never in the prompt');
});

test('the runner refuses a file outside the project', async () => {
  const project = tempProject();
  await assert.rejects(
    answerQuestion({ root: project.root, dataDir: project.dataDir, model: 'moonshot/kimi-k3', request: 'q', files: ['../outside.txt'] }, { store: memoryStore({ MOONSHOT_API_KEY: KEY }), fetch: fakeFetch({}) }),
    /outside the project/,
  );
});

test('acp run api answers a question without starting any program', async () => {
  const project = tempProject();
  const { run, calls } = fakeOpencode();
  const fetch = fakeFetch({ [MOONSHOT_CHAT]: { body: { choices: [{ message: { content: 'Four.' } }] } } });
  const result = await runAgentsCommand('agents:run', ['api', '--model', 'moonshot/kimi-k3', 'What is 2+2?'], project, { run, keys: memoryStore({ MOONSHOT_API_KEY: KEY }), fetch });
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.output, /Four\./);
  assert.equal(calls.length, 0);
  assert.ok(!result.output.includes(KEY));
});

test('acp run api with a missing key says how to add it', async () => {
  const project = tempProject();
  const result = await runAgentsCommand('agents:run', ['api', '--model', 'xai/grok-4.7', 'hi'], project, { run: fakeOpencode().run, keys: memoryStore(), fetch: fakeFetch({}) });
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /acp keys add xai/);
});

// ---- Edits and sessions: OpenCode, with the key in its environment ----

test('acp run api --edit goes through OpenCode with the key only in its environment', async () => {
  const project = tempProject();
  const { run, calls } = fakeOpencode();
  const { result, text } = await printed(() => runAgentsCommand('agents:run', ['api', '--edit', '--model', 'moonshot/kimi-k3', 'Add a line'], project, { run, keys: memoryStore({ MOONSHOT_API_KEY: KEY }), fetch: fakeFetch({}) }));
  assert.equal(result.exitCode, 0, result.output);
  assert.match(text, /step_start/, 'the agent\'s progress is shown live');
  assert.ok(!text.includes(KEY), 'a key the tool printed is removed from the live output');
  const turn = calls.find(call => call.args[0] === 'run')!;
  assert.ok(turn.args.includes('acp-moonshot/kimi-k3'));
  assert.ok(!turn.args.some(arg => arg.includes(KEY)), 'never an argument');
  assert.ok(!turn.input?.includes(KEY), 'never in the prompt');
  assert.equal(turn.env?.MOONSHOT_API_KEY, KEY);
  assert.ok(!turn.env?.OPENCODE_CONFIG_CONTENT?.includes(KEY));
  assert.ok(!result.output.includes(KEY), 'a key the tool printed is removed from the output');
});

test('an OpenCode session on an API-key model gets the key in its environment and stores it nowhere', async () => {
  const project = tempProject();
  const { run, calls } = fakeOpencode();
  const alive = new Set<number>();
  const deps: SessionDeps = { run, startWorker: () => { alive.add(1); return 1; }, stopProcess: () => {}, isAlive: pid => alive.has(pid), pollMs: 1, stopGraceMs: 20 };
  const store = memoryStore({ MOONSHOT_API_KEY: KEY });
  const session = await startSession(project, { agent: 'opencode', model: 'acp-moonshot/kimi-k3', request: 'Add a line', mode: 'edit' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run, keys: store });
  const turn = calls.find(call => call.args[0] === 'run')!;
  assert.equal(turn.env?.MOONSHOT_API_KEY, KEY);
  assert.ok(turn.env?.OPENCODE_CONFIG_CONTENT);
  assert.ok(!everything(project.dataDir).includes(KEY), 'not in the session store, logs or checkpoint');
  const message = readEvents(project.dataDir, session.id, 0).find(event => event.kind === 'message');
  assert.match(message?.text ?? '', /^Done\. authorization: .*redacted/, 'still read as the agent\'s message, with the key removed');
});

// ---- The web app's API ----

async function withApp(project: ReturnType<typeof tempProject>, keys: { store: KeyStore; fetch: FetchLike }, use: (base: string) => Promise<void>) {
  const deps: SessionDeps = { run: fakeOpencode().run, startWorker: () => 1, stopProcess: () => {}, isAlive: () => false };
  const api = createAppApi({ root: project.root, worktreeDir: project.worktreeDir, dataDir: project.dataDir, version: '9.9.9' }, deps, new Set(), undefined, keys);
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (!(await api(request, response, url))) { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { await use(base); } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

const post = (base: string, url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('the Settings API saves and tests a key, lists models, and never sends a key back', async () => {
  const project = tempProject();
  const store = memoryStore();
  const fetchFake = fakeFetch({ 'https://api.moonshot.ai/v1/models': { body: { data: [{ id: 'kimi-k3' }] } } });
  await withApp(project, { store, fetch: fetchFake }, async base => {
    const before = await (await fetch(`${base}/api/app/keys`)).json() as KeysResponse;
    assert.equal(before.providers.find(entry => entry.id === 'moonshot')?.source, null);

    const saved = await post(base, '/api/app/keys/moonshot', { key: KEY });
    const savedText = await saved.text();
    assert.equal(saved.status, 200, savedText);
    assert.ok(!savedText.includes(KEY));
    assert.match(savedText, /kimi-k3/);
    assert.equal(await store.read('MOONSHOT_API_KEY'), KEY);

    const listText = await (await fetch(`${base}/api/app/keys`)).text();
    assert.ok(!listText.includes(KEY));
    assert.equal((JSON.parse(listText) as KeysResponse).providers.find(entry => entry.id === 'moonshot')?.source, 'keychain');

    const models = await (await fetch(`${base}/api/app/models`)).json() as ApiModelsResponse;
    assert.deepEqual(models.models.find(model => model.provider === 'moonshot'), { provider: 'moonshot', id: 'kimi-k3', name: 'moonshot/kimi-k3', opencode: 'acp-moonshot/kimi-k3' });

    assert.equal((await post(base, '/api/app/keys/moonshot', { key: KEY }, { origin: 'https://evil.example' })).status, 403, 'only acp\'s own pages may save a key');
    assert.equal((await post(base, '/api/app/keys/nobody', { key: KEY })).status, 404);
    assert.equal((await post(base, '/api/app/keys/moonshot', { key: 'has space' })).status, 400);

    assert.equal((await post(base, '/api/app/keys/moonshot/remove', {})).status, 200);
    assert.equal(await store.read('MOONSHOT_API_KEY'), undefined);
  });
  assert.ok(!everything(project.dataDir).includes(KEY), 'the key is not written to acp\'s data folder');
});

test('OpenCode 2 gets --standalone after the subcommand, in runs and in sessions', async () => {
  const project = tempProject();
  const fake = fakeOpencode('2.0.1');
  const result = await runAgentsCommand('agents:run', ['api', '--edit', '--model', 'moonshot/kimi-k3', 'Add a line'], project, { run: fake.run, keys: memoryStore({ MOONSHOT_API_KEY: KEY }), fetch: fakeFetch({}) });
  assert.equal(result.exitCode, 0, result.output);
  const deps: SessionDeps = { run: fake.run, startWorker: () => 1, stopProcess: () => {}, isAlive: () => true, pollMs: 1, stopGraceMs: 20 };
  const session = await startSession(project, { agent: 'opencode', model: 'acp-moonshot/kimi-k3', request: 'Add a line', mode: 'edit' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run: fake.run, keys: memoryStore({ MOONSHOT_API_KEY: KEY }) });
  const turns = fake.calls.filter(call => call.env?.MOONSHOT_API_KEY);
  assert.equal(turns.length, 2);
  // Before 2.2 the flag is only read in some positions; right after `run` works on every 2.x.
  for (const turn of turns) assert.deepEqual(turn.args.slice(0, 2), ['run', '--standalone'], turn.args.join(' '));
});

test('a run stopped part way through printing the key returns none of it', async () => {
  const project = tempProject();
  const base = fakeOpencode();
  const run: CommandRunner = async (binary, args, opts = {}) => {
    if (binary !== 'opencode' || args[0] !== 'run') return base.run(binary, args, opts);
    const partial = `progress ${KEY.slice(0, 12)}`;
    opts.onStdout?.(partial);
    return { code: null, stdout: partial, stderr: 'Stopped after 1 ms.', missing: false, timedOut: true };
  };
  const { result, text } = await printed(() => runAgentsCommand('agents:run', ['api', '--edit', '--model', 'moonshot/kimi-k3', 'Add a line'], project, { run, keys: memoryStore({ MOONSHOT_API_KEY: KEY }), fetch: fakeFetch({}) }));
  assert.ok(!result.output.includes(KEY.slice(0, 12)), result.output);
  assert.match(text, /progress/, 'what came before the key is shown live');
  assert.ok(!text.includes(KEY.slice(0, 12)), 'the part of the key that came is not shown live');
});

test('a session turn stopped part way through printing the key stores none of it', async () => {
  const project = tempProject();
  const base = fakeOpencode();
  const run: CommandRunner = async (binary, args, opts = {}) => {
    if (binary !== 'opencode' || args[0] !== 'run') return base.run(binary, args, opts);
    const partial = `progress ${KEY.slice(0, 12)}`;
    opts.onStdout?.(partial);
    return { code: null, stdout: partial, stderr: 'Stopped after 1 ms.', missing: false, timedOut: true };
  };
  const deps: SessionDeps = { run, startWorker: () => 1, stopProcess: () => {}, isAlive: () => true, pollMs: 1, stopGraceMs: 20 };
  const session = await startSession(project, { agent: 'opencode', model: 'acp-moonshot/kimi-k3', request: 'Add a line', mode: 'edit' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run, keys: memoryStore({ MOONSHOT_API_KEY: KEY }) });
  const stored = everything(project.dataDir);
  assert.match(stored, /progress/);
  assert.ok(!stored.includes(KEY.slice(0, 12)), 'no part of the key in the log or events');
});
