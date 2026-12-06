import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { resolveCommand } from '../src/cli/command.js';
import { runCommand, type CommandResult, type CommandRunner } from '../src/providers/detect.js';
import { newAgentSessionId, readAgentLine, sessionTurnArgs } from '../src/sessions/agents.js';
import { createSessionsApi } from '../src/sessions/api.js';
import { renderCheckpoint } from '../src/sessions/checkpoint.js';
import { runSessionsCommand } from '../src/sessions/cli.js';
import { followSession, readOutput, sendFollowUp, sessionLimit, startSession, stopSession, type SessionDeps } from '../src/sessions/service.js';
import { SessionStore } from '../src/sessions/store.js';
import { gitState, runTurn } from '../src/sessions/worker.js';

// ---- A project, and agents that stand in for the real tools ----

function tempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-sessions-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, worktreeDir: path.join(root, 'worktrees'), dataDir: path.join(root, '.data') };
}

const ok = (stdout = '', code: number | null = 0): CommandResult => ({ code, stdout, stderr: '', missing: false });
const missing: CommandResult = { code: null, stdout: '', stderr: '', missing: true };

interface Call { binary: string; args: string[]; cwd?: string; input?: string }

/**
 * Codex and OpenCode installed and signed in; Claude Code signed out. Each
 * agent turn answers with the events the real tool prints, captured on a real
 * computer. Codex gives every new conversation the next thread ID.
 */
function fakeAgents(options: { reply?: (call: Call) => Promise<CommandResult | void> | CommandResult | void } = {}) {
  const calls: Call[] = [];
  let threads = 0;
  const run: CommandRunner = async (binary, args, opts = {}) => {
    const key = `${binary} ${args.join(' ')}`;
    if (key === 'codex --version') return ok('codex-cli 0.160.0');
    if (key === 'codex login status') return ok('Logged in using ChatGPT\n');
    if (key === 'opencode --version') return ok('1.19.6');
    if (key === 'opencode auth list') return ok('●  Z.AI api\n');
    if (key === 'claude --version') return ok('2.1.190 (Claude Code)');
    if (key === 'claude auth status') return ok(JSON.stringify({ loggedIn: false }));
    // OpenCode's model list is part of its readiness check, not a turn.
    if (key.endsWith('--version') || key.includes(' status') || key.includes('auth list') || key === 'opencode models --verbose') return missing;

    const call = { binary, args, cwd: opts.cwd, input: opts.input };
    calls.push(call);
    const custom = await options.reply?.(call);
    if (custom) return custom;
    if (binary === 'codex') {
      const resumed = args[1] === 'resume';
      const thread = resumed ? args[args.length - 2] : `thread-${++threads}`;
      const lines = [
        JSON.stringify({ type: 'thread.started', thread_id: thread }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'ls', aggregated_output: 'README.md' } }),
        JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: `answer to: ${opts.input?.split('\n').pop()}` } }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
      ];
      // Sent in two uneven pieces, as a pipe does, so a line can arrive split.
      const all = lines.join('\n') + '\n';
      opts.onStdout?.(all.slice(0, 50));
      opts.onStdout?.(all.slice(50));
      return ok(all);
    }
    if (binary === 'opencode') {
      const session = args.includes('--session') ? args[args.indexOf('--session') + 1] : 'ses_new1';
      const all = [
        JSON.stringify({ type: 'step_start', sessionID: session, part: { type: 'step-start' } }),
        JSON.stringify({ type: 'text', sessionID: session, part: { type: 'text', text: 'OK' } }),
      ].join('\n') + '\n';
      opts.onStdout?.(all);
      return ok(all);
    }
    return missing;
  };
  return { run, calls };
}

function fakeDeps(run: CommandRunner, overrides: Partial<SessionDeps> = {}) {
  const started: string[] = [];
  const stopped: number[] = [];
  const alive = new Set<number>();
  let pid = 1000;
  const deps: SessionDeps = {
    run,
    startWorker: id => { started.push(id); const next = ++pid; alive.add(next); return next; },
    stopProcess: target => { stopped.push(target); alive.delete(target); },
    isAlive: target => alive.has(target),
    ...overrides,
  };
  return { deps, started, stopped, alive };
}

const where = (project: ReturnType<typeof tempProject>, limit?: number) => ({ ...project, limit });

// ---- How each agent starts and continues a conversation ----

test('Claude Code: ACP picks the session ID up front, then resumes it', () => {
  const id = newAgentSessionId('claude')!;
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const first = sessionTurnArgs('claude', { mode: 'ask', cwd: '/w', agentSessionId: id, firstTurn: true });
  assert.deepEqual(first.slice(-2), ['--session-id', id]);
  assert.ok(first.includes('-p'));
  const next = sessionTurnArgs('claude', { mode: 'edit', cwd: '/w', agentSessionId: id, firstTurn: false, model: 'sonnet' });
  assert.deepEqual(next.slice(-2), ['--resume', id]);
  assert.ok(next.includes('acceptEdits') && next.includes('sonnet'));
});

test('Codex and OpenCode name their own sessions, so ACP reads the ID from their events', () => {
  assert.equal(newAgentSessionId('codex'), undefined);
  assert.equal(newAgentSessionId('opencode'), undefined);
  const first = sessionTurnArgs('codex', { mode: 'edit', cwd: '/w', firstTurn: true });
  assert.deepEqual(first.slice(0, 2), ['exec', '--json']);
  assert.ok(first.includes('workspace-write') && first.at(-1) === '-');
  // `codex exec resume` takes neither --sandbox nor -C: the sandbox is set
  // through configuration and the worktree is the folder it starts in.
  const next = sessionTurnArgs('codex', { mode: 'ask', cwd: '/w', agentSessionId: 'thread-9', firstTurn: false, model: 'gpt-5' });
  assert.deepEqual(next, ['exec', 'resume', '--json', '-c', 'sandbox_mode="read-only"', '--model', 'gpt-5', 'thread-9', '-']);

  assert.deepEqual(sessionTurnArgs('opencode', { mode: 'ask', cwd: '/w', firstTurn: true }).slice(-2), ['--format', 'json']);
  assert.deepEqual(sessionTurnArgs('opencode', { mode: 'ask', cwd: '/w', agentSessionId: 'ses_1', firstTurn: false }).slice(-4), ['--format', 'json', '--session', 'ses_1']);
});

test('a follow-up without the agent session ID is refused, never sent to the latest conversation', () => {
  assert.throws(() => sessionTurnArgs('codex', { mode: 'ask', cwd: '/w', firstTurn: false }), /conversation/);
});

test('events become readable lines, and the agent session ID is picked out', () => {
  assert.deepEqual(readAgentLine('codex', '{"type":"thread.started","thread_id":"01a2"}'), { sessionId: '01a2' });
  assert.deepEqual(readAgentLine('codex', '{"type":"item.completed","item":{"type":"agent_message","text":"PELICAN"}}'), { text: 'PELICAN', kind: 'message' });
  assert.deepEqual(readAgentLine('codex', '{"type":"item.completed","item":{"type":"command_execution","command":"ls -a"}}'), { text: '$ ls -a', kind: 'action' });
  assert.deepEqual(readAgentLine('codex', '{"type":"turn.failed","error":{"message":"rate limited"}}'), { text: 'error: rate limited', kind: 'error' });
  assert.deepEqual(readAgentLine('codex', '{"type":"turn.started"}'), {});
  assert.deepEqual(readAgentLine('opencode', '{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"OK"}}'), { sessionId: 'ses_1', text: 'OK', kind: 'message' });
  assert.deepEqual(readAgentLine('opencode', '{"type":"error","sessionID":"ses_1","error":{"name":"UnknownError","data":{"message":"Unexpected server error"}}}'), { sessionId: 'ses_1', text: 'error: Unexpected server error', kind: 'error' });
  assert.deepEqual(readAgentLine('claude', 'plain answer'), { text: 'plain answer', kind: 'message' });
});

test('the real runner hands output over as it arrives', async () => {
  const pieces: string[] = [];
  const result = await runCommand(process.execPath, ['-e', 'console.log("one");console.log("two")'], { onStdout: chunk => pieces.push(chunk) });
  assert.equal(pieces.join(''), 'one\ntwo\n');
  assert.equal(result.stdout, 'one\ntwo\n');
});

// ---- Starting sessions ----

test('a session starts in its own worktree and branch and hands the turn to a background worker', async () => {
  const project = tempProject();
  const { run, calls } = fakeAgents();
  const { deps, started } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'Fix the login redirect loop', mode: 'ask' }, deps);

  assert.equal(session.status, 'working');
  assert.equal(session.name, 'fix-the-login-redirect');
  assert.equal(session.branch, `acp/session-${session.id}`);
  assert.ok(fs.existsSync(path.join(session.worktree, 'README.md')));
  assert.deepEqual(started, [session.id]);
  assert.equal(session.pid, 1001);
  assert.equal(calls.length, 0, 'the agent itself runs in the worker, not in the command');
});

test('a session is refused before anything is made when its agent is not signed in', async () => {
  const project = tempProject();
  const { deps, started } = fakeDeps(fakeAgents().run);
  await assert.rejects(startSession(where(project), { agent: 'claude', request: 'hi', mode: 'ask' }, deps), /not signed in.*claude auth login/);
  assert.equal(fs.existsSync(project.worktreeDir), false);
  assert.deepEqual(started, []);
});

test('names are unique in a project, and a name the user gives is checked', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run);
  const a = await startSession(where(project), { agent: 'codex', request: 'Add tests', mode: 'ask' }, deps);
  const b = await startSession(where(project), { agent: 'codex', request: 'Add tests', mode: 'ask' }, deps);
  assert.deepEqual([a.name, b.name], ['add-tests', 'add-tests-2']);
  await assert.rejects(startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask', name: 'add-tests' }, deps), /already/);
  await assert.rejects(startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask', name: 'no spaces please' }, deps), /letters, digits/);
});

test('at most three sessions work at once unless the limit is changed', async () => {
  assert.equal(sessionLimit({}), 3);
  assert.equal(sessionLimit({ ACP_SESSION_LIMIT: '5' }), 5);
  assert.equal(sessionLimit({ ACP_SESSION_LIMIT: 'lots' }), 3);

  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run);
  for (const request of ['one', 'two', 'three']) await startSession(where(project), { agent: 'codex', request, mode: 'ask' }, deps);
  await assert.rejects(startSession(where(project), { agent: 'codex', request: 'four', mode: 'ask' }, deps), /3 sessions are already working: one, two, three/);
  assert.equal(new SessionStore(project.dataDir).list().length, 3, 'the refused session left nothing behind');
});

test('a session whose worker died stops counting as working and says so', async () => {
  const project = tempProject();
  const { deps, alive } = fakeDeps(fakeAgents().run);
  const session = await startSession(where(project, 1), { agent: 'codex', request: 'one', mode: 'ask' }, deps);
  alive.clear();
  const second = await startSession(where(project, 1), { agent: 'codex', request: 'two', mode: 'ask' }, deps);
  assert.equal(second.status, 'working');
  const first = new SessionStore(project.dataDir).get(session.id)!;
  assert.equal(first.status, 'needs you');
  assert.match(first.reason!, /worker stopped/);
});

// ---- Turns, follow-ups and the checkpoint ----

test('a turn records the agent session ID, the output and a checkpoint; a follow-up continues that conversation', async () => {
  const project = tempProject();
  fs.mkdirSync(path.join(project.root, '.acp'));
  fs.writeFileSync(path.join(project.root, '.acp', 'knowledge.md'), '# Project knowledge\n\n- Write the test first.\n');
  const { run, calls } = fakeAgents();
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'Fix the login redirect loop', mode: 'ask' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });

  const store = new SessionStore(project.dataDir);
  const after = store.get(session.id)!;
  assert.equal(after.status, 'done');
  assert.equal(after.agentSessionId, 'thread-1');
  assert.equal(calls[0].cwd, session.worktree);
  assert.match(calls[0].input!, /Write the test first\.[\s\S]*# Request\nFix the login redirect loop$/, 'the first turn carries the project memory and the request');

  const log = readOutput(project.dataDir, session.id, 0).text;
  assert.match(log, /> Fix the login redirect loop/);
  assert.match(log, /\$ ls/);
  assert.match(log, /answer to: Fix the login redirect loop/);
  assert.doesNotMatch(log, /thread\.started/, 'raw events are not shown');

  assert.equal(after.checkpoint!.goal, 'Fix the login redirect loop');
  assert.equal(after.checkpoint!.agentSessionId, 'thread-1');
  assert.equal(after.checkpoint!.turn, 1);
  assert.match(after.checkpoint!.lastMessage, /answer to/);

  const followed = await sendFollowUp(where(project), session.name, 'Now add a test for it', deps);
  assert.equal(followed.status, 'working');
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  const resume = calls[1];
  assert.deepEqual(resume.args.slice(0, 2), ['exec', 'resume']);
  assert.equal(resume.args.at(-2), 'thread-1');
  assert.equal(resume.input, 'Now add a test for it', 'a follow-up sends only the new message');
  assert.equal(resume.cwd, session.worktree);
  assert.deepEqual(store.turns(session.id).map(turn => [turn.n, turn.request, turn.outcome]), [[1, 'Fix the login redirect loop', 'done'], [2, 'Now add a test for it', 'done']]);
  assert.equal(store.get(session.id)!.checkpoint!.lastRequest, 'Now add a test for it');
});

test('two sessions run at the same time and each follow-up reaches its own conversation', async () => {
  const project = tempProject();
  let running = 0;
  let most = 0;
  const { run, calls } = fakeAgents({
    reply: async () => { running++; most = Math.max(most, running); await new Promise(resolve => setTimeout(resolve, 30)); running--; },
  });
  const { deps } = fakeDeps(run);
  const a = await startSession(where(project), { agent: 'codex', request: 'Session A', mode: 'ask' }, deps);
  const b = await startSession(where(project), { agent: 'codex', request: 'Session B', mode: 'ask' }, deps);
  await Promise.all([runTurn({ dataDir: project.dataDir }, a.id, { run }), runTurn({ dataDir: project.dataDir }, b.id, { run })]);
  assert.equal(most, 2, 'both agents were working at once');

  const store = new SessionStore(project.dataDir);
  const threadOf = (id: string) => store.get(id)!.agentSessionId;
  assert.notEqual(threadOf(a.id), threadOf(b.id));
  await sendFollowUp(where(project), b.name, 'more for B', deps);
  await runTurn({ dataDir: project.dataDir }, b.id, { run });
  const last = calls.at(-1)!;
  assert.equal(last.args.at(-2), threadOf(b.id));
  assert.equal(last.cwd, b.worktree);
});

test('OpenCode: the session ID from its events is used for the follow-up', async () => {
  const project = tempProject();
  const { run, calls } = fakeAgents();
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'opencode', request: 'Remember PELICAN', mode: 'ask', model: 'opencode/deepseek-v4.1-flash-free' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  await sendFollowUp(where(project), session.id, 'Which word?', deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  assert.deepEqual(calls[1].args.slice(-2), ['--session', 'ses_new1']);
  assert.ok(calls[1].args.includes('opencode/deepseek-v4.1-flash-free'), 'the session keeps its model');
});

test('a failed turn, a refused sign-in and a timeout each leave the session needing you, with the reason', async () => {
  for (const [result, reason] of [
    [ok('', 1), /exited with code 1/],
    [{ code: 1, stdout: '', stderr: 'API Error: 401 token has been revoked', missing: false }, /sign-in was refused.*acp connect codex --again/],
    [{ code: null, stdout: '', stderr: '', missing: false, timedOut: true }, /ran out of time after 15 minutes/],
    [{ code: null, stdout: '', stderr: 'The argument "C:\\work!" cannot be passed safely.', missing: false, refused: 'The argument "C:\\work!" cannot be passed safely.' }, /Codex was not started: The argument .*cannot be passed safely/],
  ] as const) {
    const project = tempProject();
    const { run } = fakeAgents({ reply: () => result });
    const { deps } = fakeDeps(run);
    const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
    await runTurn({ dataDir: project.dataDir }, session.id, { run });
    const after = new SessionStore(project.dataDir).get(session.id)!;
    assert.equal(after.status, 'needs you');
    assert.match(after.reason!, reason);
    assert.match(after.checkpoint!.next, /follow-up/);
  }
});

test('a follow-up to a session that is still working is refused', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  await assert.rejects(sendFollowUp(where(project), session.id, 'more', deps), /still working/);
});

test('stopping ends the worker and its agent, and a late finish does not undo the stop', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps, stopped } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const after = await stopSession(where(project), session.name, deps);
  assert.equal(after.status, 'stopped');
  assert.deepEqual(stopped, [session.pid]);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  assert.equal(new SessionStore(project.dataDir).get(session.id)!.status, 'stopped');
});

test('a finish from a turn that no longer owns the session changes nothing of the newer turn', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const store = new SessionStore(project.dataDir);
  store.stop(session.id);
  store.openTurn(session.id, 'more', 5);
  store.setPid(session.id, 4242);
  const stale = { session: session.id, name: session.name, agent: 'codex' as const, turn: 1, status: 'needs you' as const, goal: 'x', lastRequest: 'x', worktree: session.worktree, branch: session.branch, changed: [], commits: 0, lastMessage: '', next: 'n', at: new Date().toISOString() };
  store.finishTurn(session.id, 1, { exitCode: null, status: 'needs you', reason: 'Codex was not started: unsafe', checkpoint: stale });
  const after = store.get(session.id)!;
  assert.equal(after.status, 'working');
  assert.equal(after.pid, 4242);
  assert.equal(after.reason, undefined);
  assert.equal(after.checkpoint, undefined);
});

test('a finish that lands after a stop keeps the stop, and its checkpoint says stopped', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const store = new SessionStore(project.dataDir);
  store.stop(session.id);
  const late = { session: session.id, name: session.name, agent: 'codex' as const, turn: 1, status: 'needs you' as const, goal: 'x', lastRequest: 'x', worktree: session.worktree, branch: session.branch, changed: [], commits: 0, lastMessage: '', next: 'n', at: new Date().toISOString() };
  store.finishTurn(session.id, 1, { exitCode: null, status: 'needs you', reason: 'Codex was not started: unsafe', checkpoint: late });
  const after = store.get(session.id)!;
  assert.equal(after.status, 'stopped');
  assert.equal(after.checkpoint?.status, 'stopped');
  assert.notEqual(after.checkpoint?.next, 'n');
});

test('the log names the turn each outcome belongs to, and says when a late outcome was not kept', async () => {
  const project = tempProject();
  let store: SessionStore | undefined;
  let id = '';
  // While turn 1 is starting, the user stops it and sends a follow-up.
  const { run } = fakeAgents({ reply: () => {
    store!.stop(id);
    store!.openTurn(id, 'more', 5);
    return { code: null, stdout: '', stderr: 'unsafe', missing: false, refused: 'unsafe' };
  } });
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  store = new SessionStore(project.dataDir);
  id = session.id;
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  const log = readOutput(project.dataDir, session.id, 0).text;
  assert.match(log, /· turn 1 ended after a newer turn started; its outcome was not kept/);
  assert.doesNotMatch(log, /needs you/);
  assert.equal(store.get(session.id)!.status, 'working');
});

test('the checkpoint is short and names everything another agent needs to pick the work up', () => {
  const text = renderCheckpoint({
    session: 's-1', name: 'fix-login', agent: 'codex', model: 'gpt-5', agentSessionId: 'thread-1', turn: 2, status: 'done',
    goal: 'Fix the login redirect loop', lastRequest: 'Now add a test', worktree: '/w/session-s-1', branch: 'acp/session-s-1',
    changed: ['src/login.ts'], commits: 0, lastMessage: 'Done.', next: 'Review the branch, or send a follow-up', at: '2026-01-01T00:00:00.000Z',
  });
  for (const part of ['fix-login (s-1) · codex · gpt-5 · turn 2', 'thread-1', 'Fix the login redirect loop', 'src/login.ts', 'acp/session-s-1', 'Review the branch']) assert.ok(text.includes(part), part);
  assert.ok(text.split('\n').length <= 14);
});

// ---- Following ----

test('follow prints what is there, keeps printing while the agent works, and stops when it ends', async () => {
  const project = tempProject();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { run } = fakeAgents({ reply: async () => { await gate; } });
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'Session A', mode: 'ask' }, deps);
  const turn = runTurn({ dataDir: project.dataDir }, session.id, { run });

  let printed = '';
  const following = followSession(where(project), session.name, chunk => { printed += chunk; }, { ...deps, pollMs: 5 });
  try {
    for (let waited = 0; !printed && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
    assert.match(printed, /> Session A/);
    assert.doesNotMatch(printed, /answer to/);
  } finally {
    // Let the agent finish even when an assertion failed, so follow ends.
    release();
  }
  await turn;
  const final = await following;
  assert.match(printed, /answer to: Session A/);
  assert.equal(final.status, 'done');
});

// ---- The commands ----

test('the session commands are one word each', () => {
  assert.deepEqual(resolveCommand(['new', 'codex', 'Fix it']), { command: 'sessions:new', args: ['codex', 'Fix it'] });
  assert.deepEqual(resolveCommand(['sessions']), { command: 'sessions:list', args: [] });
  assert.deepEqual(resolveCommand(['send', 'fix-it', 'more']), { command: 'sessions:send', args: ['fix-it', 'more'] });
  assert.deepEqual(resolveCommand(['follow', 'fix-it']), { command: 'sessions:follow', args: ['fix-it'] });
  assert.deepEqual(resolveCommand(['stop', 'fix-it']), { command: 'sessions:stop', args: ['fix-it'] });
});

test('acp new, sessions, send and stop', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps } = fakeDeps(run);
  const cmd = (command: string, ...args: string[]) => runSessionsCommand(command, args, where(project), { ...deps, write: () => {} });

  assert.equal((await cmd('sessions:list')).output, 'No sessions in this project. Start one with: acp new <agent> "<request>"');
  const started = await cmd('sessions:new', 'codex', '--name', 'login', '--edit', 'Fix', 'the', 'login');
  assert.equal(started.exitCode, 0);
  assert.match(started.output, /Started login \(s-[a-z0-9]+\) with Codex/);
  assert.match(started.output, /acp follow login/);

  const listed = await cmd('sessions:list');
  assert.match(listed.output, /^login\s+s-\S+\s+codex\s+working\s+1 turn/m);

  const id = new SessionStore(project.dataDir).list()[0].id;
  assert.equal(new SessionStore(project.dataDir).get(id)!.mode, 'edit');
  await runTurn({ dataDir: project.dataDir }, id, { run });
  const shown = await cmd('sessions:list', 'login');
  assert.match(shown.output, /status    done/);
  assert.match(shown.output, /1\. Fix the login/);

  assert.match((await cmd('sessions:send', 'login', 'and', 'add', 'a', 'test')).output, /Sent to login/);
  assert.match((await cmd('sessions:stop', 'login')).output, /Stopped login/);
  assert.equal((await cmd('sessions:send', 'nobody', 'hi')).exitCode, 1);
  assert.equal((await cmd('sessions:new', 'codex')).exitCode, 1, 'a session needs a request');
});

// ---- The server API ----

async function withApi(project: ReturnType<typeof tempProject>, deps: SessionDeps, body: (base: string) => Promise<void>) {
  const api = createSessionsApi(where(project), deps);
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (!(await api(request, response, url))) { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { server.close(); }
}

test('the API lists, starts, shows, follows and stops sessions as JSON', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps } = fakeDeps(run);
  await withApi(project, deps, async base => {
    const post = (url: string, body: unknown) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const created = await post('/api/sessions', { agent: 'codex', request: 'Fix the login', name: 'login' });
    assert.equal(created.status, 201);
    const session = await created.json() as { id: string; status: string };
    assert.equal(session.status, 'working');

    await runTurn({ dataDir: project.dataDir }, session.id, { run });
    const list = await (await fetch(`${base}/api/sessions`)).json() as { sessions: Array<{ name: string; status: string }> };
    assert.deepEqual(list.sessions.map(item => [item.name, item.status]), [['login', 'done']]);

    const one = await (await fetch(`${base}/api/sessions/login`)).json() as { turns: unknown[]; checkpoint: { goal: string } };
    assert.equal(one.turns.length, 1);
    assert.equal(one.checkpoint.goal, 'Fix the login');

    const output = await (await fetch(`${base}/api/sessions/login/output?from=0`)).json() as { text: string; next: number };
    assert.match(output.text, /answer to: Fix the login/);
    const rest = await (await fetch(`${base}/api/sessions/login/output?from=${output.next}`)).json() as { text: string };
    assert.equal(rest.text, '');

    assert.equal((await post('/api/sessions/login/messages', { text: 'more' })).status, 200);
    const stopped = await (await post('/api/sessions/login/stop', {})).json() as { status: string };
    assert.equal(stopped.status, 'stopped');
    assert.equal((await fetch(`${base}/api/sessions/nobody`)).status, 404);
  });
});

test('the API will not start an agent for another website or a form post', async () => {
  const project = tempProject();
  const { deps, started } = fakeDeps(fakeAgents().run);
  await withApi(project, deps, async base => {
    const form = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ agent: 'codex', request: 'x' }) });
    assert.equal(form.status, 415);
    const foreign = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ agent: 'codex', request: 'x' }) });
    assert.equal(foreign.status, 403);
    assert.deepEqual(started, []);
  });
});

test('a session with an agent whose conversations ACP cannot follow yet is refused, pointing to acp run', async () => {
  const project = tempProject();
  const { run, calls } = fakeAgents();
  const { deps } = fakeDeps(run);
  await assert.rejects(
    startSession(where(project), { agent: 'gemini', request: 'x', mode: 'ask' }, deps),
    /Sessions work with claude, codex, opencode for now\. Use acp run gemini/,
  );
  assert.equal(calls.length, 0);
});

test('failure from an older or completed worker cannot change the current session', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const store = new SessionStore(project.dataDir);
  store.stop(session.id);
  store.openTurn(session.id, 'more', 5);
  store.setPid(session.id, 4242);
  assert.equal(store.needsYou(session.id, 'late failure', 1), false);
  assert.equal(store.get(session.id)!.status, 'working');
  assert.equal(store.get(session.id)!.pid, 4242);
  assert.equal(store.turns(session.id)[1].endedAt, undefined);
  store.needsYou(session.id, 'current failure', 2);
  assert.equal(store.get(session.id)!.reason, 'current failure');
  assert.equal(store.needsYou(session.id, 'log failure after completion', 2), false);
  assert.equal(store.get(session.id)!.reason, 'current failure');
  store.close();
});

test('Git inspection preserves successful measurements and reports unavailable ones', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const state = await gitState(session, async args => {
    if (args[0] === 'status') return ' M changed.ts\n';
    throw new Error('timed out');
  });
  assert.deepEqual(state.changed, ['changed.ts']);
  assert.deepEqual(state.gitInspection, { changed: true, commits: false });
  const text = renderCheckpoint({ session: session.id, name: session.name, agent: 'codex', turn: 1, status: 'done', goal: 'x', lastRequest: 'x', worktree: session.worktree, branch: session.branch, ...state, lastMessage: '', next: 'review', at: '' });
  assert.match(text, /changed   changed.ts/);
  assert.match(text, /commits   unavailable/);
});
