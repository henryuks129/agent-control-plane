import test from 'node:test';
import assert from 'node:assert/strict';
import { groupModels, modelName, startingModel } from '../src/app/agent-state.js';
import type { AgentInfo } from '../src/app/contracts.js';
import { agentStatus, type CommandRunner } from '../src/providers/detect.js';
import { agentById } from '../src/providers/registry.js';
import type { RpcSession } from '../src/usage/probes.js';

const signedIn: CommandRunner = async (_binary, args) => ({
  code: 0, stderr: '', missing: false,
  stdout: args.includes('--version') ? '2.1.358' : args[0] === 'auth' ? '{"loggedIn":true}' : 'Logged in using ChatGPT',
});

/** An agent that answers with these messages, as far as they go, then says nothing more. */
const answering = (...messages: Array<Record<string, unknown>>): RpcSession => async (_binary, _args, _requests, done) => {
  for (const message of messages) if (done(message)) return messages;
  throw new Error('did not answer');
};

const claudeModels = [
  { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.6 · For complex work', resolvedModel: 'claude-opus-5-6' },
  { value: 'opus', displayName: 'Opus 5.6', description: 'For complex work', resolvedModel: 'claude-opus-5-6' },
  { value: 'haiku', displayName: 'Haiku 5.5', description: 'Fastest', resolvedModel: 'claude-haiku-5-5' },
];
const claudeList = { type: 'control_response', response: { request_id: 'models', subtype: 'success', response: { account: { email: 'person@example.com' }, models: claudeModels } } };
const claudeNow = (model: string) => ({ type: 'control_response', response: { request_id: 'settings', subtype: 'success', response: { effective: { env: { KEY: 'private' } }, applied: { model } } } });
const codexList = { id: 2, result: { data: [
  { id: 'gpt-a', model: 'gpt-a', displayName: 'GPT-A', isDefault: true, hidden: false },
  { id: 'gpt-b', model: 'gpt-b', displayName: 'GPT-B', isDefault: false, hidden: false },
  { id: 'gpt-h', model: 'gpt-h', displayName: 'GPT-H', isDefault: false, hidden: true },
] } };
const codexNow = (config: object) => ({ id: 3, result: { config } });

const modelsOf = async (id: string, rpc: RpcSession) => (await agentStatus(agentById(id)!, signedIn, rpc)).models;

test('Claude Code lists its models by name, once each, and marks the one it uses now', async () => {
  assert.deepEqual(await modelsOf('claude', answering(claudeList, claudeNow('claude-haiku-5-5'))), [
    { id: 'claude-opus-5-6', name: 'Opus 5.6', free: false },
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5', free: false, current: true },
  ]);
});

test('nothing but the models is kept from what Claude Code answers', async () => {
  const status = await agentStatus(agentById('claude')!, signedIn, answering(claudeList, claudeNow('claude-opus-5-6')));
  assert.doesNotMatch(JSON.stringify(status), /person@example|private/);
});

test('a model Claude Code uses but does not list is added, so it can be seen and kept', async () => {
  const models = await modelsOf('claude', answering(claudeList, claudeNow('claude-older')));
  assert.deepEqual(models?.find(model => model.current), { id: 'claude-older', free: false, current: true });
});

test('a Claude Code that lists models but cannot say which it uses still gives its list', async () => {
  const models = await modelsOf('claude', answering(claudeList));
  assert.deepEqual(models?.map(model => [model.id, model.current ?? false]), [['claude-opus-5-6', true], ['claude-haiku-5-5', false]]);
});

test('Codex lists the models it shows, and marks the one from its settings', async () => {
  assert.deepEqual(await modelsOf('codex', answering(codexList, codexNow({ model: 'gpt-b' }))), [
    { id: 'gpt-a', name: 'GPT-A', free: false }, { id: 'gpt-b', name: 'GPT-B', free: false, current: true },
  ]);
});

test('a model in the Codex settings that the account cannot use gives way to the one Codex suggests', async () => {
  const models = await modelsOf('codex', answering(codexList, codexNow({ model: 'gpt-gone' })));
  assert.deepEqual(models?.filter(model => model.current).map(model => model.id), ['gpt-a']);
});

test('a model from another provider in the Codex settings is kept: Codex lists only its own', async () => {
  const models = await modelsOf('codex', answering(codexList, codexNow({ model: 'my-model', model_provider: 'mine' })));
  assert.deepEqual(models?.find(model => model.current), { id: 'my-model', free: false, current: true });
});

test('an agent that does not answer has an unknown list, and is still ready', async () => {
  const status = await agentStatus(agentById('codex')!, signedIn, async () => { throw new Error('stopped'); });
  assert.equal(status.models, undefined);
  assert.equal(status.ready, true);
});

test('a signed-out agent is not asked for its models', async () => {
  let asked = false;
  const out: CommandRunner = async (_binary, args) => ({ code: 0, stdout: args.includes('--version') ? '1.0.0' : 'Not logged in', stderr: '', missing: false });
  const status = await agentStatus(agentById('codex')!, out, async () => { asked = true; return []; });
  assert.equal(asked, false);
  assert.equal(status.ready, false);
});

// ---- Which model a thread starts with ----

const models = [{ id: 'claude-opus-5-6', name: 'Opus 5.6', free: false }, { id: 'claude-haiku-5-5', name: 'Haiku 5.5', free: false, current: true }];
const agent = (change: Partial<AgentInfo>) => ({ models, ...change }) as AgentInfo;

test('a thread starts with the last model picked for the agent, or else the one the agent uses now', () => {
  assert.equal(startingModel(agent({}), 'claude-opus-5-6'), 'claude-opus-5-6');
  assert.equal(startingModel(agent({}), null), 'claude-haiku-5-5');
  assert.equal(startingModel(agent({}), 'claude-gone'), 'claude-haiku-5-5', 'a model no longer listed gives way');
  assert.equal(startingModel(agent({ models: null }), 'typed-name'), 'typed-name', 'without a list the typed name is kept');
  assert.equal(startingModel(agent({ models: null }), null), null);
});

test('the model in use is listed first, so it is seen without scrolling', () => {
  assert.deepEqual(groupModels(models, '')[0].models.map(model => model.id), ['claude-haiku-5-5', 'claude-opus-5-6']);
});

test('models are shown by name and found by it, however it is typed', () => {
  assert.equal(modelName(agent({}), 'claude-opus-5-6'), 'Opus 5.6');
  assert.equal(modelName(agent({}), 'other'), 'other');
  for (const typed of ['opus 5.6', 'Opus5.6', 'opus-5-6', 'claude-opus']) {
    assert.deepEqual(groupModels(models, typed).flatMap(group => group.models.map(model => model.id)), ['claude-opus-5-6'], typed);
  }
});
