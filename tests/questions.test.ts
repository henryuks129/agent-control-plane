import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAppApi } from '../src/app/api.js';
import type { ThreadDetail, ThreadSummary } from '../src/app/contracts.js';
import { withDecisions } from '../src/app/decisions.js';
import { handleMessage } from '../src/mcp/server.js';
import { launchFor } from '../src/process/launch.js';
import { commandRunner, type CommandResult, type CommandRunner } from '../src/providers/detect.js';
import { askSetup, askTool } from '../src/sessions/ask.js';
import { sessionTurnArgs } from '../src/sessions/agents.js';
import { runSessionsCommand } from '../src/sessions/cli.js';
import { askLaunch, askToolFor } from '../src/sessions/process.js';
import { answerQuestion, readQueue, sendOrQueue, startQueued } from '../src/sessions/queue.js';
import { followSession, sendFollowUp, showSession, startSession, stopSession, type SessionDeps } from '../src/sessions/service.js';
import { SessionStore, type Session } from '../src/sessions/store.js';
import { readEvents, runTurn } from '../src/sessions/worker.js';

const ok = (stdout = '', code: number | null = 0): CommandResult => ({ code, stdout, stderr: '', missing: false });
const roots: string[] = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

const COLOUR = { question: 'Which colour should the button be?', choices: ['Red', 'Blue'] };

function setup() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-questions-')));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const where = { root, worktreeDir: path.join(root, 'worktrees'), dataDir: path.join(root, '.data') };

  const inputs: string[] = [];
  const calls: string[][] = [];
  /** What the agent does during its next turn, and whether that turn fails. */
  const agent = { during: undefined as (() => void) | undefined, code: 0 };
  const run: CommandRunner = async (binary, args, opts = {}) => {
    const key = `${binary} ${args.join(' ')}`;
    if (key === 'codex --version') return ok('codex-cli 0.160.0');
    if (key === 'codex login status') return ok('Logged in using ChatGPT\n');
    if (opts.input === undefined) return { ...ok(), code: null, missing: true };
    inputs.push(opts.input);
    calls.push(args);
    const during = agent.during;
    agent.during = undefined;
    during?.();
    const out = [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }].map(line => `${JSON.stringify(line)}\n`).join('');
    opts.onStdout?.(out);
    return ok(out, agent.code);
  };
  const alive = new Set<number>([process.pid]);
  let pid = 5000;
  const deps: SessionDeps = {
    run,
    startWorker: () => { alive.add(++pid); return pid; },
    stopProcess: target => { alive.delete(target); },
    isAlive: target => alive.has(target),
    pollMs: 1,
    stopGraceMs: 20,
  };
  const store = <T>(work: (store: SessionStore) => T): T => { const opened = new SessionStore(where.dataDir); try { return work(opened); } finally { opened.close(); } };
  const get = (id: string) => store(opened => opened.get(id)!);
  /** What the agent's tool call does, for the turn that is open now. */
  const ask = (id: string, questions: unknown = [COLOUR], session: Session = get(id)) => {
    const tool = askTool({ dataDir: where.dataDir, sessionId: id, turn: session.turns, launch: session.launch! });
    return handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: { questions } } }, { root, dataDir: where.dataDir }, [tool]) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  };
  const work = async (id: string) => { await runTurn(where, id, { run }); await startQueued(where, deps); };
  const start = () => startSession(where, { agent: 'codex', request: 'First', mode: 'ask' }, deps);
  /** A thread whose first turn ended with a question open. */
  const asked = async (questions?: unknown) => {
    const { id } = await start();
    agent.during = () => { assert.notEqual(ask(id, questions).result.isError, true); };
    await work(id);
    return id;
  };
  const requests = async (id: string) => (await showSession(where, id, deps)).turns.map(turn => turn.request);
  return { root, where, deps, run, agent, inputs, calls, alive, store, get, ask, work, start, asked, requests };
}

// ---- Asking and answering ----

test('a turn that asked ends waiting for the person, and the answer carries on the same conversation', async () => {
  const p = setup();
  const id = await p.asked();
  const waiting = p.get(id);
  assert.equal(waiting.status, 'needs you');
  assert.equal(waiting.reason, 'Codex asked you a question');
  assert.deepEqual(waiting.question?.questions, [COLOUR]);

  const next = await answerQuestion(p.where, id, { question: waiting.question!.id, answers: ['Blue'] }, p.deps);
  assert.equal(next.status, 'working');
  assert.equal(next.question, undefined);
  await p.work(id);
  assert.equal(p.get(id).status, 'done');
  assert.equal(p.inputs.length, 2);
  assert.ok(!p.inputs[0].includes('ask_user'), 'an agent without the tool is not told of it');
  assert.match(p.inputs[1], /Which colour should the button be\?\n+Blue/);
  assert.ok(p.calls[1].includes('resume') && p.calls[1].includes('thread-1'), 'the same conversation');
});

test('several questions are answered together; each needs an answer', async () => {
  const p = setup();
  const id = await p.asked([COLOUR, { question: 'How wide?' }]);
  const { question } = p.get(id);
  assert.deepEqual(question!.questions[1], { question: 'How wide?', choices: [] });
  await assert.rejects(answerQuestion(p.where, id, { question: question!.id, answers: ['Red'] }, p.deps), /Answer every question/);
  await assert.rejects(answerQuestion(p.where, id, { question: question!.id, answers: ['Red', '  '] }, p.deps), /Answer every question/);
  await answerQuestion(p.where, id, { question: question!.id, answers: ['Red', '20 px'] }, p.deps);
  assert.match((await p.requests(id))[1], /Which colour[\s\S]*Red[\s\S]*How wide\?[\s\S]*20 px/);
});

test('questions asked one call at a time in a turn are shown together', async () => {
  const p = setup();
  const { id } = await p.start();
  p.agent.during = () => { p.ask(id); p.ask(id, [{ question: 'How wide?' }]); };
  await p.work(id);
  assert.deepEqual(p.get(id).question!.questions.map(item => item.question), [COLOUR.question, 'How wide?']);
});

test('a question outlives a restart, and an answer is taken once', async () => {
  const p = setup();
  const id = await p.asked();
  const question = p.get(id).question!.id;
  const later = { ...p.deps, restartedAt: () => Date.now() + 1000 };
  assert.equal((await showSession(p.where, id, later)).session.question?.id, question);
  await answerQuestion(p.where, id, { question, answers: ['Red'] }, later);
  await assert.rejects(answerQuestion(p.where, id, { question, answers: ['Blue'] }, later), /no longer open/);
  await p.work(id);
  await assert.rejects(answerQuestion(p.where, id, { question, answers: ['Blue'] }, later), /no longer open/);
  assert.equal((await p.requests(id)).length, 2);
});

test('an answer whose turn never reached the agent leaves the question open to answer again', async () => {
  const p = setup();
  const id = await p.asked();
  const question = p.get(id).question!.id;
  await assert.rejects(answerQuestion(p.where, id, { question, answers: ['Red'] }, { ...p.deps, startWorker: () => undefined }), /was not sent/);
  assert.equal(p.get(id).question?.id, question);
  assert.equal(p.get(id).status, 'needs you');
  assert.deepEqual(await p.requests(id), ['First']);
  await answerQuestion(p.where, id, { question, answers: ['Red'] }, p.deps);
  await p.work(id);
  assert.equal(p.get(id).status, 'done');
});

// The agent was there when the answer was given, and is gone when its turn starts.
test('an answer whose agent turns out not to be installed leaves the question open to answer again', async () => {
  const p = setup();
  const id = await p.asked();
  const question = p.get(id).question!.id;
  await answerQuestion(p.where, id, { question, answers: ['Red'] }, p.deps);
  await runTurn(p.where, id, { run: async () => ({ ...ok(), code: null, missing: true }) });
  assert.equal(p.get(id).question?.id, question);
  assert.match(p.get(id).reason!, /not installed/);
  await answerQuestion(p.where, id, { question, answers: ['Blue'] }, p.deps);
  await p.work(id);
  assert.equal(p.get(id).status, 'done');
  assert.match(p.inputs.at(-1)!, /Blue/);
});

test('an answer is not used up by anything that goes wrong before the agent starts', async () => {
  const p = setup();
  const id = await p.asked();
  const question = p.get(id).question!.id;
  // Found, but not a program this computer can run.
  const broken = path.join(p.root, 'agent.exe');
  fs.writeFileSync(broken, 'not a program', { mode: 0o644 });
  const real = commandRunner();
  let started = 0;
  const failures: Array<[Parameters<typeof runTurn>[2], RegExp]> = [
    [{ run: (_binary, args, options) => real(broken, args, options) }, /could not be started/],
    [{ run: async () => { started++; return ok(); }, askTool: () => { throw new Error('no tool today'); } }, /no tool today/],
  ];
  for (const [deps, reason] of failures) {
    await answerQuestion(p.where, id, { question, answers: ['Red'] }, p.deps);
    await runTurn(p.where, id, deps);
    assert.match(p.get(id).reason!, reason);
    assert.equal(p.get(id).question?.id, question);
    assert.match(p.get(id).checkpoint!.next, /answer its question/);
  }
  assert.equal(started, 0);
  // An error after the start says nothing about what the agent read.
  await answerQuestion(p.where, id, { question, answers: ['Red'] }, p.deps);
  await runTurn(p.where, id, { run: async () => { throw new Error('lost it'); } });
  assert.equal(p.get(id).question, undefined);
});

test('an answer is not used up when the worker dies before it starts the agent', async () => {
  const p = setup();
  for (const starts of [false, true]) {
    const id = await p.asked();
    const question = p.get(id).question!.id;
    await answerQuestion(p.where, id, { question, answers: ['Red'] }, p.deps);
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    let begun!: () => void;
    const reached = new Promise<void>(resolve => { begun = resolve; });
    let runs = 0;
    const wait = async () => { begun(); await ended; };
    const turn = runTurn(p.where, id, { run: async () => { runs++; if (starts) await wait(); return ok(); }, askTool: async () => { if (!starts) await wait(); return undefined; } });
    await reached;
    p.alive.delete(p.get(id).pid!);
    const { session, turns } = await showSession(p.where, id, p.deps);
    assert.equal(session.status, 'needs you');
    assert.equal(turns.at(-1)!.outcome, 'needs you', 'the failed turn stays, with its reason');
    // Once the agent may have started, it may have read the answer.
    assert.equal(session.question?.id, starts ? undefined : question);
    assert.equal(/follow-up/.test(session.reason!), starts);
    end();
    await turn;
    assert.equal(runs, starts ? 1 : 0, 'a worker that comes back late does not start the agent');
    await stopSession(p.where, id, p.deps).catch(() => {});
  }
});

test('a start that fails at once is a result, not an error', async () => {
  const result = await commandRunner(() => ({ file: '', args: [] }))('agent', [], { input: 'hi' });
  assert.equal(result.code, null);
  assert.ok(result.cannotRun);
});

test('an answer the agent did get is not asked for again when its turn fails', async () => {
  const p = setup();
  const id = await p.asked();
  await answerQuestion(p.where, id, { question: p.get(id).question!.id, answers: ['Red'] }, p.deps);
  p.agent.code = 1;
  await p.work(id);
  assert.equal(p.get(id).status, 'needs you');
  assert.equal(p.get(id).question, undefined);
});

test('Claude Code keeps its conversation when its first turn asks and then fails', async () => {
  const p = setup();
  const run: CommandRunner = async (binary, args, opts = {}) => {
    if (opts.input !== undefined) return p.run(binary, args, opts);
    return args[0] === '--version' ? ok('2.1.190 (Claude Code)') : ok(JSON.stringify({ loggedIn: true }));
  };
  const deps = { ...p.deps, run };
  for (const asks of [true, false]) {
    const { id } = await startSession(p.where, { agent: 'claude', request: 'First', mode: 'ask' }, deps);
    p.agent.during = asks ? () => { p.ask(id); } : undefined;
    p.agent.code = 1;
    await runTurn(p.where, id, { run });
    const first = p.calls.at(-1)!;
    const conversation = first[first.indexOf('--session-id') + 1];
    assert.equal(p.get(id).agentSessionId, asks ? conversation : undefined, 'a call that succeeded shows the conversation exists');
    assert.equal(p.get(id).checkpoint?.agentSessionId, asks ? conversation : undefined);
    if (!asks) continue;
    p.agent.code = 0;
    await answerQuestion(p.where, id, { question: p.get(id).question!.id, answers: ['Red'] }, deps);
    await runTurn(p.where, id, { run });
    assert.equal(p.calls.at(-1)![p.calls.at(-1)!.indexOf('--resume') + 1], conversation);
  }
});

test('Claude Code keeps its conversation when the worker dies after it asked', async () => {
  const p = setup();
  const status: CommandRunner = async (_binary, args) => (args[0] === '--version' ? ok('2.1.190 (Claude Code)') : ok(JSON.stringify({ loggedIn: true })));
  const deps = { ...p.deps, run: status };
  for (const asks of [true, false]) {
    const { id } = await startSession(p.where, { agent: 'claude', request: 'First', mode: 'ask' }, deps);
    let conversation = '';
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    let begun!: () => void;
    const running = new Promise<void>(resolve => { begun = resolve; });
    const turn = runTurn(p.where, id, { run: async (_binary, args) => {
      conversation = args[args.indexOf('--session-id') + 1];
      if (asks) p.ask(id);
      begun();
      await ended;
      return ok();
    } });
    await running;
    p.alive.delete(p.get(id).pid!);
    const { session } = await showSession(p.where, id, deps);
    assert.equal(session.status, 'needs you');
    assert.equal(session.agentSessionId, asks ? conversation : undefined);
    // A follow-up is refused while the question is open, so it is not suggested.
    assert.equal(/follow-up/.test(session.reason!), !asks);
    if (asks) {
      const args: string[][] = [];
      await answerQuestion(p.where, id, { question: session.question!.id, answers: ['Red'] }, deps);
      await runTurn(p.where, id, { run: async (_binary, given) => { args.push(given); return ok(); } });
      assert.equal(args[0][args[0].indexOf('--resume') + 1], conversation);
    }
    end();
    await turn;
  }
});

test('a turn that fails after asking says why, and its question can still be answered', async () => {
  const p = setup();
  p.agent.code = 1;
  const id = await p.asked();
  assert.equal(p.get(id).reason, 'Codex exited with code 1');
  assert.equal(p.get(id).checkpoint?.next, 'Codex exited with code 1. Then answer its question, or stop it', 'a follow-up is refused while it is open');
  p.agent.code = 0;
  await answerQuestion(p.where, id, { question: p.get(id).question!.id, answers: ['Red'] }, p.deps);
  await p.work(id);
  assert.equal(p.get(id).status, 'done');
});

// ---- The queue, Stop and other messages ----

test('waiting messages stay until the answer has had its turn, without a pause to resume', async () => {
  const p = setup();
  const { id } = await p.start();
  await sendOrQueue(p.where, id, { text: 'Queued before' }, p.deps);
  p.agent.during = () => { p.ask(id); };
  await p.work(id);
  assert.equal(readQueue(p.where, id).paused, null);
  const sent = await sendOrQueue(p.where, id, { text: 'Queued after' }, p.deps);
  assert.equal(sent.queued, true);
  await startQueued(p.where, p.deps);
  assert.deepEqual(await p.requests(id), ['First'], 'nothing started while the question is open');

  await answerQuestion(p.where, id, { question: p.get(id).question!.id, answers: ['Red'] }, p.deps);
  for (let turn = 0; turn < 3; turn++) await p.work(id);
  const requests = await p.requests(id);
  assert.match(requests[1], /Red/);
  assert.deepEqual(requests.slice(2), ['Queued before', 'Queued after']);
});

test('a follow-up that did not ask to wait is refused while a question is open', async () => {
  const p = setup();
  const id = await p.asked();
  await assert.rejects(sendFollowUp(p.where, id, 'Something else', p.deps), /waiting for your answer/);
  assert.deepEqual(await p.requests(id), ['First']);
});

test('Stop cancels an open question and pauses what waits', async () => {
  const p = setup();
  const id = await p.asked();
  const question = p.get(id).question!.id;
  await sendOrQueue(p.where, id, { text: 'Later' }, p.deps);
  const stopped = await stopSession(p.where, id, p.deps);
  assert.equal(stopped.status, 'stopped');
  assert.equal(p.get(id).question, undefined);
  assert.equal(p.get(id).checkpoint?.status, 'stopped');
  assert.equal(readQueue(p.where, id).paused?.why, 'stopped');
  await assert.rejects(answerQuestion(p.where, id, { question, answers: ['Red'] }, p.deps), /no longer open/);
});

test('Stop for an earlier turn leaves a question it was not about, and the queue, alone', async () => {
  const p = setup();
  const { id } = await p.start();
  await p.work(id);
  await sendFollowUp(p.where, id, 'Second', p.deps);
  p.agent.during = () => { p.ask(id); };
  await p.work(id);
  await sendOrQueue(p.where, id, { text: 'Later' }, p.deps);
  await assert.rejects(stopSession(p.where, id, p.deps, { turn: 1 }), /turn 2, not turn 1, so nothing was stopped/);
  assert.ok(p.get(id).question);
  assert.equal(p.get(id).status, 'needs you');
  assert.equal(readQueue(p.where, id).paused, null);
  assert.equal((await stopSession(p.where, id, p.deps, { turn: 2 })).status, 'stopped');
  assert.equal(p.get(id).question, undefined);
});

test('Stop during the turn that asked cancels its question', async () => {
  const p = setup();
  const { id } = await p.start();
  p.ask(id);
  await stopSession(p.where, id, p.deps);
  assert.equal(p.get(id).status, 'stopped');
  assert.equal(p.get(id).question, undefined);
});

test('acp follow ends at a question although messages wait', async () => {
  const p = setup();
  const id = await p.asked();
  await sendOrQueue(p.where, id, { text: 'Later' }, p.deps);
  let looks = 0;
  const giveUp = { ...p.deps, restartedAt: () => { if (++looks > 50) throw new Error('acp follow kept waiting'); return 0; } };
  assert.equal((await followSession(p.where, id, () => {}, giveUp)).status, 'needs you');
});

// ---- What the agent may send ----

test('only the turn that is open may ask', async () => {
  const p = setup();
  const { id } = await p.start();
  const first = p.get(id);
  assert.match(p.ask(id, [COLOUR], { ...first, launch: '0000000000000000' }).result.content[0].text, /turn is over/);
  await p.work(id);
  const late = p.ask(id, [COLOUR], first);
  assert.equal(late.result.isError, true);
  assert.equal(p.get(id).question, undefined);
  assert.equal(p.get(id).status, 'done');
});

test('question text is limited, cleaned of control characters and has its secrets removed', async () => {
  const p = setup();
  const { id } = await p.start();
  const refused = (questions: unknown, why: RegExp) => { const { result } = p.ask(id, questions); assert.equal(result.isError, true, JSON.stringify(questions).slice(0, 80)); assert.match(result.content[0].text, why); };
  refused([], /at least one question/);
  refused('What?', /at least one question/);
  refused([{ question: ' ' }], /needs its text/);
  refused([{ question: 'x'.repeat(2001) }], /2000 characters/);
  refused([{ question: 'Which?', choices: ['a', 'b', 'c', 'd', 'e'] }], /4 choices/);
  refused([{ question: 'Which?', choices: ['x'.repeat(201)] }], /200 characters/);
  refused(Array.from({ length: 9 }, () => COLOUR), /8 questions/);
  assert.equal(p.get(id).question, undefined);

  const key = `sk-${'a1B2'.repeat(8)}`;
  p.ask(id, [{ question: `Use \u001b[31m${key}?`, choices: [`Yes, ${key}`, 'No', 'No'] }]);
  const [stored] = p.get(id).question!.questions;
  assert.ok(!JSON.stringify(stored).includes(key));
  assert.ok(!stored.question.includes('\u001b'));
  assert.equal(stored.choices.length, 2, 'the same choice is offered once');
  // Every form of a code: colons between its numbers, the one-byte start, and a link's address.
  for (const code of ['\u001b[38:5:1m', '\u009b31m', '\u001b[1 q', '\u001b]8;;https://example.com\u001b\\', '\u001b]0;title\u0007']) {
    const other = await p.start();
    p.ask(other.id, [{ question: `Use ${code}${key} now?` }]);
    const { question } = p.get(other.id).question!.questions[0];
    assert.ok(!question.includes('a1B2'), JSON.stringify(code));
    assert.match(question, /^Use \S.* now\?$/);
    p.store(store => store.stop(other.id, 1));
  }
  assert.ok(!fs.readFileSync(path.join(p.where.dataDir, 'acp.sqlite')).includes(key));
});

// ---- Giving the tool to each agent ----

const TOOL = { command: '/bin/node', args: ['/acp/main.js', 'sessions:ask', '/data', 's-1', '2', '0123456789abcdef'] };

// Claude Code refuses every other tool while it may only read, whatever it was allowed.
test('the question tool says that it changes nothing in the project', () => {
  const list = (tools?: Parameters<typeof handleMessage>[2]) => (handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { root: '/p', dataDir: '/d' }, tools) as { result: { tools: Array<{ annotations?: unknown }> } }).result.tools;
  assert.deepEqual(list([askTool({ dataDir: '/d', sessionId: 's-1', turn: 1, launch: 'l' })])[0].annotations, { readOnlyHint: true });
  assert.ok(list().every(tool => tool.annotations === undefined), 'nothing is claimed for tools that were not marked');
});

test('each agent is given the tool for its own turn only, and may call it when it can only read', () => {
  const claude = askSetup('claude', TOOL, { configFile: '/data/ask.json', platform: 'darwin', env: {} })!;
  assert.deepEqual(claude.args.slice(0, 4), ['--mcp-config', '/data/ask.json', '--allowedTools', 'mcp__acp_session__ask_user']);
  assert.deepEqual(JSON.parse(claude.config!), { mcpServers: { acp_session: { ...TOOL, alwaysLoad: true } } });
  const claudeTurn = sessionTurnArgs('claude', { mode: 'ask', cwd: '/w', agentSessionId: 'id', firstTurn: true, extra: claude.args });
  assert.deepEqual(claudeTurn.slice(-2), ['--session-id', 'id']);

  const codex = askSetup('codex', TOOL, { configFile: '/data/ask.json', platform: 'darwin', env: {} })!;
  assert.ok(codex.args.includes("mcp_servers.acp_session.command='/bin/node'"));
  assert.ok(codex.args.includes("mcp_servers.acp_session.tools.ask_user.approval_mode='approve'"));
  assert.ok(!codex.args.some(arg => arg.includes('"')), 'a Windows .cmd program cannot be passed a double quote');
  for (const firstTurn of [true, false]) {
    const args = sessionTurnArgs('codex', { mode: 'ask', cwd: '/w', agentSessionId: 'thread-1', firstTurn, extra: codex.args });
    assert.equal(args.at(-1), '-');
    assert.ok(args.includes(codex.args[1]));
  }

  const opencode = askSetup('opencode', TOOL, { configFile: '/data/ask.json', platform: 'darwin', env: { OPENCODE_CONFIG_CONTENT: '{"theme":"x","mcp":{"mine":{"type":"local"}}}' } })!;
  const config = JSON.parse(opencode.env!.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.theme, 'x');
  assert.deepEqual(Object.keys(config.mcp), ['mine', 'acp_session']);
  assert.deepEqual(config.mcp.acp_session, { type: 'local', command: [TOOL.command, ...TOOL.args] });
});

test('an agent acp cannot give the tool to runs as it did before', () => {
  const at = { configFile: '/data/ask.json', platform: 'win32' as const, env: {} };
  assert.equal(askSetup('gemini', TOOL, at), undefined);
  assert.equal(askSetup('codex', { ...TOOL, command: "C:\\it's\\node.exe" }, at), undefined);
  assert.equal(askSetup('codex', { ...TOOL, command: 'C:\\100%\\node.exe' }, at), undefined);
  assert.equal(askSetup('claude', TOOL, { ...at, configFile: 'C:\\100%\\ask.json' }), undefined);
  assert.equal(askSetup('opencode', TOOL, { ...at, env: { OPENCODE_CONFIG_CONTENT: '{ // mine' } }), undefined);
});

test('the desktop app starts the tool in its own mode, since its binary is not a general Node', () => {
  const host = { execPath: '/Apps/acp', execArgv: [], entry: '/acp/main.js', env: {}, platform: 'darwin' as NodeJS.Platform };
  const of = { dataDir: '/data', sessionId: 's-1', turn: 2, launch: '0123456789abcdef' };
  assert.deepEqual(askLaunch(of, { ...host, electron: false }), { command: '/Apps/acp', args: ['/acp/main.js', 'sessions:ask', '/data', 's-1', '2', '0123456789abcdef'] });
  assert.deepEqual(askLaunch(of, { ...host, electron: true }), { command: '/Apps/acp', args: ['--acp-session-ask', '/data', 's-1', '2', '0123456789abcdef'] });
  assert.deepEqual(askLaunch(of, { ...host, electron: true, env: { ACP_DESKTOP_APP: '/repo/desktop' } })!.args[0], '/repo/desktop');
  // The app's binary passes nothing over standard input and output there, so the tool would never answer.
  assert.equal(askLaunch(of, { ...host, electron: true, platform: 'win32' }), undefined);
  assert.ok(askLaunch(of, { ...host, electron: false, platform: 'win32' }), 'Node itself does');
});

test('on Linux the desktop app is given the display it cannot start without, by every agent', () => {
  const host = { execPath: '/opt/acp', execArgv: [], entry: '/acp/main.js', env: { DISPLAY: ':0', XDG_RUNTIME_DIR: '/run/user/1', WAYLAND_DISPLAY: '', SECRET: 'x' }, platform: 'linux' as NodeJS.Platform };
  const of = { dataDir: '/data', sessionId: 's-1', turn: 2, launch: '0123456789abcdef' };
  const env = { DISPLAY: ':0', XDG_RUNTIME_DIR: '/run/user/1' };
  const tool = askLaunch(of, { ...host, electron: true })!;
  assert.deepEqual(tool.env, env);
  assert.equal(askLaunch(of, { ...host, electron: false })!.env, undefined);

  const at = { configFile: '/data/ask.json', platform: 'linux' as const, env: {} };
  assert.deepEqual(JSON.parse(askSetup('claude', tool, at)!.config!).mcpServers.acp_session.env, env);
  assert.ok(askSetup('codex', tool, at)!.args.includes("mcp_servers.acp_session.env={DISPLAY=':0',XDG_RUNTIME_DIR='/run/user/1'}"));
  assert.deepEqual(JSON.parse(askSetup('opencode', tool, at)!.env!.OPENCODE_CONFIG_CONTENT).mcp.acp_session.environment, env);
  assert.equal(askSetup('codex', { ...tool, env: { DISPLAY: "it's" } }, at), undefined);
});

/** What the desktop app on Windows is: its binary passes nothing over standard input and output. */
const WINDOWS_APP = { execPath: 'C:\\acp\\acp.exe', execArgv: [], entry: 'main.js', env: {}, electron: true, platform: 'win32' as NodeJS.Platform };

test('where the app cannot be started as the tool, the worker serves it on this computer for its own turn', async () => {
  const p = setup();
  const { id } = await p.start();
  const turn = p.get(id);
  const tool = (await askToolFor({ dataDir: p.where.dataDir, sessionId: id, turn: turn.turns, launch: turn.launch! }, WINDOWS_APP))!;
  assert.ok('url' in tool);
  const post = (body: unknown, url = tool.url, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  try {
    assert.match(tool.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
    const opened = await post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.match(opened.headers.get('content-type')!, /application\/json/);
    assert.equal((await opened.json()).result.protocolVersion, '2025-06-18');
    assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await fetch(tool.url)).status, 405, 'it sends nothing on its own');
    // Another program, or a web page, that does not have the address or comes from a browser.
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: { questions: [COLOUR] } } };
    assert.equal((await post(call, new URL('/', tool.url).href)).status, 404);
    assert.equal((await post(call, `${tool.url}0`)).status, 404);
    assert.equal((await post(call, tool.url, { origin: 'https://example.com' })).status, 403);
    assert.equal((await post('{')).status, 400);
    assert.equal((await post('x'.repeat(300_000))).status, 413);
    assert.equal(p.get(id).question, undefined);
    assert.match((await (await post(call)).json()).result.content[0].text, /End your turn/);
    assert.deepEqual(p.get(id).question!.questions, [COLOUR]);
  } finally { tool.close!(); }
  await assert.rejects(post({ jsonrpc: '2.0', id: 2, method: 'ping' }));
});

test('each agent takes the tool by its address, and reaches it past a proxy', () => {
  const tool = { url: 'http://127.0.0.1:4321/abc' };
  const at = { configFile: 'C:\\data\\ask.json', platform: 'win32' as const, env: {} };
  assert.deepEqual(JSON.parse(askSetup('claude', tool, at)!.config!), { mcpServers: { acp_session: { type: 'http', url: tool.url, alwaysLoad: true } } });
  const codex = askSetup('codex', tool, at)!;
  assert.ok(codex.args.includes(`mcp_servers.acp_session.url='${tool.url}'`));
  assert.ok(codex.args.includes("mcp_servers.acp_session.tools.ask_user.approval_mode='approve'"));
  assert.ok(!codex.args.some(arg => arg.includes('.command=')));
  assert.equal(codex.env, undefined);
  assert.deepEqual(JSON.parse(askSetup('opencode', tool, at)!.env!.OPENCODE_CONFIG_CONTENT).mcp.acp_session, { type: 'remote', url: tool.url });
  for (const agent of ['claude', 'codex', 'opencode'] as const) {
    assert.equal(askSetup(agent, tool, { ...at, env: { https_proxy: 'http://proxy:1', no_proxy: 'intranet' } })!.env!.NO_PROXY, 'intranet,127.0.0.1');
    assert.equal(askSetup(agent, tool, { ...at, env: { https_proxy: 'http://proxy:1', NO_PROXY: '*' } })!.env?.NO_PROXY, undefined, 'already past every proxy');
    assert.equal(askSetup(agent, TOOL, { ...at, env: { https_proxy: 'http://proxy:1' } })!.env?.NO_PROXY, undefined);
  }
});

// npm installs every agent on Windows as a .cmd file, and cmd.exe cannot be given every character.
test('on Windows every agent can be started for a first turn and for the answer, with the question tool', () => {
  const host = { platform: 'win32' as const, env: { PATH: 'C:\\npm', PATHEXT: '.EXE;.CMD' }, exists: (file: string) => file.toLowerCase().endsWith('.cmd') };
  const at = { configFile: 'C:\\my data\\ask.json', platform: 'win32' as const, env: {} };
  const started = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\acp\\main.js', 'sessions:ask', 'C:\\my data', 's-abc', '3', '0123456789abcdef'] };
  for (const agent of ['claude', 'codex', 'opencode'] as const) for (const mode of ['ask', 'edit'] as const) for (const firstTurn of [true, false]) {
    for (const tool of [started, { url: 'http://127.0.0.1:4321/abc' }]) {
      const args = sessionTurnArgs(agent, { mode, cwd: 'C:\\my app', model: 'some/model-1', agentSessionId: 'conversation-1', firstTurn, extra: askSetup(agent, tool, at)!.args });
      assert.equal(launchFor(agent, args, host).windowsVerbatimArguments, true, `${agent} ${mode} ${firstTurn ? 'first turn' : 'answer'}`);
    }
  }
});

test('the question tool does nothing else when it ends where exit does not stop the script, as in the desktop app', () => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-ask-exit-')));
  roots.push(folder);
  execFileSync('git', ['init', '-q'], { cwd: folder });
  const main = fileURLToPath(new URL('../src/cli/main.js', import.meta.url));
  // Ends the process a moment after exit is called, with the first code given.
  const late = `data:text/javascript,${encodeURIComponent('const exit = process.exit.bind(process); let asked = false; process.exit = code => { if (!asked) { asked = true; setTimeout(() => exit(code), 1000); } };')}`;
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', late, main, 'sessions:ask', ...args], { cwd: folder, input: '', encoding: 'utf8', timeout: 30_000 });
  for (const [result, code] of [[run(path.join(folder, 'elsewhere'), 's-abc', '1', '0123456789abcdef'), 0], [run('only-one'), 1]] as const) {
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.stdout, '', 'standard output carries the protocol only');
    assert.deepEqual(fs.readdirSync(folder), ['.git'], 'nothing is made in the agent\u2019s worktree');
  }
});

test('the worker closes what it served when its turn ends, also when the turn fails', async () => {
  const p = setup();
  const { id } = await p.start();
  let closed = 0;
  const serving = { ...p.deps, askTool: async () => ({ url: 'http://127.0.0.1:1/x', close: () => { closed++; } }) };
  await runTurn(p.where, id, { run: async () => { throw new Error('broken'); }, askTool: serving.askTool });
  assert.equal(closed, 1);
  assert.equal(p.get(id).status, 'needs you');
});

test('an agent that is not given the tool is not told to use it', async () => {
  const p = setup();
  const { id } = await p.start();
  await runTurn(p.where, id, { run: p.run, askTool: () => undefined });
  assert.ok(!p.calls[0].some(arg => arg.includes('acp_session')));
  assert.doesNotMatch(p.inputs[0], /ask_user/);
  assert.equal(p.get(id).status, 'done');
});

test('the worker gives the agent a tool that works, and leaves no config behind', async () => {
  const p = setup();
  const { id } = await p.start();
  const main = fileURLToPath(new URL('../src/cli/main.js', import.meta.url));
  const reply = await new Promise<string>((resolve, reject) => {
    const turn = p.get(id);
    const { command, args } = askLaunch({ dataDir: p.where.dataDir, sessionId: id, turn: turn.turns, launch: turn.launch! }, { execPath: process.execPath, execArgv: [], entry: main, env: {}, electron: false, platform: process.platform })!;
    const child = spawn(command, args, { cwd: p.root, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(out));
    child.stdin.end([{ id: 1, method: 'tools/list' }, { id: 2, method: 'tools/call', params: { name: 'ask_user', arguments: { questions: [COLOUR] } } }].map(message => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''));
  });
  const [listed, called] = reply.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ['ask_user'], 'only this tool: shared memory is given separately');
  assert.match(called.result.content[0].text, /End your turn/);
  await runTurn(p.where, id, { run: p.run, askTool: () => TOOL });
  assert.ok(p.calls[0].some(arg => arg.includes('acp_session')));
  // Without being told, an agent asks in its reply or with a tool of its own, and neither waits for an answer.
  assert.match(p.inputs[0], /ask_user tool of the acp_session/);
  assert.equal(p.get(id).status, 'needs you');
  assert.ok(!fs.existsSync(path.join(p.where.dataDir, 'sessions', id, 'ask-tool.json')));
});

// ---- Showing it ----

test('the app gets the question with the thread, takes the answer, and refuses a bad one', async () => {
  const p = setup();
  const id = await p.asked();
  const api = createAppApi({ ...p.where, version: '9.9.9' }, p.deps);
  const server = http.createServer((request, response) => { void api(request, response, new URL(request.url!, 'http://localhost')); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/app/threads`;
    const post = (body: unknown) => fetch(`${base}/${id}/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const [listed] = (await (await fetch(base)).json() as { threads: ThreadSummary[] }).threads;
    assert.equal(listed.status, 'needs-you');
    assert.deepEqual(listed.question!.questions, [COLOUR]);
    const detail = await (await fetch(`${base}/${id}`)).json() as ThreadDetail;
    const question = detail.question!.id;
    assert.equal(detail.turnsList[0].outcome, 'done', 'the turn itself went well');
    assert.equal((await post({ question, answers: 'Red' })).status, 400);
    assert.equal((await post({ question: 'ask-none', answers: ['Red'] })).status, 409);
    const answered = await post({ question, answers: ['Red'] });
    assert.equal(answered.status, 200);
    const thread = await answered.json() as ThreadSummary;
    assert.equal(thread.status, 'working');
    assert.equal(thread.question, null);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('the terminal shows the question with its choices, and acp answer takes a number or words', async () => {
  const p = setup();
  const id = await p.asked([COLOUR, { question: 'How wide?' }]);
  const cmd = (command: string, ...args: string[]) => runSessionsCommand(command, args, p.where, { ...p.deps, write: () => {}, pollMs: 1 });
  const shown = (await cmd('sessions:follow', id)).output;
  assert.match(shown, /Which colour should the button be\?\n\s+1\. Red\n\s+2\. Blue/);
  assert.match(shown, /acp answer \S+ "<answer>" "<answer>"/);
  assert.match((await cmd('sessions:list', id)).output, /How wide\?/);
  assert.match((await cmd('sessions:answer', id, '2')).output, /Answer every question/);
  assert.match((await cmd('sessions:answer', id, '2', '20')).output, /turn 2/);
  assert.match((await p.requests(id))[1], /Blue[\s\S]*20/);
  assert.match((await cmd('sessions:answer', id, 'x')).output, /no question/);
});

test('the terminal does not ask for an answer in a thread that is closed', async () => {
  const p = setup();
  const id = await p.asked();
  withDecisions(p.where.dataDir, decisions => decisions.save(id, { verdict: 'rejected', revision: 'aaaaaaaaaaaa', note: null, at: new Date().toISOString(), applied: [] }));
  for (const command of ['sessions:follow', 'sessions:list']) {
    const { output } = await runSessionsCommand(command, [id], p.where, { ...p.deps, write: () => {}, pollMs: 1 });
    assert.match(output, /was rejected, so the thread is closed/);
    assert.doesNotMatch(output, /acp answer|Needs your answer|needs your answer|Answer its question/);
  }
});

// The page itself does not scroll, so a card that keeps its height pushes the message box out of sight.
test('the question and the queue give way to the message box in a low window', () => {
  const css = fs.readFileSync(path.join(process.cwd(), 'web', 'src', 'app.css'), 'utf8');
  const rule = (name: string) => {
    const rules = css.split('\n').filter(line => line.startsWith(`.${name}{`));
    assert.equal(rules.length, 1, `.${name} has one rule, which no other element shares`);
    return rules[0];
  };
  for (const card of ['queue', 'question-card']) assert.doesNotMatch(rule(card), /flex-shrink:0/);
  // Lower still, the card scrolls as a whole instead of cutting its buttons off.
  assert.match(rule('queue'), /overflow-y:auto/);
  assert.match(fs.readFileSync(path.join(process.cwd(), 'web', 'src', 'components', 'Question.tsx'), 'utf8'), /className="queue question-card"/);
  for (const part of ['queue ol', 'ask-body']) assert.match(rule(part), /min-height:\d+px/);
});

test('the log and events say the turn ended with a question, not that something went wrong', async () => {
  const p = setup();
  const id = await p.asked();
  const end = readEvents(p.where.dataDir, id, 0).at(-1)!;
  assert.equal(end.kind, 'status');
  assert.equal(end.status, 'done');
  assert.equal(end.text, 'asked you a question');
});
