import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS } from '../src/providers/registry.js';
import { sessionTurnArgs } from '../src/sessions/agents.js';

// A model name comes from the API and the command line. Placed after
// --model, a name that starts with "-" would be read as another flag.
const flags = ['--dangerously-skip-permissions', '-c', '--yolo', 'gpt-5 --yolo', 'name\nmore'];

test('a model name that could be read as a flag is refused for every agent', () => {
  for (const agent of AGENTS) {
    for (const model of flags) {
      assert.throws(() => agent.runArgs('ask', '/w', model, '/tmp/request'), /model name/i, `${agent.id} ${JSON.stringify(model)}`);
    }
  }
});

test('a model name that could be read as a flag is refused for session turns', () => {
  for (const model of flags) {
    assert.throws(() => sessionTurnArgs('codex', { mode: 'ask', cwd: '/w', agentSessionId: 't', firstTurn: false, model }), /model name/i);
    assert.throws(() => sessionTurnArgs('claude', { mode: 'ask', cwd: '/w', agentSessionId: 't', firstTurn: true, model }), /model name/i);
  }
});

test('real model names are kept', () => {
  for (const model of ['sonnet', 'gpt-5', 'claude-opus-5-5', 'openrouter/qwen/qwen3-coder:free', 'gemini-2.5-pro', 'ollama/llama3.1:8b', 'org@model+v2']) {
    assert.ok(AGENTS[0].runArgs('ask', '/w', model).includes(model), model);
  }
});

test('a session with a flag for a model name is refused before anything starts', async () => {
  const { startSession } = await import('../src/sessions/service.js');
  const deps = { run: async () => { throw new Error('should not run'); } } as any;
  await assert.rejects(startSession({ root: '/nowhere', worktreeDir: '/nowhere/w', dataDir: '/nowhere/d' }, { agent: 'codex', request: 'x', mode: 'ask', model: '--yolo' }, deps), /model name/i);
});
