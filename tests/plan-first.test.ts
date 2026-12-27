import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createAppApi } from '../src/app/api.js';
import type { ThreadSummary } from '../src/app/contracts.js';
import { loadCatalog } from '../src/design/skills.js';
import type { CommandResult, CommandRunner } from '../src/providers/detect.js';
import { askTool } from '../src/sessions/ask.js';
import { runSessionsCommand } from '../src/sessions/cli.js';
import { answerQuestion, goAhead, readQueue, sendMessage, sendOrQueue, startQueued } from '../src/sessions/queue.js';
import { followSession, startSession, stopSession, type SessionDeps } from '../src/sessions/service.js';
import { SessionStore } from '../src/sessions/store.js';
import { readEvents, runTurn } from '../src/sessions/worker.js';

const ok = (stdout = '', code: number | null = 0): CommandResult => ({ code, stdout, stderr: '', missing: false });
const roots: string[] = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

function setup() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-plan-')));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const where = { root, worktreeDir: path.join(root, 'worktrees'), dataDir: path.join(root, '.data') };
  /** Each turn the agent ran: what it was sent, and whether it could write. */
  const ran: Array<{ input: string; canEdit: boolean }> = [];
  const agent = { during: undefined as (() => void) | undefined, code: 0 };
  const run: CommandRunner = async (binary, args, opts = {}) => {
    const key = `${binary} ${args.join(' ')}`;
    if (key === 'codex --version') return ok('codex-cli 0.160.0');
    if (key === 'codex login status') return ok('Logged in using ChatGPT\n');
    if (opts.input === undefined) return { ...ok(), code: null, missing: true };
    const [write, read] = [/workspace-write/.test(key), /read-only/.test(key)];
    assert.notEqual(write, read, 'the sandbox is always named');
    ran.push({ input: opts.input, canEdit: write });
    const during = agent.during;
    agent.during = undefined;
    during?.();
    const out = [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'item.completed', item: { type: 'agent_message', text: '1. Change the README.' } }].map(line => `${JSON.stringify(line)}\n`).join('');
    opts.onStdout?.(out);
    return ok(out, agent.code);
  };
  const alive = new Set<number>([process.pid]);
  let pid = 5000;
  const deps: SessionDeps = { run, startWorker: () => { alive.add(++pid); return pid; }, stopProcess: target => { alive.delete(target); }, isAlive: target => alive.has(target), pollMs: 1, stopGraceMs: 20 };
  const get = (id: string) => { const store = new SessionStore(where.dataDir); try { return store.get(id)!; } finally { store.close(); } };
  const work = async (id: string) => { await runTurn(where, id, { run }); await startQueued(where, deps); };
  const start = () => startSession(where, { agent: 'codex', request: 'Fix the title', mode: 'edit', planFirst: true }, deps);
  /** A thread whose plan is ready. */
  const planned = async () => { const { id } = await start(); await work(id); return id; };
  const cmd = (command: string, ...args: string[]) => runSessionsCommand(command, args, where, { ...deps, write: () => {}, pollMs: 1 });
  return { where, deps, agent, ran, get, work, start, planned, cmd };
}

test('the plan is written without being able to change files, and only the go-ahead lets the agent edit', async () => {
  const p = setup();
  const id = await p.planned();
  assert.equal(p.ran[0].canEdit, false);
  assert.match(p.ran[0].input, /Plan first/);
  const waiting = p.get(id);
  assert.equal(waiting.status, 'needs you');
  assert.equal(waiting.plan, 'ready');
  assert.equal(waiting.mode, 'ask', 'also read-only to an acp that does not know plans');
  assert.match(waiting.reason!, /plan is ready/i);
  assert.match(waiting.checkpoint!.next, /go ahead/i);

  const going = await goAhead(p.where, id, waiting.turns, p.deps);
  assert.equal(going.status, 'working');
  assert.equal(going.plan, undefined);
  await p.work(id);
  assert.equal(p.ran[1].canEdit, true);
  assert.match(p.ran[1].input, /Go ahead with the plan/);
  assert.doesNotMatch(p.ran[1].input, /do not change/i);
  assert.equal(p.get(id).status, 'done');

  await sendMessage(p.where, id, { text: 'And the footer' }, p.deps);
  await p.work(id);
  assert.equal(p.ran[2].canEdit, true, 'the thread goes on as one that may edit');
});

test('a message about the plan gets a new plan, still without editing', async () => {
  const p = setup();
  const id = await p.planned();
  const sent = await sendOrQueue(p.where, id, { text: 'Keep the subtitle' }, p.deps);
  assert.equal(sent.queued, false);
  assert.equal(p.get(id).plan, 'writing');
  await p.work(id);
  assert.equal(p.ran[1].canEdit, false);
  assert.match(p.ran[1].input, /Keep the subtitle[\s\S]*whole plan/);
  assert.equal(p.get(id).plan, 'ready');
  // The person had only seen the first plan.
  await assert.rejects(goAhead(p.where, id, 1, p.deps), /plan has changed/);
  await goAhead(p.where, id, 2, p.deps);
  await p.work(id);
  assert.equal(p.ran[2].canEdit, true);
});

test('the go-ahead is refused without a finished plan, and counts once', async () => {
  const p = setup();
  const { id } = await p.start();
  await assert.rejects(goAhead(p.where, id, 1, p.deps), /still working/);
  p.agent.code = 1;
  await p.work(id);
  assert.equal(p.get(id).reason, 'Codex exited with code 1');
  await assert.rejects(goAhead(p.where, id, 1, p.deps), /no plan/);
  p.agent.code = 0;
  await sendMessage(p.where, id, { text: 'Try again' }, p.deps);
  await p.work(id);
  assert.equal(p.ran[1].canEdit, false, 'a failed plan is not a go-ahead');
  await goAhead(p.where, id, 2, p.deps);
  await assert.rejects(goAhead(p.where, id, 2, p.deps), /still working/);
  await p.work(id);
  await assert.rejects(goAhead(p.where, id, 3, p.deps), /no plan/);
});

test('a stopped plan stays a plan', async () => {
  const p = setup();
  const { id } = await p.start();
  await stopSession(p.where, id, p.deps);
  assert.equal(p.get(id).status, 'stopped');
  await sendMessage(p.where, id, { text: 'Smaller' }, p.deps);
  await p.work(id);
  assert.equal(p.ran[0].canEdit, false);
  assert.equal(p.get(id).plan, 'ready');
});

test('what waits in the queue starts after the go-ahead, not on the plan', async () => {
  const p = setup();
  const { id } = await p.start();
  assert.equal((await sendOrQueue(p.where, id, { text: 'Then add a test' }, p.deps)).queued, true);
  await p.work(id);
  assert.equal(readQueue(p.where, id).paused, null);
  assert.equal(p.get(id).plan, 'ready');
  let looks = 0;
  const giveUp = { ...p.deps, restartedAt: () => { if (++looks > 50) throw new Error('acp follow kept waiting'); return 0; } };
  assert.equal((await followSession(p.where, id, () => {}, giveUp)).status, 'needs you');
  // Words about the plan do not wait behind it.
  assert.equal((await sendOrQueue(p.where, id, { text: 'Shorter' }, p.deps)).queued, false);
  await p.work(id);
  await goAhead(p.where, id, 2, p.deps);
  await p.work(id);
  await p.work(id);
  assert.deepEqual(p.ran.map(turn => turn.canEdit), [false, false, true, true]);
  assert.match(p.ran[3].input, /Then add a test/);
});

test('a question asked while planning is answered first, and the answer still cannot edit', async () => {
  const p = setup();
  const { id } = await p.start();
  p.agent.during = () => { const open = p.get(id); askTool({ dataDir: p.where.dataDir, sessionId: id, turn: 1, launch: open.launch! }).run({ questions: [{ question: 'Which title?' }] }, {} as never); };
  await p.work(id);
  const asked = p.get(id);
  assert.match(asked.reason!, /asked you a question/);
  assert.equal(asked.plan, 'writing');
  await answerQuestion(p.where, id, { question: asked.question!.id, answers: ['Hello'] }, p.deps);
  await p.work(id);
  assert.equal(p.ran[1].canEdit, false);
  assert.equal(p.get(id).plan, 'ready');
});

test('a go-ahead whose turn could not be prepared leaves the plan ready', async () => {
  const p = setup();
  const id = await p.planned();
  await assert.rejects(goAhead(p.where, id, 1, p.deps, () => p.get(id).status === 'working'), /shut down/);
  assert.equal(p.get(id).plan, 'ready');
  assert.equal(p.get(id).mode, 'ask');
});

test('a later message can ask for a plan first, and never waits in the queue without it', async () => {
  const p = setup();
  const { id } = await startSession(p.where, { agent: 'codex', request: 'First', mode: 'edit' }, p.deps);
  await assert.rejects(sendOrQueue(p.where, id, { text: 'Big change', planFirst: true }, p.deps), /still working/);
  await p.work(id);
  await sendOrQueue(p.where, id, { text: 'Big change', planFirst: true }, p.deps);
  await p.work(id);
  assert.deepEqual(p.ran.map(turn => turn.canEdit), [true, false]);
  assert.match(p.ran[1].input, /Big change[\s\S]*Plan first/);
  assert.equal(p.get(id).plan, 'ready');
});

test('skills chosen for the request are still there when the plan is carried out', async () => {
  const p = setup();
  const skill = loadCatalog()[0].name;
  const { id } = await startSession(p.where, { agent: 'codex', request: 'First', mode: 'edit' }, p.deps);
  await p.work(id);
  await sendMessage(p.where, id, { text: 'Big change', planFirst: true, context: { skills: [skill] } }, p.deps);
  await p.work(id);
  const copy = path.join(p.get(id).worktree, '.agents', 'skills', skill);
  assert.ok(fs.existsSync(copy));
  await sendMessage(p.where, id, { text: 'Shorter' }, p.deps);
  await p.work(id);
  await goAhead(p.where, id, 3, p.deps);
  assert.ok(fs.existsSync(copy));
  await p.work(id);
  await sendMessage(p.where, id, { text: 'Something else' }, p.deps);
  assert.equal(fs.existsSync(copy), false, 'the next request chooses its own');
});

test('the app starts a plan, shows it ready, and takes the go-ahead for the plan it shows', async () => {
  const p = setup();
  const api = createAppApi({ ...p.where, version: '9.9.9' }, p.deps);
  const server = http.createServer((request, response) => { void api(request, response, new URL(request.url!, 'http://localhost')); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/app/threads`;
    const post = (to: string, body: unknown) => fetch(base + to, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('', { agent: 'codex', request: 'x', planFirst: 'yes' })).status, 400);
    const started = await (await post('', { agent: 'codex', request: 'Fix the title', planFirst: true })).json() as ThreadSummary;
    assert.equal(started.plan, 'writing');
    await p.work(started.id);
    const [listed] = (await (await fetch(base)).json() as { threads: ThreadSummary[] }).threads;
    assert.equal(listed.plan, 'ready');
    assert.equal((await post(`/${started.id}/go`, {})).status, 400);
    assert.equal((await post(`/${started.id}/go`, { turn: 9 })).status, 409);
    const going = await post(`/${started.id}/go`, { turn: 1 });
    assert.equal(going.status, 200);
    assert.deepEqual((({ plan, mode, status }) => ({ plan, mode, status }))(await going.json() as ThreadSummary), { plan: null, mode: 'edit', status: 'working' });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('the terminal plans with --plan, says what to do next, and goes ahead with acp go', async () => {
  const p = setup();
  const started = await p.cmd('sessions:new', 'codex', '--name', 'title', '--plan', 'Fix the title');
  assert.equal(started.exitCode, 0, started.output);
  const id = started.output.match(/\((s-\w+)\)/)![1];
  await p.work(id);
  const followed = await p.cmd('sessions:follow', 'title');
  assert.equal(followed.exitCode, 0);
  assert.match(followed.output, /acp go title[\s\S]*acp send title "/);
  assert.match((await p.cmd('sessions:list', 'title')).output, /acp go title/);
  assert.match((await p.cmd('sessions:go', 'title')).output, /turn 2/);
  assert.match((await p.cmd('sessions:go', 'title')).output, /still working/);
});

test('the log and events say a plan was written, not that something went wrong', async () => {
  const p = setup();
  const id = await p.planned();
  const end = readEvents(p.where.dataDir, id, 0).at(-1)!;
  assert.deepEqual([end.kind, end.text, end.status], ['status', 'wrote a plan', 'done']);
});
