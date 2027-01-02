import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentInfo } from '../src/app/contracts.js';
import { afterQueue, agentForNewThread, agentState, groupModels, modelFor } from '../src/app/agent-state.js';
import { localModels, markLocal, openCodeConfig } from '../src/app/local-models.js';
import type { CommandRunner } from '../src/providers/detect.js';
import { agentById } from '../src/providers/registry.js';

const agent = (change: Partial<AgentInfo>): AgentInfo => ({
  id: 'x', name: 'Agent X', readiness: 'ready', installed: true, version: null, signedIn: true, detail: 'Signed in', models: null, canStartThreads: true,
  threadModes: ['ask', 'edit'], notYetTried: false, next: null, install: 'npm install -g x', connectCommand: 'acp connect x', signInHere: false, usage: { remainingPercent: null, windows: [] }, ...change,
});

// ---- Why an agent can or cannot be picked ----

test('a ready agent can be picked', () => {
  assert.deepEqual(agentState(agent({})), { usable: true, label: 'Ready' });
});

test('an agent whose sign-in cannot be checked can be picked, and says so', () => {
  assert.deepEqual(agentState(agent({ readiness: 'unchecked', signedIn: null })), { usable: true, label: 'Sign-in not checked' });
});

test('an agent that cannot be picked gives the reason and the fix', () => {
  assert.deepEqual(agentState(agent({ readiness: 'not-installed', installed: false, canStartThreads: false })), { usable: false, label: 'Not installed', fix: 'Install it:', command: 'npm install -g x' });
  assert.deepEqual(agentState(agent({ canStartThreads: false, threadModes: [] })), { usable: false, label: 'Single runs only', fix: 'Threads do not work with this agent yet. Use it from your terminal:', command: 'acp run x' });
  // Found, but refused, such as an unsafe path on Windows: the reason is in the detail.
  assert.deepEqual(agentState(agent({ readiness: 'unchecked', signedIn: null, canStartThreads: false, detail: 'its path is unsafe' })), { usable: false, label: 'Cannot be started', fix: 'its path is unsafe' });
});

test('a signed-out agent can be picked, and says it needs a sign-in to work', () => {
  const out = agent({ readiness: 'signed-out', signedIn: false, canStartThreads: false });
  assert.deepEqual(agentState(out), { usable: true, signIn: true, label: 'Not signed in' });
  assert.equal(agentState({ ...out, threadModes: [] }).usable, false, 'signing in would not help');
  assert.equal(agentState({ ...out, threadModes: ['edit'] }, 'ask').usable, false);
});

test('an agent with no read-only mode cannot take over a read-only thread', () => {
  const editOnly = agent({ threadModes: ['edit'] });
  assert.equal(agentState(editOnly, 'edit').usable, true);
  const refused = agentState(editOnly, 'ask');
  assert.equal(refused.usable, false);
  assert.equal(refused.label, 'Edits only');
  assert.match(refused.fix!, /read-only.*new thread/i);
  // In a new thread the person can still choose, so the fix is theirs to make.
  assert.match(agentState(editOnly, 'ask', true).fix!, /switch to .*can edit/i);
});

test('a new thread never gets an agent that would turn read-only into editing', () => {
  const editOnly = agent({ id: 'edits', threadModes: ['edit'] });
  const both = agent({ id: 'both' });
  const out = agent({ id: 'out', readiness: 'signed-out', canStartThreads: false });
  const pick = (agents: AgentInfo[], wanted: string | null, mode: 'ask' | 'edit') => agentForNewThread(agents, wanted, mode)?.id;
  assert.equal(pick([editOnly, both], null, 'ask'), 'both');
  assert.equal(pick([editOnly, both], 'edits', 'ask'), 'both', 'the remembered agent does not change the mode');
  assert.equal(pick([editOnly, both], 'edits', 'edit'), 'edits');
  assert.equal(pick([out, editOnly, both], 'out', 'edit'), 'out', 'the person\'s choice stands; acp asks for the sign-in when it is used');
  assert.equal(pick([out, editOnly, both], null, 'edit'), 'edits', 'without a choice, one that is signed in');
  assert.equal(pick([out], null, 'edit'), 'out');
  assert.equal(pick([editOnly], 'edits', 'ask'), undefined, 'none, rather than one that may edit');
});

test('a message behind the queue gets the agent and model the messages before it leave', () => {
  const thread = { agent: 'opencode', model: 'free/one' };
  assert.deepEqual(afterQueue(thread, []), thread);
  assert.deepEqual(afterQueue(thread, [{ agent: 'opencode', model: 'free/two' }, { agent: 'opencode', model: null }]), { agent: 'opencode', model: 'free/two' });
  // Another agent starts from its own default.
  assert.deepEqual(afterQueue(thread, [{ agent: 'codex', model: null }]), { agent: 'codex', model: null });
  assert.deepEqual(afterQueue(thread, [{ agent: 'codex', model: 'gpt-x' }, { agent: 'opencode', model: null }]), { agent: 'opencode', model: null });
});

// ---- Models ----

test('models are grouped as local, free and the rest, and searched by any part of the name', () => {
  const models = [{ id: 'zai/glm-5.4', free: false }, { id: 'opencode/big-pickle', free: true }, { id: 'ollama/llama3.1', free: true, local: true }];
  assert.deepEqual(groupModels(models, '').map(group => [group.title, group.models.map(model => model.id)]), [
    ['On this computer', ['ollama/llama3.1']], ['Free', ['opencode/big-pickle']], ['Other models', ['zai/glm-5.4']],
  ]);
  assert.deepEqual(groupModels(models, ' PICKLE ').map(group => group.title), ['Free']);
  assert.deepEqual(groupModels(models, 'none'), []);
});

test('a picked model is used only for the agent it was picked for', () => {
  const picked = { agent: 'claude', model: 'opus' };
  assert.equal(modelFor(picked, 'claude'), 'opus');
  // Removing a queued message can send the next one to another agent than the page showed.
  assert.equal(modelFor(picked, 'codex'), null);
  assert.equal(modelFor(null, 'codex'), null);
});

test('only an address on this computer makes an OpenCode model local; Ollama cloud models are neither local nor free', () => {
  const entry = (id: string, url: string) => `${id}\n${JSON.stringify({ id, api: { url }, cost: { input: 0, output: 0 } }, null, 2)}\n`;
  const models = agentById('opencode')!.parseModels!([
    entry('ollama/llama3.1:8b', ''), entry('ollama/near', 'http://localhost:11434/v1'), entry('ollama/far', 'https://models.example.net/v1'), entry('ollama/gpt-oss:120b-cloud', ''), entry('ollama/kimi-k2:cloud', ''),
    entry('mine/qwen', 'http://127.0.0.1:8080/v1'), entry('opencode/big-pickle', 'https://opencode.ai/v1'), entry('far/x', 'https://localhost.example.com/v1'),
  ].join(''));
  assert.deepEqual(models, [
    { id: 'ollama/llama3.1:8b', free: true }, { id: 'ollama/near', free: true, local: true }, { id: 'ollama/far', free: true, local: false }, { id: 'ollama/gpt-oss:120b-cloud', free: false }, { id: 'ollama/kimi-k2:cloud', free: false },
    { id: 'mine/qwen', free: true, local: true }, { id: 'opencode/big-pickle', free: true }, { id: 'far/x', free: true },
  ]);
});

test('a model with no address is local only when the Ollama on this computer has it', () => {
  // OpenCode leaves the address empty for a provider from its settings, wherever that is.
  const models = [{ id: 'ollama/llama3.1:8b', free: true }, { id: 'ollama/qwen', free: true }, { id: 'ollama/other', free: true }, { id: 'ollama/far', free: true, local: false }, { id: 'mine/llama3.1:8b', free: true }];
  const local = (names: string[]) => markLocal(models, names).filter(model => model.local).map(model => model.id);
  // Ollama adds ":latest" to a name given without a version.
  assert.deepEqual(local(['llama3.1:8b', 'qwen:latest', 'far']), ['ollama/llama3.1:8b', 'ollama/qwen']);
  assert.deepEqual(local([]), []);
});

// ---- Ollama ----

const installed: CommandRunner = async binary => ({ code: 0, stdout: `${binary} 0.33.3`, stderr: '', missing: false });
const absent: CommandRunner = async () => ({ code: null, stdout: '', stderr: '', missing: true });
const serving = (...names: string[]) => (async () => new Response(JSON.stringify({ models: names.map(name => ({ name })) }))) as typeof fetch;
const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;

test('Ollama is reported as missing, stopped, or running with its local models', async () => {
  let asked = false;
  assert.deepEqual(await localModels(absent, (async () => { asked = true; throw new Error(); }) as typeof fetch), { ollama: 'not-installed', models: [], openCodeConfig: null });
  assert.equal(asked, false, 'nothing is asked of a program that is not there');
  assert.deepEqual(await localModels(installed, down), { ollama: 'stopped', models: [], openCodeConfig: null });
  const running = await localModels(installed, serving('llama3.1:8b', 'gpt-oss:120b-cloud'));
  assert.equal(running.ollama, 'running');
  assert.deepEqual(running.models, ['llama3.1:8b'], 'a cloud model does not run here');
  assert.deepEqual(JSON.parse(running.openCodeConfig!), JSON.parse(openCodeConfig(['llama3.1:8b'])));
});

test('an answer that is not Ollama\'s counts as stopped', async () => {
  for (const reply of ['nonsense', '{"models":"no"}', 'null']) {
    assert.equal((await localModels(installed, (async () => new Response(reply)) as typeof fetch)).ollama, 'stopped', reply);
  }
});

test('the OpenCode settings name each model and the address on this computer', () => {
  assert.deepEqual(JSON.parse(openCodeConfig(['a:1', 'b'])), {
    $schema: 'https://opencode.ai/config.json',
    provider: { ollama: { npm: '@ai-sdk/openai-compatible', name: 'Ollama', options: { baseURL: 'http://localhost:11434/v1' }, models: { 'a:1': {}, b: {} } } },
  });
});
