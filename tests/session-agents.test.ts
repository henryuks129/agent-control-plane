import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../src/providers/detect.js';
import { openProgram, type ProgramOpener } from '../src/providers/open.js';
import type { AgentId, RunMode } from '../src/providers/registry.js';
import { canConverse, conversationFor, notYetTried, SESSION_AGENTS } from '../src/sessions/adapters.js';

// What each agent that speaks the protocol is started with, and the mode it
// must be in when the request arrives. The commands and modes are the ones
// its maker documents (ADR-0011); a fake agent stands in for the real one.
const FAKE = fileURLToPath(new URL('./fixtures/protocol-agent.js', import.meta.url));

interface Expected { start: string[]; offers: string; ask?: string; edit: string }
const PROTOCOL_AGENTS: Partial<Record<AgentId, Expected>> = {
  opencode: { start: ['opencode', 'acp'], offers: 'build,plan', ask: 'plan', edit: 'build' },
  gemini: { start: ['gemini', '--acp'], offers: 'default,autoEdit,yolo,plan', ask: 'plan', edit: 'autoEdit' },
  qwen: { start: ['qwen', '--acp'], offers: 'default,acceptEdits,auto,dontAsk,yolo', edit: 'acceptEdits' },
  // These two are left in the mode they start in, which asks first.
  copilot: { start: ['copilot', '--acp', '--stdio'], offers: 'first,other', edit: 'first' },
  grok: { start: ['grok', 'agent', 'stdio'], offers: 'default,plan,ask', edit: 'default' },
  cline: { start: ['cline', '--acp'], offers: 'act,plan', ask: 'plan', edit: 'act' },
  goose: { start: ['goose', 'acp'], offers: 'auto,approve,smart_approve', edit: 'approve' },
  kilo: { start: ['kilo', 'acp'], offers: 'code,plan,ask', ask: 'ask', edit: 'code' },
  kimi: { start: ['kimi', 'acp'], offers: 'auto,default,plan,yolo', ask: 'plan', edit: 'default' },
  vibe: { start: ['vibe-acp'], offers: 'ask,accept-edits,auto-approve', edit: 'accept-edits' },
};

async function turn(id: AgentId, mode: RunMode, offers: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-session-agent-')));
  const stateFile = path.join(dir, 'state.json');
  const started: string[][] = [];
  const open: ProgramOpener = (binary, args, options) => { started.push([binary, ...args]); return openProgram(process.execPath, [FAKE, 'normal', stateFile, offers], options); };
  const result = await conversationFor(id).turn({ mode, cwd: dir, prompt: 'the request', minutes: 1, onEvent: () => {}, onSpawn: () => {} }, { run: runCommand, open });
  const { log } = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { log: Array<{ prompt?: string; mode?: string }> };
  return { result, started, sent: log.filter(entry => entry.prompt !== undefined).map(entry => entry.mode) };
}

describe('agents in sessions', { concurrency: 4 }, () => {
  test('every agent a session may use is covered here', () => {
    assert.deepEqual([...SESSION_AGENTS].sort(), ['claude', 'codex', ...Object.keys(PROTOCOL_AGENTS)].sort());
  });

  for (const [id, expected] of Object.entries(PROTOCOL_AGENTS) as Array<[AgentId, Expected]>) {
    for (const mode of ['ask', 'edit'] as const) {
      if (!expected[mode]) {
        test(`${id} is never offered "${mode}"`, () => assert.equal(canConverse(id, mode), false));
        continue;
      }
      test(`${id} gets an "${mode}" request in its "${expected[mode]}" mode`, async () => {
        assert.equal(canConverse(id, mode), true);
        const { result, started, sent } = await turn(id, mode, expected.offers);
        assert.equal(result.status, 'done', result.reason);
        assert.deepEqual(started, [expected.start], 'the request is never an argument');
        assert.deepEqual(sent, [expected[mode]]);
      });
    }
  }

  test('an agent that stops offering its mode gets no request', async () => {
    const { result, sent } = await turn('gemini', 'ask', 'default,autoEdit');
    assert.match(result.reason!, /could not be put in its "plan" mode/);
    assert.deepEqual(sent, []);
  });

  test('agents nobody has finished a real turn with here are marked', () => {
    assert.deepEqual(SESSION_AGENTS.filter(id => !notYetTried(id)).sort(), ['claude', 'codex', 'kilo', 'opencode']);
    assert.equal(notYetTried('amp'), false, 'it has no sessions to try');
  });
});
