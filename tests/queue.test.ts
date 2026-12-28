import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createAppApi } from '../src/app/api.js';
import { withDecisions } from '../src/app/decisions.js';
import type { Attachment, QueuedMessage, Review, SentMessage, StreamMessage, ThreadDetail, ThreadQueue, ThreadSummary } from '../src/app/contracts.js';
import type { CommandResult, CommandRunner } from '../src/providers/detect.js';
import { runSessionsCommand } from '../src/sessions/cli.js';
import { editQueued, moveQueued, readQueue, removeQueued, resumeQueue, sendOrQueue, startQueued, watchQueues } from '../src/sessions/queue.js';
import { followSession, listSessions, sendFollowUp, showSession, startSession, stopSession, type SessionDeps } from '../src/sessions/service.js';
import { SessionStore } from '../src/sessions/store.js';
import { SessionQueue } from '../src/sessions/queue-store.js';
import { runTurn } from '../src/sessions/worker.js';
import { newerQueue, savedDraft } from '../src/app/queue-view.js';

// ---- A project, and an agent that stands in for the real tool ----

const ok = (stdout = '', code: number | null = 0): CommandResult => ({ code, stdout, stderr: '', missing: false });
const missing: CommandResult = { code: null, stdout: '', stderr: '', missing: true };

// Removed at the end: each project is a repository with worktrees.
const roots: string[] = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

function setup(options: { claude?: boolean } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-queue-')));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs', 'a.md'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  /** What each agent turn was sent, in order. */
  const inputs: string[] = [];
  const agents: string[] = [];
  const agent = { fail: false, edit: undefined as ((cwd: string) => void) | undefined, during: undefined as (() => Promise<unknown>) | undefined };
  const run: CommandRunner = async (binary, args, opts = {}) => {
    const key = `${binary} ${args.join(' ')}`;
    if (key === 'codex --version') return ok('codex-cli 0.160.0');
    if (key === 'codex login status') return ok('Logged in using ChatGPT\n');
    if (key === 'claude --version') return ok('2.1.190 (Claude Code)');
    if (key === 'claude auth status') return ok(JSON.stringify({ loggedIn: Boolean(options.claude) }));
    if (key.endsWith('--version') || key.includes(' status') || key.includes('auth list') || key.includes('models')) return missing;
    inputs.push(opts.input ?? '');
    agents.push(binary);
    agent.edit?.(opts.cwd!);
    await agent.during?.();
    if (agent.fail) return ok('', 1);
    const all = binary === 'claude'
      ? JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } }) + '\n'
      : [JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } })].join('\n') + '\n';
    opts.onStdout?.(all);
    return ok(all);
  };
  const started: Array<[string, number | undefined]> = [];
  const launches: Array<string | undefined> = [];
  const alive = new Set<number>([process.pid]);
  let pid = 5000;
  const deps: SessionDeps = {
    run,
    startWorker: (id, turn, launch) => { started.push([id, turn]); launches.push(launch); alive.add(++pid); return pid; },
    stopProcess: target => { alive.delete(target); },
    isAlive: target => alive.has(target),
    pollMs: 1,
    stopGraceMs: 20,
  };
  const where = { root, worktreeDir: path.join(root, 'worktrees'), dataDir: path.join(root, '.data') };
  /** What a background worker does: run the open turn, then start what waits. */
  const work = async (id: string) => { await runTurn(where, id, { run }); await startQueued(where, deps); };
  const texts = async (id: string) => readQueue(where, id).messages.map(message => message.text);
  const start = (request = 'First') => startSession(where, { agent: 'codex', request, mode: 'edit' }, deps);
  const requests = async (id: string) => (await showSession(where, id, deps)).turns.map(turn => turn.request);
  return { root, where, deps, run, agent, agents, inputs, started, launches, alive, work, texts, start, requests };
}

const send = (p: ReturnType<typeof setup>, id: string, text: string, more: { agent?: string; context?: unknown } = {}) => sendOrQueue(p.where, id, { text, ...more }, p.deps);

/** Everything after this happens in a server, or on a computer, that has just started. */
async function restart(p: ReturnType<typeof setup>): Promise<SessionDeps> {
  await new Promise(resolve => setTimeout(resolve, 3));
  const at = Date.now();
  await new Promise(resolve => setTimeout(resolve, 3));
  return { ...p.deps, restartedAt: () => at };
}

/** For `acp follow`, which stays as long as something may start: a queue that wrongly may must fail the test, not hang it. */
function givingUpAfter(ms: number, deps: SessionDeps): SessionDeps {
  const since = Date.now();
  let looks = 0;
  // Asked for at every look, so an error here ends the following. Never at
  // the first look: on a slow computer that one alone can come late.
  return { ...deps, restartedAt: () => {
    if (++looks > 1 && Date.now() - since > ms) throw new Error(`acp follow was still waiting after ${ms / 1000} s`);
    return deps.restartedAt?.() ?? 0;
  } };
}

// ---- Order ----

test('messages sent while the agent works wait their turn and start one at a time, in order', async () => {
  const p = setup();
  const { id } = await p.start();
  for (const text of ['Second', 'Third', 'Fourth']) assert.equal((await send(p, id, text)).queued, true);
  assert.deepEqual(await p.texts(id), ['Second', 'Third', 'Fourth']);
  assert.equal(p.started.length, 1, 'nothing starts while the agent works');

  await p.work(id);
  assert.deepEqual(await p.texts(id), ['Third', 'Fourth']);
  assert.equal(p.started.length, 2, 'one message started, not all of them');
  await p.work(id);
  await p.work(id);
  await p.work(id);
  assert.deepEqual(await p.requests(id), ['First', 'Second', 'Third', 'Fourth']);
  assert.deepEqual(p.inputs.slice(1), ['Second', 'Third', 'Fourth'], 'each reached the agent once');
  assert.deepEqual(await p.texts(id), []);
});

test('a message sent while the agent is idle starts at once', async () => {
  const p = setup();
  const { id } = await p.start();
  await p.work(id);
  const sent = await send(p, id, 'Second');
  assert.equal(sent.queued, false);
  assert.equal(sent.session.status, 'working');
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
});

test('an empty message is refused, and a follow-up that did not ask to wait is still refused', async () => {
  const p = setup();
  const { id } = await p.start();
  await assert.rejects(send(p, id, '  '), /needs a message/);
  await assert.rejects(sendFollowUp(p.where, id, 'Now', p.deps), /still working/);
  assert.deepEqual(await p.texts(id), []);
});

// ---- Edit, remove, move ----

test('a waiting message can be edited; an edit of an older version or of a started message is refused', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Secnd');
  const [message] = readQueue(p.where, id).messages;
  await editQueued(p.where, id, message.id, { text: 'Second', revision: message.revision });
  await assert.rejects(editQueued(p.where, id, message.id, { text: 'Other', revision: message.revision }), /changed since/);
  await assert.rejects(editQueued(p.where, id, message.id, { text: ' ', revision: message.revision + 1 }), /needs a message/);
  await p.work(id);
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
  await assert.rejects(editQueued(p.where, id, message.id, { text: 'Late', revision: message.revision + 1 }), /no longer waiting/);
});

test('a waiting message can be removed, and only that one', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await send(p, id, 'Third');
  await removeQueued(p.where, id, readQueue(p.where, id).messages[0].id);
  assert.deepEqual(await p.texts(id), ['Third']);
  await p.work(id);
  assert.deepEqual(await p.requests(id), ['First', 'Third']);
});

test('waiting messages can be moved up and down, and start in the new order', async () => {
  const p = setup();
  const { id } = await p.start();
  for (const text of ['A', 'B', 'C']) await send(p, id, text);
  const [a, , c] = readQueue(p.where, id).messages;
  await moveQueued(p.where, id, c.id, 'up');
  assert.deepEqual(await p.texts(id), ['A', 'C', 'B']);
  await moveQueued(p.where, id, a.id, 'down');
  assert.deepEqual(await p.texts(id), ['C', 'A', 'B']);
  await moveQueued(p.where, id, c.id, 'up');
  assert.deepEqual(await p.texts(id), ['C', 'A', 'B'], 'the first stays first');
  await p.work(id);
  assert.deepEqual(await p.requests(id), ['First', 'C']);
});

// ---- Pausing ----

test('a failed turn pauses the queue with the reason; Resume carries on', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  p.agent.fail = true;
  await p.work(id);
  assert.equal(p.started.length, 1, 'nothing started after the failure');
  const { paused, messages } = readQueue(p.where, id);
  assert.equal(paused?.why, 'failed');
  assert.match(paused!.detail!, /exited with code 1/);
  assert.equal(messages.length, 1);

  p.agent.fail = false;
  await resumeQueue(p.where, id, p.deps);
  assert.equal(readQueue(p.where, id).paused, null);
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
});

test('a lost worker pauses the queue', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  p.alive.clear();
  await startQueued(p.where, p.deps);
  assert.equal(readQueue(p.where, id).paused?.why, 'failed');
  assert.equal(p.started.length, 1);
});

test('Stop pauses the queue, and nothing but Resume starts it again', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await stopSession(p.where, id, p.deps);
  assert.equal(readQueue(p.where, id).paused?.why, 'stopped');
  await startQueued(p.where, p.deps);
  assert.equal(p.started.length, 1);

  // Sending something else starts that alone; the queue keeps waiting, even after it finishes well.
  assert.equal((await send(p, id, 'Do this instead')).queued, false);
  assert.equal((await send(p, id, 'Third')).queued, true);
  await p.work(id);
  assert.deepEqual(await p.requests(id), ['First', 'Do this instead']);
  assert.deepEqual(await p.texts(id), ['Second', 'Third']);
  await resumeQueue(p.where, id, p.deps);
  assert.deepEqual(await p.requests(id), ['First', 'Do this instead', 'Second']);
});

test('a stop asked for while the turn was finishing well still pauses the queue', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  p.agent.during = async () => { const store = new SessionStore(p.where.dataDir); store.requestStop(id, 1); store.close(); };
  await p.work(id);
  assert.equal(readQueue(p.where, id).paused?.why, 'stopped');
  assert.equal(p.started.length, 1);
});

test('Stop between two turns holds the queue instead of finding nothing to stop', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  await stopSession(p.where, id, p.deps);
  await startQueued(p.where, p.deps);
  assert.equal(p.started.length, 1);
  assert.equal(readQueue(p.where, id).paused?.why, 'stopped');
  await assert.rejects(stopSession(p.where, id, p.deps), /nothing to stop/);
});

test('a stop that finds nothing to stop leaves the reason the queue is paused as it was', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  p.agent.fail = true;
  await p.work(id);
  const before = readQueue(p.where, id).paused;
  assert.deepEqual(before, { why: 'failed', detail: 'Codex exited with code 1' });
  await assert.rejects(stopSession(p.where, id, p.deps), /nothing to stop/);
  assert.deepEqual(readQueue(p.where, id).paused, before);
});

test('a stop that could not be confirmed keeps why the queue was paused; one that was says so', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  p.agent.fail = true;
  await p.work(id);
  const before = readQueue(p.where, id).paused;
  await send(p, id, 'Do this instead');
  await assert.rejects(stopSession(p.where, id, { ...p.deps, stopProcess: () => {} }), /could not confirm/);
  assert.deepEqual(readQueue(p.where, id).paused, before);
  await stopSession(p.where, id, p.deps);
  assert.equal(readQueue(p.where, id).paused?.why, 'stopped');
});

// ---- With the app closed ----

/** The worker had the first turn's result, could not confirm that its agent had exited, and has gone since. */
async function goneBeforeConfirming(p: ReturnType<typeof setup>) {
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run, settle: async () => false, settleRetryMs: 1 });
  await startQueued(p.where, p.deps);
  assert.equal(p.started.length, 1, 'its turn is still open, so it starts nothing');
  p.alive.clear();
  return id;
}

test('acp follow says that messages still wait, and why, when it ends with the queue paused', async () => {
  const p = setup();
  const id = await goneBeforeConfirming(p);
  const deps = { ...p.deps, startWorker: () => undefined, write: () => {} };
  await startQueued(p.where, deps);
  const { output } = await runSessionsCommand('sessions:follow', [id], p.where, deps);
  assert.match(output, /is done/);
  assert.match(output, /1 message still waiting\. Queue paused: the next message could not start \(.*could not start.*\)\. Carry on with: acp send \S+ --resume/);
  // Nothing waits any more: nothing to add.
  await removeQueued(p.where, id, readQueue(p.where, id).messages[0].id);
  assert.doesNotMatch((await runSessionsCommand('sessions:follow', [id], p.where, deps)).output, /waiting|paused/);
});

test('acp sessions starts what waits when no worker is left to', async () => {
  const p = setup();
  const id = await goneBeforeConfirming(p);
  const { output } = await runSessionsCommand('sessions:list', [id], p.where, { ...p.deps, write: () => {} });
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
  assert.match(output, /2\. Second {2}\(working\)/);
});

test('acp sessions starts only what it was asked about, not work of another project or thread', async () => {
  const p = setup();
  const id = await goneBeforeConfirming(p);
  const elsewhere = { ...setup().where, dataDir: p.where.dataDir };
  const acp = (where: typeof p.where, ...args: string[]) => runSessionsCommand('sessions:list', args, where, { ...p.deps, write: () => {} });
  assert.match((await acp(elsewhere)).output, /No sessions in this project/);
  assert.equal((await acp(elsewhere, 'no-such-thread')).exitCode, 1);
  assert.equal((await acp(p.where, 'no-such-thread')).exitCode, 1);
  assert.deepEqual(await p.requests(id), ['First'], 'nothing was started');
  // Every project was asked about here.
  await acp(elsewhere, '--all');
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
});

test('why a queue made in the terminal is paused is true when the app was only opened, too', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  const deps = await restart(p);
  watchQueues(p.where, deps)();
  const { output } = await runSessionsCommand('sessions:list', [id], p.where, { ...p.deps, write: () => {} });
  assert.match(output, /Queue paused: this was queued before acp or this computer last started/);
});

// ---- Restart, and nothing lost or sent twice ----

test('once the server is stopping, its watch starts nothing, not even in a look already under way', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  assert.equal(p.started.length, 1);
  // A look already under way when the stop comes ends before starting anything.
  await startQueued(p.where, p.deps, () => true);
  assert.equal(p.started.length, 1);
  assert.deepEqual(await p.texts(id), ['Second']);
  // A watch stopped before its next look never takes one.
  const stop = watchQueues(p.where, p.deps, 5);
  stop();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(p.started.length, 1);
  assert.deepEqual(await p.texts(id), ['Second']);
});

test('a watch stopped while its look is starting a message starts no other after it', async () => {
  const p = setup();
  const one = await p.start('One');
  const two = await p.start('Two');
  await send(p, one.id, 'One more');
  await send(p, two.id, 'Two more');
  await runTurn(p.where, one.id, { run: p.run });
  await runTurn(p.where, two.id, { run: p.run });
  let stop: () => void = () => {};
  const startWorker = p.deps.startWorker;
  // The first start stops the watch, as the server's close would mid-look.
  const deps: SessionDeps = { ...p.deps, startWorker: (...args) => { stop(); return startWorker(...args); } };
  stop = watchQueues(p.where, deps, 5);
  for (const until = Date.now() + 10_000; p.started.length < 3 && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 10));
  await new Promise(resolve => setTimeout(resolve, 300));
  stop();
  assert.equal(p.started.length, 3, 'two first turns, then one queued message and no more');
});

test('a watch stopped while a message it took is still being prepared starts no turn for it', async () => {
  const p = setup({ claude: true });
  const { id } = await p.start();
  await send(p, id, 'For Claude', { agent: 'claude' });
  await runTurn(p.where, id, { run: p.run });
  let stop: () => void = () => {};
  let checked = false;
  // Moving to another agent first checks it is ready: a real wait, during which the server is asked to close.
  const deps: SessionDeps = { ...p.deps, run: async (binary, args, opts) => { if (binary === 'claude' && args[0] === '--version') { checked = true; stop(); } return p.run(binary, args, opts); } };
  stop = watchQueues(p.where, deps, 5);
  for (const until = Date.now() + 10_000; !checked && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(checked, 'the watch took the message');
  await new Promise(resolve => setTimeout(resolve, 300));
  stop();
  assert.equal(p.started.length, 1, 'no worker for the message');
  assert.deepEqual(await p.requests(id), ['First']);
  assert.deepEqual(await p.texts(id), ['For Claude'], 'the message still waits');
});

test('a server that starts stopping while an admitted turn is prepared takes the turn back and starts no worker', async () => {
  const p = setup();
  const { id } = await p.start();
  await runTurn(p.where, id, { run: p.run });
  let halted = false;
  // The check before admission passes; the stop comes while the turn is prepared.
  const sent = sendFollowUp(p.where, id, 'Next', p.deps, { halted: () => halted, prepare: async () => { halted = true; } });
  await assert.rejects(sent, /shut down before this message started/);
  assert.equal(p.started.length, 1, 'no worker for the taken-back turn');
  assert.deepEqual(await p.requests(id), ['First'], 'the admitted turn was taken back');
});

test('after a restart the queue is still there, paused, until Resume', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await send(p, id, 'Third');
  const deps = await restart(p);
  watchQueues(p.where, deps)();
  await p.work(id);
  assert.equal(p.started.length, 1);
  assert.equal(readQueue(p.where, id).paused?.why, 'restarted');
  assert.deepEqual(await p.texts(id), ['Second', 'Third']);
  await resumeQueue(p.where, id, deps);
  await runTurn(p.where, id, { run: p.run });
  await startQueued(p.where, deps);
  assert.deepEqual(await p.requests(id), ['First', 'Second', 'Third'], 'one Resume is enough');
});

// Every way a message can come to start after the computer restarted. None of
// these may start the one that waited, whichever turn ran since.
const waysIn: Record<string, (p: ReturnType<typeof setup>, id: string, deps: SessionDeps) => Promise<unknown>> = {
  'the server or another thread looking for work': (p, _id, deps) => startQueued(p.where, deps),
  'a plain acp send, whose worker then looks at the queue': async (p, id, deps) => {
    await sendFollowUp(p.where, id, 'Now', deps);
    await runSessionsCommand('sessions:work', [id], p.where, { ...deps, write: () => {} });
  },
  'a message sent from the app': async (p, id, deps) => {
    await send({ ...p, deps }, id, 'Now');
    await runSessionsCommand('sessions:work', [id], p.where, { ...deps, write: () => {} });
  },
  'a message queued from the terminal while a new turn works': async (p, id, deps) => {
    await sendFollowUp(p.where, id, 'Now', deps);
    await runSessionsCommand('sessions:send', [id, '--queue', 'Later'], p.where, { ...deps, write: () => {} });
    await runSessionsCommand('sessions:work', [id], p.where, { ...deps, write: () => {} });
  },
  'an edit, then a look for work': async (p, id, deps) => {
    const [head] = readQueue(p.where, id).messages;
    await editQueued(p.where, id, head.id, { text: 'Second', revision: head.revision });
    await startQueued(p.where, deps);
  },
  'stopping another thread': async (p, _id, deps) => {
    const other = await startSession(p.where, { agent: 'codex', request: 'Other', mode: 'ask' }, deps);
    await runSessionsCommand('sessions:stop', [other.id], p.where, { ...deps, write: () => {} });
  },
};
for (const [way, act] of Object.entries(waysIn)) {
  test(`work queued before a restart waits for Resume: ${way}`, async () => {
    const p = setup();
    const { id } = await p.start();
    await send(p, id, 'Second');
    await runTurn(p.where, id, { run: p.run });
    const deps = await restart(p);
    await act(p, id, deps);
    assert.ok((await p.texts(id)).includes('Second'), 'it still waits');
    assert.ok(!(await p.requests(id)).includes('Second'), 'it did not start');
    assert.equal(readQueue(p.where, id).paused?.why, 'restarted');
  });
}

test('acp follow ends, rather than waiting for a queue a restart has paused', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  const session = await followSession(p.where, id, () => {}, givingUpAfter(5000, await restart(p)));
  assert.equal(session.status, 'done');
});

test('acp follow starts the next message when the worker that should have is gone', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  // The worker has a good result but cannot confirm that its agent exited, so
  // it leaves the turn open, starts nothing and goes.
  await runTurn(p.where, id, { run: p.run, settle: async () => false, settleRetryMs: 1 });
  await startQueued(p.where, p.deps);
  p.alive.clear();
  const startWorker: SessionDeps['startWorker'] = (session, turn, launch) => {
    const pid = p.deps.startWorker(session, turn, launch);
    setTimeout(() => void p.work(session), 1);
    return pid;
  };
  const result = await runSessionsCommand('sessions:follow', [id], p.where, { ...givingUpAfter(15_000, { ...p.deps, startWorker }), write: () => {} });
  assert.match(result.output, /is done/);
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
  assert.deepEqual(await p.texts(id), []);
});

test('acp follow keeps printing while a start is still busy, and does not leave before that start is over', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  // This thread's message starts at once; checking the agent of another thread's message then takes long.
  let release = () => {};
  const slowCheck = new Promise<void>(resolve => { release = resolve; });
  let starts = 0;
  let printed = '';
  let left = false;
  let before = '';
  const following = followSession(p.where, id, text => { printed += text; }, {
    ...givingUpAfter(30_000, p.deps),
    startNext: async () => {
      starts++;
      before = printed;
      await startQueued(p.where, p.deps);
      await runTurn(p.where, id, { run: p.run });
      await slowCheck;
    },
  }).finally(() => { left = true; });
  const until = Date.now() + 10_000;
  while (Date.now() < until && (starts === 0 || printed === before)) await new Promise(resolve => setTimeout(resolve, 5));
  const shown = printed !== before;
  await new Promise(resolve => setTimeout(resolve, 50));
  const leftEarly = left;
  // Sent while the start is still busy: the answer has to be about this turn, not the one before it.
  await send(p, id, 'Third');
  await runTurn(p.where, id, { run: p.run });
  release();
  const session = await following;
  assert.ok(shown, 'the second turn was printed while the start was busy');
  assert.equal(leftEarly, false, 'leaving would cut off the start of the other message');
  assert.equal(starts, 1);
  assert.equal(session.turns, 3);
});

test('a message edited while acp follow is starting it starts with the new words, and the queue is not paused', async () => {
  const p = setup({ claude: true });
  const { id } = await p.start();
  await send(p, id, 'Old words', { agent: 'claude' });
  await runTurn(p.where, id, { run: p.run });
  const [head] = readQueue(p.where, id).messages;
  let edited = false;
  const deps: SessionDeps = {
    ...p.deps,
    // The check of the other agent comes after the message was chosen and before its turn opens.
    run: async (binary, args, opts) => {
      if (binary === 'claude' && !edited) {
        edited = true;
        await editQueued(p.where, id, head.id, { text: 'New words', revision: head.revision });
      }
      return p.run(binary, args, opts);
    },
    startWorker: (session, turn, launch) => {
      const pid = p.deps.startWorker(session, turn, launch);
      setTimeout(() => void p.work(session), 1);
      return pid;
    },
  };
  const result = await runSessionsCommand('sessions:follow', [id], p.where, { ...givingUpAfter(15_000, deps), write: () => {} });
  assert.ok(edited);
  assert.match(result.output, /is done/);
  assert.deepEqual(await p.requests(id), ['First', 'New words']);
  assert.equal(readQueue(p.where, id).paused, null);
});

test('a queue resumed since the restart is not paused by a process that looked before', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  const deps = await restart(p);
  const store = new SessionStore(p.where.dataDir);
  const other = new SessionStore(p.where.dataDir);
  const look = store.queue.agreedBefore.bind(store.queue);
  let looks = 0;
  store.queue.agreedBefore = time => {
    const found = look(time);
    // Another process resumes it after this one's first look, before it has the lock.
    if (++looks === 1) { assert.deepEqual(found, [id]); other.queue.resume(id); }
    return found;
  };
  store.settleQueues(deps.restartedAt!());
  store.close();
  other.close();
  assert.equal(readQueue(p.where, id).paused, null);
});

test('acp dying between taking a message and its worker puts the message back first, paused', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await send(p, id, 'Third');
  await runTurn(p.where, id, { run: p.run });
  const [head] = readQueue(p.where, id).messages;
  const store = new SessionStore(p.where.dataDir);
  // The process that takes it is 999999, which is not running.
  store.openTurn(id, 'Second', 3, {}, 999_999, { id: head.id, revision: head.revision });
  store.close();
  assert.deepEqual(await p.texts(id), ['Third'], 'taken: it shows as the open turn, not in the queue');

  const deps = { ...p.deps, isRunning: (pid: number) => pid !== 999_999 };
  await listSessions(p.where, deps);
  assert.deepEqual(await p.texts(id), ['Second', 'Third']);
  assert.equal(readQueue(p.where, id).paused?.why, 'not-started');
  assert.deepEqual(await p.requests(id), ['First'], 'the turn that never ran is taken back');
  assert.equal((await showSession(p.where, id, deps)).session.status, 'done');
  await resumeQueue(p.where, id, deps);
  await p.work(id);
  assert.deepEqual(p.inputs.slice(1), ['Second'], 'sent once');
});

test('a worker left from an earlier launch cannot take, or run, the turn that has its number now', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Old words');
  await runTurn(p.where, id, { run: p.run });
  const [head] = readQueue(p.where, id).messages;
  const store = new SessionStore(p.where.dataDir);
  // Its launcher is not running, so the message goes back; its worker is, and has read the turn.
  const stale = store.openTurn(id, 'Old words', 3, {}, 999_999, { id: head.id, revision: head.revision });
  const deps = { ...p.deps, isRunning: (pid: number) => pid !== 999_999 };
  await listSessions(p.where, deps);
  await editQueued(p.where, id, head.id, { text: 'New words', revision: head.revision });
  await resumeQueue(p.where, id, deps);
  assert.equal(store.get(id)!.turns, stale.turns, 'the number is used again');

  assert.equal(store.adopt(id, 2, 999_998, stale.launch), false);
  store.close();
  await runTurn(p.where, id, { run: p.run }, 2, stale.launch);
  assert.equal(p.inputs.length, 1, 'the old worker runs nothing');
  await runTurn(p.where, id, { run: p.run }, 2, p.launches.at(-1));
  assert.deepEqual(p.inputs.slice(1), ['New words']);
  assert.deepEqual(await p.texts(id), []);
});

/** Ends the open turn as an acp from before the queue does: it frees the thread, and says nothing about what waits. */
function endedByOlderAcp(p: ReturnType<typeof setup>, id: string, outcome: string, reason: string | null = null) {
  const db = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  db.prepare('UPDATE session_turns SET ended_at=?,outcome=? WHERE session_id=? AND ended_at IS NULL').run(new Date().toISOString(), outcome, id);
  db.prepare('UPDATE sessions SET status=?,reason=?,pid=NULL WHERE id=?').run(outcome, reason, id);
  db.prepare('DELETE FROM session_workers WHERE session_id=?').run(id);
  db.close();
}
/** Times are kept to the millisecond, so what comes next is certainly later. */
const later = () => new Promise(resolve => setTimeout(resolve, 3));

for (const [outcome, left, why] of [['needs you', ['Second', 'Third'], 'not-started'], ['stopped', ['Third'], 'stopped'], ['done', [], undefined]] as const) {
  test(`a queued message whose turn an older acp ended as ${outcome}: ${why ? 'nothing starts until Resume' : 'the next one starts'}`, async () => {
    const p = setup();
    const { id } = await p.start();
    await send(p, id, 'Second');
    await send(p, id, 'Third');
    await p.work(id);
    await later();
    endedByOlderAcp(p, id, outcome);
    await startQueued(p.where, p.deps);
    assert.deepEqual(await p.texts(id), left);
    assert.equal(p.started.length, why ? 2 : 3);
    assert.equal(readQueue(p.where, id).paused?.why, why);
    if (outcome === 'needs you') assert.match(readQueue(p.where, id).paused!.detail!, /turn 2/i);
    if (!why) return;
    await resumeQueue(p.where, id, p.deps);
    await startQueued(p.where, p.deps);
    assert.equal(p.started.length, 3, 'Resume carries on');
    assert.equal((await p.requests(id)).at(-1), left[0]);
    assert.equal(readQueue(p.where, id).paused, null);
  });
}

for (const [outcome, why, reason] of [['stopped', 'stopped', null], ['needs you', 'failed', 'The agent asked a question']] as const) {
  test(`an ordinary turn an older acp ended as ${outcome} pauses what waited behind it`, async () => {
    const p = setup();
    const { id } = await p.start();
    await send(p, id, 'Second');
    await later();
    endedByOlderAcp(p, id, outcome, reason);
    await startQueued(p.where, p.deps);
    assert.equal(p.started.length, 1);
    assert.deepEqual(readQueue(p.where, id).paused, { why, detail: reason });
    await resumeQueue(p.where, id, p.deps);
    assert.deepEqual(await p.requests(id), ['First', 'Second']);
  });
}

/** A queue whose first message, "Second", may have run already: an older acp ended the turn it was for. */
async function mayHaveRun() {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await send(p, id, 'Third');
  await p.work(id);
  await later();
  endedByOlderAcp(p, id, 'needs you');
  await startQueued(p.where, p.deps);
  assert.match(readQueue(p.where, id).paused!.detail!, CHECK);
  return { p, id };
}
const CHECK = /turn 2, which was for "Second"\. Check whether it ran before you resume/;

test('the warning quotes what the earlier turn was sent, not what the message says since an edit', async () => {
  const { p, id } = await mayHaveRun();
  const [second] = readQueue(p.where, id).messages;
  await editQueued(p.where, id, second.id, { text: 'Something else', revision: second.revision });
  assert.equal((await p.texts(id))[0], 'Something else');
  assert.match(readQueue(p.where, id).paused!.detail!, CHECK);
});

for (const [how, why, end] of [
  ['fails', 'failed', async (p, id) => { p.agent.fail = true; await p.work(id); p.agent.fail = false; }],
  ['is stopped', 'stopped', async (p, id) => { await stopSession(p.where, id, p.deps); }],
] as Array<[string, string, (p: ReturnType<typeof setup>, id: string) => Promise<void>]>) {
  test(`the warning that a message may have run stays when another turn ${how}, until Resume`, async () => {
    const { p, id } = await mayHaveRun();
    await send(p, id, 'Do this instead');
    await end(p, id);
    const { paused } = readQueue(p.where, id);
    assert.equal(paused!.why, why);
    assert.match(paused!.detail!, CHECK);
    if (why === 'failed') assert.match(paused!.detail!, /exited with code 1/, 'the newer reason is shown with it');
    await resumeQueue(p.where, id, p.deps);
    await stopSession(p.where, id, p.deps);
    assert.deepEqual(readQueue(p.where, id).paused, { why: 'stopped', detail: null });
  });
}

test('the warning that a message may have run goes with that message, and with no other', async () => {
  const { p, id } = await mayHaveRun();
  const [second, third] = readQueue(p.where, id).messages;
  await send(p, id, 'Do this instead');
  await stopSession(p.where, id, p.deps);
  await moveQueued(p.where, id, second.id, 'down');
  assert.match(readQueue(p.where, id).paused!.detail!, CHECK, 'it names the message, wherever that is now');
  await removeQueued(p.where, id, second.id);
  assert.deepEqual(readQueue(p.where, id).messages.map(message => message.id), [third.id]);
  assert.deepEqual(readQueue(p.where, id).paused, { why: 'stopped', detail: null });
});

test('a queue made before messages could carry a warning is brought up to date', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  const db = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  db.exec('ALTER TABLE session_queue DROP COLUMN may_have_run');
  db.close();
  // Showing a paused queue and resuming it are what read and write the column.
  await stopSession(p.where, id, p.deps);
  assert.deepEqual(readQueue(p.where, id).paused, { why: 'stopped', detail: null });
  await resumeQueue(p.where, id, p.deps);
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
});

/** What the pause itself says, which is all an acp from before the warning was kept with its message reads. */
function pauseRow(p: ReturnType<typeof setup>, id: string): string | null | undefined {
  const db = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  try { return (db.prepare('SELECT detail FROM session_queue_pauses WHERE session_id=?').get(id) as { detail: string | null } | undefined)?.detail; } finally { db.close(); }
}

test('a warning from before it was kept with its message survives the upgrade and a newer pause', async () => {
  const { p, id } = await mayHaveRun();
  const db = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  db.exec('ALTER TABLE session_queue DROP COLUMN may_have_run');
  db.prepare('UPDATE session_queue_pauses SET detail=? WHERE session_id=?').run('An older acp ended turn 2, which was for the first message here. Check whether it ran before you resume', id);
  db.close();
  assert.match(readQueue(p.where, id).paused!.detail!, CHECK);
  await send(p, id, 'Do this instead');
  p.agent.fail = true;
  await p.work(id);
  const { detail } = readQueue(p.where, id).paused!;
  assert.match(detail!, /exited with code 1/);
  assert.match(detail!, CHECK);
  assert.equal(detail!.split('An older acp').length, 2, 'said once');
});

test('on upgrade an old warning goes to the message it is about, not to one ahead of it that begins the same', async () => {
  const { p, id } = await mayHaveRun();
  // Keeps the thread busy, so the next one waits.
  await send(p, id, 'Do this instead');
  await send(p, id, 'Sec');
  const short = readQueue(p.where, id).messages.find(message => message.text === 'Sec')!;
  await moveQueued(p.where, id, short.id, 'up');
  await moveQueued(p.where, id, short.id, 'up');
  assert.deepEqual(await p.texts(id), ['Sec', 'Second', 'Third']);
  const db = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  db.exec('ALTER TABLE session_queue DROP COLUMN may_have_run');
  db.prepare('UPDATE session_queue_pauses SET detail=? WHERE session_id=?').run('An older acp ended turn 2, which was for the first message here. Check whether it ran before you resume', id);
  db.close();
  await removeQueued(p.where, id, short.id);
  assert.match(readQueue(p.where, id).paused!.detail!, CHECK, 'the short message did not carry it');
  await removeQueued(p.where, id, readQueue(p.where, id).messages[0].id);
  assert.equal(readQueue(p.where, id).paused!.detail, null, 'its own message did');
});

test('an acp that only reads the pause sees the warning too, until its message is removed', async () => {
  const { p, id } = await mayHaveRun();
  assert.match(pauseRow(p, id)!, CHECK);
  await send(p, id, 'Do this instead');
  p.agent.fail = true;
  await p.work(id);
  assert.match(pauseRow(p, id)!, /exited with code 1/);
  assert.match(pauseRow(p, id)!, CHECK);
  await removeQueued(p.where, id, readQueue(p.where, id).messages[0].id);
  assert.match(pauseRow(p, id)!, /exited with code 1/);
  assert.doesNotMatch(pauseRow(p, id)!, /older acp/);
});

test('a later turn that went well does not undo a stop an older acp left unsaid', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await later();
  endedByOlderAcp(p, id, 'stopped');
  const db = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  const now = new Date().toISOString();
  db.prepare("INSERT INTO session_turns(session_id,n,request,started_at,ended_at,outcome) VALUES(?,2,'Do this instead',?,?,'done')").run(id, now, now);
  db.prepare("UPDATE sessions SET status='done' WHERE id=?").run(id);
  db.close();
  await startQueued(p.where, p.deps);
  assert.equal(p.started.length, 1);
  assert.equal(readQueue(p.where, id).paused?.why, 'stopped');
});

test('Stop while a message is being started cancels that message and holds the rest', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await send(p, id, 'Third');
  await p.work(id);
  await stopSession(p.where, id, p.deps);
  assert.deepEqual((await showSession(p.where, id, p.deps)).turns.map(turn => [turn.request, turn.outcome]), [['First', 'done'], ['Second', 'stopped']]);
  assert.deepEqual(await p.texts(id), ['Third']);
  assert.equal(readQueue(p.where, id).paused?.why, 'stopped');
});

test('a worker that cannot start puts the message back, paused with the reason', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  await startQueued(p.where, { ...p.deps, startWorker: () => undefined });
  assert.deepEqual(await p.texts(id), ['Second']);
  assert.equal(readQueue(p.where, id).paused?.why, 'not-started');
  assert.match(readQueue(p.where, id).paused!.detail!, /could not start/);
  assert.deepEqual(await p.requests(id), ['First']);
});

test('dispatchers in two clients start a message once', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await send(p, id, 'Third');
  await runTurn(p.where, id, { run: p.run });
  await Promise.all([startQueued(p.where, p.deps), startQueued(p.where, { ...p.deps }), resumeQueue(p.where, id, p.deps)]);
  assert.equal(p.started.length, 2);
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
  assert.deepEqual(await p.texts(id), ['Third']);
});

test('two clients sending to an idle thread at once: one starts, the other waits', async () => {
  const p = setup();
  const { id } = await p.start();
  await p.work(id);
  const both = await Promise.all([send(p, id, 'A'), send(p, id, 'B')]);
  assert.deepEqual(both.map(sent => sent.queued).sort(), [false, true]);
  const waiting = await p.texts(id);
  assert.deepEqual([...(await p.requests(id)).slice(1), ...waiting].sort(), ['A', 'B'], 'neither was lost');
});

test('a message edited just as it is taken starts with the new words', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Old words');
  await runTurn(p.where, id, { run: p.run });
  const [head] = readQueue(p.where, id).messages;
  await editQueued(p.where, id, head.id, { text: 'New words', revision: head.revision });
  const store = new SessionStore(p.where.dataDir);
  assert.throws(() => store.openTurn(id, 'Old words', 3, {}, process.pid, { id: head.id, revision: head.revision }), /changed/);
  store.close();
  await startQueued(p.where, p.deps);
  assert.deepEqual(await p.requests(id), ['First', 'New words']);
});

// ---- The limit ----

test('a queued message waits for a free slot, and the thread idle longest goes first', async () => {
  const p = setup();
  const where = { ...p.where, limit: 1 };
  const a = await startSession(where, { agent: 'codex', request: 'A1', mode: 'ask' }, p.deps);
  await sendOrQueue(where, a.id, { text: 'A2' }, p.deps);
  await runTurn(where, a.id, { run: p.run });
  // Another thread took the only slot before A's next message could start.
  const b = await startSession(where, { agent: 'codex', request: 'B1', mode: 'ask' }, p.deps);
  await sendOrQueue(where, b.id, { text: 'B2' }, p.deps);
  await startQueued(where, p.deps);
  assert.deepEqual(await p.texts(a.id), ['A2']);
  assert.equal(readQueue(where, a.id).paused, null, 'waiting for a slot is not a pause');
  assert.equal((await sendOrQueue(where, a.id, { text: 'A3' }, p.deps)).queued, true, 'and later messages stay behind it');

  await new Promise(resolve => setTimeout(resolve, 5));
  await runTurn(where, b.id, { run: p.run });
  await startQueued(where, p.deps);
  assert.deepEqual(await p.requests(a.id), ['A1', 'A2']);
  assert.deepEqual(await p.requests(b.id), ['B1']);
  assert.equal((await listSessions(where, p.deps)).filter(session => session.status === 'working').length, 1);
});

// ---- Closing the thread ----

test('messages still queued when the thread is decided never run, and their text is kept', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  withDecisions(p.where.dataDir, store => store.save(id, { verdict: 'rejected', revision: 'abc', note: null, applied: [], at: new Date().toISOString() }));
  await startQueued(p.where, p.deps);
  assert.equal(p.started.length, 1);
  assert.deepEqual(await p.texts(id), ['Second']);
  await assert.rejects(resumeQueue(p.where, id, p.deps), /thread is closed/);
  await assert.rejects(send(p, id, 'Third'), /thread is closed/);
  await removeQueued(p.where, id, readQueue(p.where, id).messages[0].id);
  assert.deepEqual(await p.texts(id), []);
});

test('an approval recorded a moment before a message starts wins: the turn is refused under the same lock', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  const [head] = readQueue(p.where, id).messages;
  withDecisions(p.where.dataDir, store => store.begin(id, { revision: 'abc', note: null, applied: [], result: [], before: [] }));
  const store = new SessionStore(p.where.dataDir);
  assert.throws(() => store.openTurn(id, 'Second', 3, {}, process.pid, { id: head.id, revision: head.revision }), /thread is closed/);
  assert.equal(store.turns(id).length, 1);
  store.close();
  assert.deepEqual(await p.texts(id), ['Second']);
});

// ---- What a message carries ----

test('a queued message goes to the agent chosen for it, and an agent that is not ready pauses the queue', async () => {
  const p = setup({ claude: true });
  const { id } = await p.start();
  await send(p, id, 'For Claude', { agent: 'claude' });
  await send(p, id, 'Back to Codex', { agent: 'codex' });
  await assert.rejects(send(p, id, 'x', { agent: 'nobody' }), /Unknown agent/);
  await p.work(id);
  await p.work(id);
  await p.work(id);
  assert.deepEqual(p.agents, ['codex', 'claude', 'codex']);

  const q = setup();
  const other = await q.start();
  await assert.rejects(send(q, other.id, 'For Claude', { agent: 'claude' }), /not signed in/, 'said at once when it is known at once');
});

test('files that have gone by the time the message starts pause the queue and keep the message', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Look here', { context: { folders: ['docs'] } });
  fs.rmSync(path.join(p.root, 'docs'), { recursive: true });
  await p.work(id);
  const { paused, messages } = readQueue(p.where, id);
  assert.equal(paused?.why, 'not-started');
  assert.match(paused!.detail!, /no folder docs/);
  assert.equal(messages[0].text, 'Look here');
  assert.deepEqual(await p.requests(id), ['First']);
});

test('only what acp checked is kept of what was added to a queued message', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Look here', { context: { folders: ['docs/'], note: 'private words' } });
  const db = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  const row = db.prepare('SELECT * FROM session_queue').get() as Record<string, unknown>;
  db.close();
  assert.ok(!JSON.stringify(row).includes('private words'));
  assert.deepEqual(JSON.parse(row.context as string), { attachments: [], folders: ['docs'], skills: [], mcp: [] });
});

// ---- The server's watch ----

test('the server starts what waits when nothing else did, and stops watching when closed', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  const stop = watchQueues(p.where, p.deps, 5);
  for (let i = 0; i < 400 && p.started.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  stop();
  assert.equal(p.started.length, 2);
});

test('a server that starts while another process holds the database answers at once, and starts nothing until the queue is paused', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  await runTurn(p.where, id, { run: p.run });
  const deps = await restart(p);
  const holder = new DatabaseSync(path.join(p.where.dataDir, 'acp.sqlite'));
  holder.exec('BEGIN IMMEDIATE');
  const from = Date.now();
  const stop = watchQueues({ ...p.where, busyMs: 20 }, deps, 5);
  assert.ok(Date.now() - from < 2000, 'the server is not held up');
  await new Promise(resolve => setTimeout(resolve, 60));
  holder.exec('COMMIT');
  holder.close();
  for (let i = 0; i < 400 && !readQueue(p.where, id).paused; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 100));
  stop();
  assert.equal(readQueue(p.where, id).paused?.why, 'restarted');
  assert.equal(p.started.length, 1);
});

// ---- The terminal ----

test('acp send --queue waits behind the running turn, --resume carries on, and acp sessions lists what waits', async () => {
  const p = setup();
  const { id, name } = await p.start();
  const acp = (command: string, ...args: string[]) => runSessionsCommand(command, args, p.where, { ...p.deps, write: () => {} });
  assert.equal((await acp('sessions:send', name, 'Now')).exitCode, 1, 'without --queue it is refused, as before');
  const queued = await acp('sessions:send', name, '--queue', 'Second');
  assert.equal(queued.exitCode, 0);
  assert.match(queued.output, /Queued/);
  assert.match((await acp('sessions:list', name)).output, /Queued:\n\s+1\. Second/);

  await stopSession(p.where, id, p.deps);
  assert.match((await acp('sessions:list', name)).output, /Queue paused: you stopped the agent/);
  const resumed = await acp('sessions:send', name, '--resume');
  assert.equal(resumed.exitCode, 0);
  assert.deepEqual(await p.requests(id), ['First', 'Second']);
  assert.equal((await acp('sessions:send', name, '--resume')).exitCode, 1, 'nothing left to resume');
});

test('the background worker itself starts the next message, and acp follow stays until the queue is done', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  const work = () => runSessionsCommand('sessions:work', [id], p.where, { ...p.deps, write: () => {} });
  let output = '';
  const following = followSession(p.where, id, text => { output += text; }, givingUpAfter(60_000, p.deps));
  await work();
  assert.equal(p.started.length, 2);
  await work();
  assert.equal((await following).status, 'done');
  assert.match(output, /> First[\s\S]*> Second/);
});

// ---- The app's API ----

async function withApp(p: ReturnType<typeof setup>, use: (call: <T>(url: string, body?: unknown) => Promise<{ status: number; body: T }>, base: string) => Promise<void>) {
  const api = createAppApi({ ...p.where, version: '9.9.9' }, p.deps);
  const server = http.createServer(async (request, response) => {
    if (!(await api(request, response, new URL(request.url ?? '/', `http://${request.headers.host}`)))) { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/app`;
  try {
    await use(async <T>(url: string, body?: unknown) => {
      const reply = await fetch(base + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: reply.status, body: await reply.json() as T };
    }, base);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test('the app queues, edits, moves, removes and resumes, and a queued message keeps its files', async () => {
  const p = setup();
  await withApp(p, async call => {
    const { body: thread } = await call<ThreadSummary>('/threads', { agent: 'codex', request: 'First', mode: 'edit' });
    const at = `/threads/${thread.id}`;
    assert.equal((await call(`${at}/messages`, { text: 'Now' })).status, 409, 'a client that did not ask to wait is told');
    const { body: file } = await call<Attachment>('/attachments', { name: 'notes.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') });
    const sent = await call<SentMessage>(`${at}/messages`, { text: 'With a file', queue: true, context: { attachments: [file.id], folders: ['docs'] } });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.queued, true);
    assert.equal(sent.body.status, 'working');
    await call(`${at}/messages`, { text: 'B', queue: true });
    await call(`${at}/messages`, { text: 'C', queue: true });

    const { queue } = (await call<ThreadDetail>(at)).body;
    const [a, b, c] = queue.messages as QueuedMessage[];
    assert.deepEqual([a.context!.attachments[0].name, a.context!.folders, a.agent, a.agentName], ['notes.txt', ['docs'], 'codex', 'Codex']);
    assert.deepEqual((await call<ThreadQueue>(`${at}/queue/${c.id}/move`, { direction: 'up' })).body.messages.map(message => message.text), ['With a file', 'C', 'B']);
    assert.equal((await call(`${at}/queue/${c.id}/move`, { direction: 'sideways' })).status, 400);
    assert.equal((await call<ThreadQueue>(`${at}/queue/${c.id}/edit`, { text: 'C2', revision: c.revision })).body.messages[1].text, 'C2');
    assert.equal((await call(`${at}/queue/${c.id}/edit`, { text: 'C3', revision: c.revision })).status, 409);
    assert.equal((await call<ThreadQueue>(`${at}/queue/${b.id}/remove`, {})).body.messages.length, 2);
    assert.equal((await call(`${at}/queue/${b.id}/remove`, {})).status, 409);

    // Stop names the turn the person saw running.
    assert.equal((await call(`${at}/stop`, { turn: (await call<ThreadDetail>(at)).body.turns })).status, 200);
    assert.equal((await call<ThreadDetail>(at)).body.queue.paused?.why, 'stopped');
    const resumed = await call<ThreadQueue>(`${at}/queue/resume`, {});
    assert.deepEqual(resumed.body.messages.map(message => message.text), ['C2']);
    const detail = (await call<ThreadDetail>(at)).body;
    assert.equal(detail.turnsList[1].request, 'With a file', 'the page shows the person\'s own words');
    assert.equal(detail.turnsList[1].context!.attachments[0].name, 'notes.txt');
    assert.equal(fs.readFileSync(path.join(detail.worktree, '.acp/local/attachments', `${file.id}-notes.txt`), 'utf8'), 'hi');
  });
});

test('a message put back leaves nothing behind for the turn that takes its number', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Look at the docs', { context: { folders: ['docs'] } });
  await runTurn(p.where, id, { run: p.run });
  await startQueued(p.where, { ...p.deps, startWorker: () => undefined });
  await removeQueued(p.where, id, readQueue(p.where, id).messages[0].id);
  await sendFollowUp(p.where, id, 'Something else', p.deps);
  await withApp(p, async call => {
    const [, turn] = (await call<ThreadDetail>(`/threads/${id}`)).body.turnsList;
    assert.equal(turn.request, 'Something else');
    assert.equal(turn.context, null);
  });
});

test('the live stream carries the queue, so every open page shows the same one', async () => {
  const p = setup();
  await withApp(p, async (call, base) => {
    const { body: thread } = await call<ThreadSummary>('/threads', { agent: 'codex', request: 'First' });
    const response = await fetch(`${base}/threads/${thread.id}/events`, { signal: AbortSignal.timeout(5000) });
    const reader = response.body!.getReader();
    let text = '';
    const queues: string[][] = [];
    let sent = false;
    while (!queues.some(queue => queue.length === 1)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
      const blocks = text.split('\n\n');
      text = blocks.pop()!;
      for (const block of blocks) {
        const data = block.split('\n').find(line => line.startsWith('data: '))?.slice(6);
        const message = data ? JSON.parse(data) as StreamMessage : undefined;
        if (message?.type === 'thread') queues.push(message.queue.messages.map(item => item.text));
      }
      if (!sent) { sent = true; await call(`/threads/${thread.id}/messages`, { text: 'Second', queue: true }); }
    }
    await reader.cancel().catch(() => {});
    assert.deepEqual(queues.at(-1), ['Second']);
  });
});

test('the review says how many queued messages a decision leaves unsent', async () => {
  const p = setup();
  p.agent.edit = cwd => fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nworld\n');
  await withApp(p, async call => {
    const { body: thread } = await call<ThreadSummary>('/threads', { agent: 'codex', request: 'First', mode: 'edit' });
    await call(`/threads/${thread.id}/messages`, { text: 'Second', queue: true });
    await runTurn(p.where, thread.id, { run: p.run });
    const { body: review } = await call<Review>(`/threads/${thread.id}/review`);
    assert.equal(review.queued, 1);
    const decided = await call<Review>(`/threads/${thread.id}/decision`, { verdict: 'approved', revision: review.changes.revision });
    assert.equal(decided.status, 200);
    await startQueued(p.where, p.deps);
    const detail = (await call<ThreadDetail>(`/threads/${thread.id}`)).body;
    assert.equal(detail.turns, 1);
    assert.deepEqual(detail.queue.messages.map(message => message.text), ['Second'], 'the text can still be copied');
    assert.equal((await call(`/threads/${thread.id}/queue/resume`, {})).status, 409);
  });
});

test('a queued turn that ran whole while an approval was being prepared refuses that approval', async () => {
  const p = setup();
  p.agent.edit = cwd => fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nworld\n');
  let looks = -1;
  // Asked once per look at the session. The approval has read the changes by its second look.
  p.deps.restartedAt = () => {
    if (looks >= 0 && ++looks === 2) {
      const store = new SessionStore(p.where.dataDir);
      const [session] = store.list();
      store.openTurn(session.id, 'Second', 3);
      fs.writeFileSync(path.join(session.worktree, 'README.md'), 'hello\nlater\n');
      store.needsYou(session.id, 'ended', 2);
      store.close();
    }
    return 0;
  };
  await withApp(p, async call => {
    const { body: thread } = await call<ThreadSummary>('/threads', { agent: 'codex', request: 'First', mode: 'edit' });
    await runTurn(p.where, thread.id, { run: p.run });
    const { body: review } = await call<Review>(`/threads/${thread.id}/review`);
    looks = 0;
    const decided = await call<{ error: string }>(`/threads/${thread.id}/decision`, { verdict: 'approved', revision: review.changes.revision });
    looks = -1;
    assert.equal(decided.status, 409);
    assert.match(decided.body.error, /Review its new changes/);
    assert.equal(fs.readFileSync(path.join(p.root, 'README.md'), 'utf8'), 'hello\n', 'nothing was written');
    const again = await call<Review>(`/threads/${thread.id}/review`);
    assert.equal(again.body.decision, null);
    // The refusal let go of the project's approval lock: the new changes can be approved at once.
    const approved = await call(`/threads/${thread.id}/decision`, { verdict: 'approved', revision: again.body.changes.revision });
    assert.equal(approved.status, 200);
    assert.equal(fs.readFileSync(path.join(p.root, 'README.md'), 'utf8'), 'hello\nlater\n');
  });
});

// ---- What a page keeps ----

test('every change to a queue raises its version, and a page keeps the newer of two', async () => {
  const p = setup();
  const { id } = await p.start();
  const versions = [readQueue(p.where, id).version];
  const seen = () => versions.push(readQueue(p.where, id).version);
  await send(p, id, 'A'); seen();
  await send(p, id, 'B'); seen();
  const [a, b] = readQueue(p.where, id).messages;
  await editQueued(p.where, id, a.id, { text: 'A2', revision: a.revision }); seen();
  await moveQueued(p.where, id, b.id, 'up'); seen();
  await removeQueued(p.where, id, b.id); seen();
  await stopSession(p.where, id, p.deps); seen();
  await resumeQueue(p.where, id, p.deps); seen();
  assert.deepEqual(versions, [...new Set(versions)].sort((x, y) => x - y));

  const older = { version: 3, messages: [], paused: null };
  const newer = { version: 4, messages: [], paused: null };
  assert.equal(newerQueue(newer, older), newer, 'a late answer does not replace what the stream brought');
  assert.equal(newerQueue(older, newer), newer);
});

test('a saved edit closes only the draft it was given', () => {
  const sent = { id: 'q-1', revision: 1, text: 'Mine' };
  const queue = { version: 2, paused: null, messages: [{ id: 'q-1', revision: 2, text: 'Mine', context: null, agent: 'codex', agentName: 'Codex', addedAt: '' }] };
  assert.equal(savedDraft(sent, sent, queue), null);
  assert.deepEqual(savedDraft({ ...sent, text: 'Mine and more' }, sent, queue), { id: 'q-1', revision: 2, text: 'Mine and more' }, 'typed while saving: kept, on top of what was saved');
  const other = { id: 'q-2', revision: 1, text: 'Other' };
  assert.equal(savedDraft(other, sent, queue), other);
});

test('a turn that another acp opens just after the queue is held is not stopped', async () => {
  const p = setup();
  const { id } = await p.start();
  await send(p, id, 'Second');
  const file = path.join(p.where.dataDir, 'acp.sqlite');
  const pause = SessionQueue.prototype.pause;
  // Between the two reads in stopSession, another acp ends turn 1 and opens turn 2.
  SessionQueue.prototype.pause = function (this: SessionQueue, ...args: Parameters<typeof pause>) {
    pause.apply(this, args);
    const db = new DatabaseSync(file);
    db.prepare("UPDATE session_turns SET ended_at='x', outcome='done' WHERE session_id=? AND n=1").run(id);
    db.prepare("INSERT INTO session_turns(session_id, n, request, started_at) VALUES(?, 2, 'other', 'x')").run(id);
    db.close();
  } as typeof pause;
  let stopped = 0;
  try {
    await assert.rejects(stopSession(p.where, id, { ...p.deps, stopProcess: () => { stopped++; } }, { turn: 1 }), /turn 2, not turn 1, so nothing was stopped/);
  } finally { SessionQueue.prototype.pause = pause; }
  assert.equal(stopped, 0, 'no program was stopped');
  const db = new DatabaseSync(file);
  const row = db.prepare('SELECT stopping FROM sessions WHERE id=?').get(id) as { stopping: unknown };
  db.close();
  assert.ok(!row.stopping, 'the newer turn is not marked to stop');
});
