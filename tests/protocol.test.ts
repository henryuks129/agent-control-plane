import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openProgram, type ProgramOpener } from '../src/providers/open.js';
import type { AgentLine } from '../src/sessions/agents.js';
import { runProtocolTurn, type ProtocolAgent, type ProtocolTurn } from '../src/sessions/protocol/turn.js';

const FAKE = fileURLToPath(new URL('./fixtures/protocol-agent.js', import.meta.url));
const agent: ProtocolAgent = { args: ['acp'], askMode: 'plan', editMode: 'build' };

function setup(scenario: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-protocol-')));
  const cwd = path.join(dir, 'work');
  const outside = path.join(dir, 'elsewhere');
  fs.mkdirSync(cwd); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello');
  fs.symlinkSync(outside, path.join(cwd, 'link'), 'junction');
  const stateFile = path.join(dir, 'state.json');
  const started: Array<{ binary: string; args: string[] }> = [];
  const pids: number[] = [];
  const open: ProgramOpener = (binary, args, options) => { started.push({ binary, args }); return openProgram(process.execPath, [FAKE, scenario, stateFile], options); };
  const run = async (turn: Partial<ProtocolTurn> = {}, limits = {}) => {
    const events: AgentLine[] = [];
    const outcome = await runProtocolTurn(agent, { name: 'Fake', binary: 'fake', cwd, mode: 'edit', prompt: 'do it', timeoutMs: 20_000, onEvent: event => events.push(event), onSpawn: pid => pids.push(pid), ...turn }, open, { startMs: 10_000, cancelMs: 100, exitMs: 200, lineBytes: 1_000_000, ...limits });
    return { outcome, events, text: events.flatMap(event => event.text ?? []), id: events.filter(event => event.sessionId).at(-1)?.sessionId };
  };
  const log = () => (JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { log: Array<Record<string, any>> }).log;
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  return { run, log, started, cwd, allGone: () => pids.length > 0 && pids.every(gone) };
}

// Each test starts real programs in a folder of its own, so they can overlap.
describe('a protocol turn', { concurrency: 4 }, () => {
test('a turn joins message pieces, names tools without their titles, and keeps thoughts out', async () => {
  const { run, started, log, allGone } = setup('normal');
  const { outcome, text, id } = await run();
  assert.deepEqual(outcome, { status: 'done' });
  assert.deepEqual(text, ['Hello.', '[Read] README.md', 'earlier: none']);
  assert.equal(id, 'conv-1');
  assert.deepEqual(started, [{ binary: 'fake', args: ['acp'] }], 'the request is never an argument');
  assert.deepEqual(log()[0].initialize.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.ok(allGone());
});

test('a later process returns to the same conversation, with and without replay', async () => {
  for (const [scenario, method] of [['normal', 'session/resume'], ['load-only', 'session/load']]) {
    const { run, log } = setup(scenario);
    const first = await run({ prompt: 'the word is heron' });
    const second = await run({ prompt: 'which word?', conversationId: first.id });
    assert.equal(second.outcome.status, 'done');
    assert.ok(second.text.includes('earlier: the word is heron'), scenario);
    assert.ok(!second.text.includes('replayed history'));
    assert.ok(log().some(entry => entry.returned === method));
  }
});

test('an agent that cannot return to a conversation says so and does not start another', async () => {
  const { run, log } = setup('no-return');
  const { outcome } = await run({ conversationId: 'conv-1' });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.reason!, /cannot return to an earlier conversation/);
  assert.ok(!log().some(entry => entry.prompt));
});

test('a conversation the agent no longer has is reported', async () => {
  const { outcome } = await setup('normal').run({ conversationId: 'lost' });
  assert.match(outcome.reason!, /no longer has this conversation/);
});

test('edit approves files in the worktree once, and refuses commands and everything else', async () => {
  const { run, log } = setup('permissions');
  const { outcome, text } = await run();
  assert.equal(outcome.status, 'done');
  const answers = log().filter(entry => entry.permission).map(entry => entry.permission.optionId ?? entry.permission.outcome);
  assert.deepEqual(answers, ['yes', 'no', 'no', 'yes', 'no', 'cancelled', 'no', 'no']);
  assert.ok(!text.join('\n').includes('SECRET'));
  assert.ok(text.some(line => line.startsWith('[refused]')));
});

test('ask selects the read-only mode and refuses every change', async () => {
  const { run, log } = setup('permissions');
  assert.equal((await run({ mode: 'ask' })).outcome.status, 'done');
  assert.equal(log().find(entry => entry.prompt)!.mode, 'plan');
  const answers = log().filter(entry => entry.permission).map(entry => entry.permission.optionId ?? entry.permission.outcome);
  assert.deepEqual(answers, ['no', 'no', 'no', 'yes', 'no', 'cancelled', 'no', 'no']);
});

test('ask sends no request when the read-only mode is missing, does not take effect, or is not defined', async () => {
  for (const scenario of ['no-ask-mode', 'mode-stuck']) {
    const { run, log } = setup(scenario);
    const { outcome } = await run({ mode: 'ask' });
    assert.equal(outcome.status, 'failed', scenario);
    assert.ok(!log().some(entry => entry.prompt), scenario);
  }
  await assert.rejects(runProtocolTurn({ args: [], editMode: 'build' }, { name: 'Fake', binary: 'fake', cwd: '/w', mode: 'ask', prompt: 'x', timeoutMs: 1, onEvent() {} }, () => { throw new Error('started'); }), /no read-only mode/);
});

test('ask stops the turn when the agent leaves the read-only mode', async () => {
  const { run, log } = setup('leaves-mode');
  const { outcome } = await run({ mode: 'ask' });
  assert.match(outcome.reason!, /left its read-only mode/);
  assert.ok(log().some(entry => entry.cancelled));
});

test('the chosen model is set before the request, and an unknown one is refused', async () => {
  const { run, log } = setup('normal');
  assert.equal((await run({ model: 'free/two' })).outcome.status, 'done');
  assert.equal(log().find(entry => entry.prompt)!.model, 'free/two');
  assert.match((await run({ model: 'free/none' })).outcome.reason!, /does not offer the model/);
});

test('a crash, or a clean exit, in the middle of a turn is never taken as done', async () => {
  const crash = await setup('crash').run();
  assert.equal(crash.outcome.status, 'failed');
  assert.match(crash.outcome.reason!, /stopped before it finished \(exit code 7\)/);
  assert.deepEqual(crash.text, ['half an ans'], 'what it said is kept');
  assert.match((await setup('quiet-exit').run()).outcome.reason!, /stopped before it finished/);
});

test('lines that are not messages are skipped; a flood of them or an oversized line ends the turn', async () => {
  assert.deepEqual((await setup('garbage').run()).text, ['fine']);
  for (const scenario of ['flood', 'huge']) {
    const broken = setup(scenario);
    assert.match((await broken.run()).outcome.reason!, /could not be read/, scenario);
    assert.ok(broken.allGone(), scenario);
  }
});

test('an agent that hangs is asked to cancel, then ended', async () => {
  await Promise.all(['hang', 'stubborn'].map(async scenario => {
    const { run, log, allGone } = setup(scenario);
    const { outcome } = await run({ timeoutMs: 5000 });
    assert.equal(outcome.status, 'timed-out', scenario);
    assert.ok(log().some(entry => entry.cancelled), scenario);
    assert.ok(allGone(), scenario);
  }));
  assert.match((await setup('silent').run({}, { startMs: 300 })).outcome.reason!, /did not answer/);
});

test('missing, signed out, another protocol version, a refusal and an error each say what happened', async () => {
  const none = await runProtocolTurn(agent, { name: 'Fake', binary: 'acp-no-such-agent', cwd: os.tmpdir(), mode: 'edit', prompt: 'x', timeoutMs: 5000, onEvent() {} }, openProgram);
  assert.equal(none.status, 'missing');
  assert.equal((await setup('signed-out').run()).outcome.status, 'signed-out');
  assert.match((await setup('version-2').run()).outcome.reason!, /version 2/);
  assert.match((await setup('refusal').run()).outcome.reason!, /declined/);
  const limited = await setup('rate-limited').run();
  assert.equal(limited.outcome.reason, 'Fake reported an error: rate limited second line');
  assert.equal(limited.id, undefined, 'a request the agent never took up starts afresh next time');
});

test('a turn that ends with nothing said or done is not taken as done', async () => {
  // Some agents end the turn normally when their model could not be reached.
  const { outcome, id } = await setup('empty').run();
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.reason!, /without an answer/);
  assert.equal(id, 'conv-1');
});

test('the agent is given no file access through acp', async () => {
  const { run, log } = setup('client-files');
  assert.equal((await run()).outcome.status, 'done');
  assert.ok(log().some(entry => entry.files === -32601));
});

});
