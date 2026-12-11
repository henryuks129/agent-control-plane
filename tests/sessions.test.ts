import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { resolveCommand } from '../src/cli/command.js';
import { agentEnv, runCommand, type CommandResult, type CommandRunner } from '../src/providers/detect.js';
import { agentErrorDetail, newAgentSessionId, readAgentLine, sessionTurnArgs } from '../src/sessions/agents.js';
import { apiToken, createSessionsApi } from '../src/sessions/api.js';

import { renderCheckpoint } from '../src/sessions/checkpoint.js';
import { reviewCommand, runSessionsCommand } from '../src/sessions/cli.js';
import { realSessionDeps, settleOwnGroup } from '../src/sessions/process.js';
import { followSession, listSessions, readOutput, sendFollowUp, sessionLimit, startSession, stopSession, type SessionDeps } from '../src/sessions/service.js';
import { SessionStore } from '../src/sessions/store.js';
import { runTurn, gitState } from '../src/sessions/worker.js';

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
    pollMs: 1,
    stopGraceMs: 20,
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
  assert.deepEqual(readAgentLine('codex', '{"type":"item.completed","item":{"type":"command_execution","command":"ls -a"}}'), { text: '$ ls …', kind: 'action' });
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

// OpenCode's JSON output says only "Unexpected server error" when it fails;
// the reason is in its own log, which --print-logs sends to standard error.
const OPENCODE_FAILURE = [
  'timestamp=2026-12-05T05:07:26.700Z level=INFO run=357aac0c message="creating instance"',
  'timestamp=2026-12-05T05:07:26.764Z level=ERROR run=357aac0c message=failed ref=err_2f82c21d error="ProviderModelNotFoundError: Model not found: zai-coding-plan/glm-4.6. Did you mean: glm-5.3, glm-5.3-flash, glm-5.4?" cause="ProviderModelNotFoundError: Model not found: zai-coding-plan/glm-4.6.\n    at <anonymous> (/$bunfs/root/chunk.js:2:64699)"',
].join('\n');

test('OpenCode runs with its error log on standard error', () => {
  for (const turn of [{ mode: 'ask' as const, cwd: '/w', firstTurn: true }, { mode: 'edit' as const, cwd: '/w', agentSessionId: 'ses_1', firstTurn: false }]) {
    const args = sessionTurnArgs('opencode', turn);
    const at = args.indexOf('--print-logs');
    assert.ok(at > 0, 'logs are printed');
    assert.deepEqual(args.slice(at + 1, at + 3), ['--log-level', 'ERROR'], 'errors only, so the output stays small');
  }
});

test('OpenCode’s real error is read from its log', () => {
  assert.equal(agentErrorDetail('opencode', OPENCODE_FAILURE), 'Model not found: zai-coding-plan/glm-4.6. Did you mean: glm-5.3, glm-5.3-flash, glm-5.4?');
  assert.equal(agentErrorDetail('opencode', 'timestamp=x level=INFO message="ok"'), undefined);
  assert.equal(agentErrorDetail('opencode', ''), undefined);
  assert.equal(agentErrorDetail('codex', OPENCODE_FAILURE), undefined, 'only OpenCode writes this log format');
});

test('an OpenCode error that contains a secret is not shown', () => {
  const leaked = 'timestamp=x level=ERROR message=failed error="AuthError: bad key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH for provider"';
  const detail = agentErrorDetail('opencode', leaked)!;
  assert.ok(!detail.includes('sk-ant-api03'), detail);
  assert.match(detail, /AuthError/);
});

test('a failed OpenCode turn shows OpenCode’s reason, not only its generic error', async () => {
  const project = tempProject();
  const failed: CommandResult = { code: 1, stdout: '{"type":"error","sessionID":"ses_x","error":{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details."}}}\n', stderr: OPENCODE_FAILURE, missing: false };
  const { run } = fakeAgents({ reply: () => failed });
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'opencode', request: 'hi', mode: 'ask' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  const after = new SessionStore(project.dataDir).get(session.id)!;
  assert.equal(after.status, 'needs you');
  assert.match(after.reason!, /OpenCode stopped: Model not found: zai-coding-plan\/glm-4\.6/);
  const output = readOutput(project.dataDir, session.id, 0).text;
  assert.match(output, /error: Model not found: zai-coding-plan\/glm-4\.6/);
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

const TOKEN = 'test-token-0123456789';
const authorised = { authorization: `Bearer ${TOKEN}` };

async function withApi(project: ReturnType<typeof tempProject>, deps: SessionDeps, body: (base: string) => Promise<void>) {
  const api = createSessionsApi(where(project), deps, { token: TOKEN });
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
    const post = (url: string, body: unknown) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...authorised }, body: JSON.stringify(body) });
    const get = (url: string) => fetch(base + url, { headers: authorised });
    const created = await post('/api/sessions', { agent: 'codex', request: 'Fix the login', name: 'login' });
    assert.equal(created.status, 201);
    const session = await created.json() as { id: string; status: string };
    assert.equal(session.status, 'working');

    await runTurn({ dataDir: project.dataDir }, session.id, { run });
    const list = await (await get(`/api/sessions`)).json() as { sessions: Array<{ name: string; status: string }> };
    assert.deepEqual(list.sessions.map(item => [item.name, item.status]), [['login', 'done']]);

    const one = await (await get(`/api/sessions/login`)).json() as { turns: unknown[]; checkpoint: { goal: string } };
    assert.equal(one.turns.length, 1);
    assert.equal(one.checkpoint.goal, 'Fix the login');

    const output = await (await get(`/api/sessions/login/output?from=0`)).json() as { text: string; next: number };
    assert.match(output.text, /answer to: Fix the login/);
    const rest = await (await get(`/api/sessions/login/output?from=${output.next}`)).json() as { text: string };
    assert.equal(rest.text, '');

    assert.equal((await post('/api/sessions/login/messages', { text: 'more' })).status, 200);
    const stopped = await (await post('/api/sessions/login/stop', {})).json() as { status: string; stop: { turn: number; outcome: string } };
    assert.equal(stopped.status, 'stopped');
    // Which turn the request stopped, and how that turn ended.
    assert.deepEqual(stopped.stop, { turn: 2, outcome: 'stopped' });
    assert.equal((await get(`/api/sessions/nobody`)).status, 404);
  });
});

test('the API will not start an agent for another website or a form post', async () => {
  const project = tempProject();
  const { deps, started } = fakeDeps(fakeAgents().run);
  await withApi(project, deps, async base => {
    const form = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'text/plain', ...authorised }, body: JSON.stringify({ agent: 'codex', request: 'x' }) });
    assert.equal(form.status, 415);
    const foreign = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', ...authorised }, body: JSON.stringify({ agent: 'codex', request: 'x' }) });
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

test('revoked OpenCode credentials retain the sign-in recovery command', async () => {
 const project=tempProject();const {run}=fakeAgents({reply:()=>({code:1,stdout:'',stderr:'level=ERROR error="AuthError: token has been revoked"',missing:false})});const {deps}=fakeDeps(run);
 const session=await startSession(where(project),{agent:'opencode',request:'x',mode:'ask'},deps);await runTurn({dataDir:project.dataDir},session.id,{run});
 const after=new SessionStore(project.dataDir).get(session.id)!;assert.match(after.reason!,/acp connect opencode --again/);
});
test('model selection diagnostics cannot persist a synthetic API key',()=>{
 const detail=agentErrorDetail('opencode','level=ERROR error="ProviderModelNotFoundError: Model not found: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"');
 assert.ok(!detail?.includes('sk-ant-api03'));
});

// ---- Review findings: who may use the API ----

test('the API answers only a caller holding the token, for reading as well as writing', async () => {
  const project = tempProject();
  const { deps, started } = fakeDeps(fakeAgents().run);
  await withApi(project, deps, async base => {
    assert.equal((await fetch(`${base}/api/sessions`)).status, 401);
    assert.equal((await fetch(`${base}/api/sessions`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const post = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'codex', request: 'x' }) });
    assert.equal(post.status, 401);
    assert.deepEqual(started, []);
    assert.equal((await fetch(`${base}/api/sessions`, { headers: authorised })).status, 200);
  });
});

test('the API token is made once, kept private in the data folder, and can be set instead', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-token-'));
  const first = apiToken(dataDir, {});
  assert.match(first, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(apiToken(dataDir, {}), first, 'the same token every time');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dataDir, 'api-token')).mode & 0o777, 0o600);
  assert.equal(apiToken(dataDir, { ACP_API_TOKEN: 'from-the-environment-0123' }), 'from-the-environment-0123');
  assert.throws(() => apiToken(dataDir, { ACP_API_TOKEN: 'short' }), /at least 20/);
});

// ---- Review findings: a turn ends only when its agent has ended ----

test('stop waits until the worker and its agent have exited, forcing them if they ignore the first request', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const forced: boolean[] = [];
  const alive = new Set<number>();
  const { deps } = fakeDeps(run, {
    startWorker: () => { alive.add(7); return 7; },
    isAlive: pid => alive.has(pid),
    // Ignores the polite request; only the forced one ends it.
    stopProcess: (pid, force) => { forced.push(Boolean(force)); if (force) alive.delete(pid); },
  });
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const after = await stopSession(where(project), session.name, deps);
  assert.deepEqual(forced, [false, true]);
  assert.equal(after.status, 'stopped');
});

test('a stop that cannot be confirmed leaves the session working, so no follow-up can take its worktree', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps } = fakeDeps(run, { startWorker: () => 8, isAlive: () => true, stopProcess: () => {} });
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  await assert.rejects(stopSession(where(project), session.name, deps), /could not confirm/);
  const after = new SessionStore(project.dataDir).get(session.id)!;
  assert.equal(after.status, 'working');
  assert.equal(after.pid, 8);
  await assert.rejects(sendFollowUp(where(project), session.name, 'more', deps), /still working/);
});

test("an old turn's worker finishing late never changes a newer turn", async () => {
  const project = tempProject();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { run } = fakeAgents({ reply: async call => { if (call.input?.includes('first')) await gate; } });
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'first', mode: 'ask' }, deps);
  const old = runTurn({ dataDir: project.dataDir }, session.id, { run });
  await new Promise(resolve => setTimeout(resolve, 50));
  await stopSession(where(project), session.name, deps); // the stand-in worker is confirmed gone
  await sendFollowUp(where(project), session.name, 'second', deps);
  release();
  await old;
  const store = new SessionStore(project.dataDir);
  const after = store.get(session.id)!;
  assert.equal(after.status, 'working', 'turn 2 is still the one working');
  assert.equal(after.checkpoint, undefined, 'turn 1 wrote no checkpoint over turn 2');
  assert.deepEqual(store.turns(session.id).map(turn => [turn.n, turn.outcome]), [[1, 'stopped'], [2, undefined]]);
});

test('after a timeout the turn ends only once the agent has exited; until then the session stays working', async () => {
  const project = tempProject();
  const { run } = fakeAgents({ reply: () => ({ code: null, stdout: '', stderr: '', missing: false, timedOut: true }) });
  const { deps } = fakeDeps(run);
  let confirm!: (gone: boolean) => void;
  const settled = new Promise<boolean>(resolve => { confirm = resolve; });
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const turn = runTurn({ dataDir: project.dataDir }, session.id, { run, settle: () => settled });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(new SessionStore(project.dataDir).get(session.id)!.status, 'working');
  confirm(true);
  await turn;
  assert.equal(new SessionStore(project.dataDir).get(session.id)!.status, 'needs you');
});

test('when the agent cannot be confirmed gone, the worker leaves the session working for the next check', async () => {
  const project = tempProject();
  const { run } = fakeAgents({ reply: () => ({ code: null, stdout: '', stderr: '', missing: false, timedOut: true }) });
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run, settle: async () => false });
  const store = new SessionStore(project.dataDir);
  assert.equal(store.get(session.id)!.status, 'working');
  assert.equal(store.turns(session.id)[0].endedAt, undefined);
});

test('a worker counts as running while anything it started is still running', { skip: process.platform === 'win32' }, async () => {
  const project = tempProject();
  const real = realSessionDeps({ root: project.root, dataDir: project.dataDir });
  // A leader that starts a long-lived child in its own group, then exits.
  const leader = spawn(process.execPath, ['-e', "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});setTimeout(()=>process.exit(0),200)"], { detached: true, stdio: 'ignore' });
  const pid = leader.pid!;
  await new Promise(resolve => leader.on('exit', resolve));
  assert.equal(real.isAlive(pid), true, 'the leader is gone but its child is not');
  real.stopProcess(pid, true);
  for (let waited = 0; real.isAlive(pid) && waited < 3000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(real.isAlive(pid), false);
});

// ---- Review findings: a worker that cannot start ----

test('a worker that throws while starting leaves the session needing you, with its worktree', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run, { startWorker: () => { throw new Error('EMFILE: too many open files'); } });
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  assert.equal(session.status, 'needs you');
  assert.match(session.reason!, /could not start its background worker: EMFILE/);
  assert.ok(fs.existsSync(session.worktree));
  assert.deepEqual(new SessionStore(project.dataDir).working(), []);
});

test('new and send say so when the worker did not start, instead of printing how to follow it', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps } = fakeDeps(run, { startWorker: () => undefined });
  const cmd = (command: string, ...args: string[]) => runSessionsCommand(command, args, where(project), { ...deps, write: () => {} });
  const started = await cmd('sessions:new', 'codex', '--name', 'login', 'Fix it');
  assert.equal(started.exitCode, 1);
  assert.match(started.output, /login could not start: ACP could not start its background worker/);
  assert.doesNotMatch(started.output, /acp follow/);
  const sent = await cmd('sessions:send', 'login', 'again');
  assert.equal(sent.exitCode, 1);
  assert.doesNotMatch(sent.output, /Sent to|acp follow/);
  assert.match(sent.output, /could not start/);
});

// ---- Review findings: the review command ----

test('the review command keeps a path with spaces whole and compares with where the session began', () => {
  const session = { worktree: "/home/person/My Project/worktrees/session-s-1", base: 'abc123' } as Parameters<typeof reviewCommand>[0];
  assert.equal(reviewCommand(session, 'darwin'), "git -C '/home/person/My Project/worktrees/session-s-1' diff abc123");
  assert.equal(reviewCommand({ ...session, worktree: "/it's/here" }, 'linux'), "git -C '/it'\\''s/here' diff abc123");
  assert.equal(reviewCommand({ ...session, worktree: 'C:\\Users\\A B\\w' }, 'win32'), 'git -C "C:\\Users\\A B\\w" diff abc123');
});

// ---- Second review: tokens, process listings and stop intent ----

test('a token the bearer check could never accept is refused, from the environment or the file', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-token-'));
  assert.throws(() => apiToken(dataDir, { ACP_API_TOKEN: 'abcdefghijklmnopqrst uv' }), /spaces|visible/);
  fs.writeFileSync(path.join(dataDir, 'api-token'), 'abcdefghijklmnopqrst uv\n', { mode: 0o600 });
  assert.throws(() => apiToken(dataDir, {}), /spaces|visible/);
});

test('a token file being written by another ACP is never read half-written', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-token-'));
  const token = apiToken(dataDir, {});
  // Only the finished file exists: no partly written temporary is left behind.
  assert.deepEqual(fs.readdirSync(dataDir), ['api-token']);
  assert.equal(fs.readFileSync(path.join(dataDir, 'api-token'), 'utf8').trim(), token);
});

test('settling refuses to confirm an exit when the process listing cannot be read', { skip: process.platform === 'win32' }, async () => {
  assert.equal(await settleOwnGroup({ list: () => undefined, graceMs: 10, pollMs: 1 }), false);
  assert.equal(await settleOwnGroup({ list: () => [], graceMs: 10, pollMs: 1 }), true);
  // A zombie has exited: it is not waited on.
  assert.equal(await settleOwnGroup({ list: () => [{ pid: 999999, group: process.pid, state: 'Z' }], graceMs: 10, pollMs: 1 }), true);
});

test('a group of zombies is not running; an unreadable listing counts as running', { skip: process.platform === 'win32' }, async () => {
  const project = tempProject();
  const leader = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { detached: true, stdio: 'ignore' });
  const pid = leader.pid!;
  try {
    assert.equal(realSessionDeps(project, () => [{ pid, group: pid, state: 'Z' }]).isAlive(pid), false);
    assert.equal(realSessionDeps(project, () => undefined).isAlive(pid), true);
    assert.equal(realSessionDeps(project, () => [{ pid, group: pid, state: 'S' }]).isAlive(pid), true);
  } finally {
    leader.kill('SIGKILL');
  }
});

test('a check that runs while a stop is waiting ends the turn as stopped, not as needing you', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  let reconciled: Promise<unknown> | undefined;
  let done = false;
  const { deps } = fakeDeps(run, {
    startWorker: () => 9,
    stopProcess: () => {
      // The worker is gone; `acp sessions` happens to look before stop does.
      reconciled = listSessions(where(project), { isAlive: () => false }).then(() => { done = true; });
    },
    isAlive: () => !done,
    stopGraceMs: 10_000,
  });
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const after = await stopSession(where(project), session.name, deps);
  await reconciled;
  assert.equal(after.status, 'stopped');
  assert.deepEqual(new SessionStore(project.dataDir).turns(session.id).map(turn => turn.outcome), ['stopped']);
});

test('acp stop does not say "Stopped" when a newer turn started while it waited', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  let pending: Promise<unknown> | undefined;
  let done = false;
  const { deps } = fakeDeps(run, {
    stopProcess: () => {
      pending = (async () => {
        const store = new SessionStore(project.dataDir);
        const [only] = store.list();
        store.stop(only.id, 1);
        store.close();
        await sendFollowUp(where(project), only.name, 'again', { ...deps, startWorker: () => 77 });
        done = true;
      })();
    },
    isAlive: () => !done,
    stopGraceMs: 10_000,
  });
  const cmd = (command: string, ...args: string[]) => runSessionsCommand(command, args, where(project), { ...deps, write: () => {} });
  await cmd('sessions:new', 'codex', '--name', 'login', 'Fix it');
  const result = await cmd('sessions:stop', 'login');
  await pending;
  assert.doesNotMatch(result.output, /^Stopped/);
  assert.match(result.output, /turn 2/);
});

test('agents and workers do not inherit ACP_API_TOKEN', async () => {
  const before = process.env.ACP_API_TOKEN;
  process.env.ACP_API_TOKEN = 'inherited-token-0123456789';
  try {
    const result = await runCommand(process.execPath, ['-e', 'process.stdout.write(String(process.env.ACP_API_TOKEN))']);
    assert.equal(result.stdout, 'undefined');
  } finally {
    if (before === undefined) delete process.env.ACP_API_TOKEN; else process.env.ACP_API_TOKEN = before;
  }
});

// ---- Third review ----

test('a turn ending while its stop is recorded ends as stopped, however late the stop was read', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const store = new SessionStore(project.dataDir);
  store.requestStop(session.id, 1);
  const checkpoint = { session: session.id, name: session.name, agent: session.agent, turn: 1, status: 'done', goal: 'x', lastRequest: 'x', worktree: session.worktree, branch: session.branch, changed: [], commits: 0, lastMessage: '', next: '', at: '' } as never;
  assert.deepEqual(store.finishTurn(session.id, 1, { exitCode: 0, status: 'done', checkpoint }), { status: 'stopped', reason: undefined });
  const after = store.get(session.id)!;
  assert.equal(after.status, 'stopped');
  assert.equal(after.checkpoint!.status, 'stopped');
  assert.deepEqual(store.turns(session.id).map(turn => turn.outcome), ['stopped']);
});

test('two ACPs opening an older sessions database at the same moment both succeed', { timeout: 30_000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-migrate-'));
  new SessionStore(dataDir).close();
  const file = path.join(dataDir, 'acp.sqlite');
  const old = new DatabaseSync(file);
  // Back to the first released schema, without the stop marker.
  old.exec('ALTER TABLE sessions DROP COLUMN stopping');
  // Holding the write lock lets both ACPs read the old schema, then makes
  // both wait to change it: the moment the race needs.
  old.exec('BEGIN IMMEDIATE');
  const store = new URL('../src/sessions/store.js', import.meta.url).href;
  const open = () => new Promise<{ code: number | null; err: string }>(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { SessionStore } from ${JSON.stringify(store)}; new SessionStore(${JSON.stringify(dataDir)}).close();`], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ code, err }));
  });
  const both = Promise.all([open(), open()]);
  await new Promise(resolve => setTimeout(resolve, 1500));
  old.exec('COMMIT');
  const results = await both;
  old.close();
  for (const result of results) assert.equal(result.code, 0, result.err);
});

test('the environment given to any agent, interactive or not, leaves out ACP_API_TOKEN', () => {
  const env = agentEnv({ PATH: '/bin', ACP_API_TOKEN: 'secret-token-0123456789' });
  assert.deepEqual(env, { PATH: '/bin' });
});

// ---- Fourth review ----

test('ACP_API_TOKEN is left out however its name is cased, as Windows reads names', () => {
  assert.deepEqual(agentEnv({ PATH: '/bin', Acp_Api_Token: 'secret-token-0123456789', acp_api_token: 'x' }), { PATH: '/bin' });
});

test('without hard links, a token already on disk is never replaced', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-token-'));
  const noLinks = () => { throw Object.assign(new Error('not supported'), { code: 'EPERM' }); };
  const first = apiToken(dataDir, {}, { link: noLinks });
  // Another ACP that saw no file a moment ago publishes after this one did.
  const second = apiToken(dataDir, {}, { link: noLinks, exists: () => false });
  assert.equal(second, first);
  assert.deepEqual(fs.readdirSync(dataDir), ['api-token']);
});

test('a stop for a session whose worker has not started yet is not confirmed, and its agent is never started', async () => {
  const project = tempProject();
  const { run, calls } = fakeAgents();
  const { deps } = fakeDeps(run, { startWorker: () => 5 });
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  // Between create and setPid: working, with no worker recorded.
  const store = new SessionStore(project.dataDir);
  store.setPid(session.id, undefined);
  const ageDb=new DatabaseSync(path.join(project.dataDir,'acp.sqlite'));
  ageDb.prepare("UPDATE session_turns SET started_at=? WHERE session_id=?").run("2000-01-01T00:00:00Z",session.id);ageDb.close();
  await assert.rejects(stopSession(where(project), session.name, deps), /not confirmed|still starting/);
  assert.equal(store.get(session.id)!.status, 'working');
  // The worker that starts now finds the stop and does not run the agent.
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  assert.equal(calls.length, 0);
  assert.equal(store.get(session.id)!.status, 'stopped');
});

test('the log says how the turn really ended when a stop decided it', async () => {
  const project = tempProject();
  let store!: SessionStore;
  let id = '';
  const { run } = fakeAgents({ reply: () => { store.requestStop(id, 1); } });
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  id = session.id;
  store = new SessionStore(project.dataDir);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  const log = readOutput(project.dataDir, session.id, 0).text;
  assert.match(log, /· stopped\n$/);
  assert.doesNotMatch(log, /· done/);
});

test('a stop for an older turn never overwrites the stop marker of a newer one', async () => {
  const project = tempProject();
  const { run } = fakeAgents();
  const { deps } = fakeDeps(run);
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  await sendFollowUp(where(project), session.name, 'more', deps);
  const store = new SessionStore(project.dataDir);
  store.requestStop(session.id, 2);
  store.requestStop(session.id, 1);
  assert.equal(store.get(session.id)!.stopping, 2);
});

 test('a contended token publisher never steals another publishers lock', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-token-lock-'));
  const lock = path.join(dataDir, 'api-token.lock');
  fs.mkdirSync(lock);
  const noLinks = () => { throw Object.assign(new Error('not supported'), { code: 'EPERM' }); };
  const wait = Atomics.wait;
  Atomics.wait = (() => 'timed-out') as typeof Atomics.wait;
  try {
    let waits = 0;
    Atomics.wait = (() => { waits++; return 'timed-out'; }) as typeof Atomics.wait;
    assert.throws(() => apiToken(dataDir, {}, { link: noLinks }), /another ACP|lock/i);
    assert.equal(waits, 0, 'token contention must never block the event loop');
    assert.ok(fs.existsSync(lock), 'the other publisher retains its lock');
    assert.equal(fs.existsSync(path.join(dataDir, 'api-token')), false);
  } finally { Atomics.wait = wait; }
});

test('stop reports a turn that completed before its stop marker without inventing a newer turn', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run);
  await startSession(where(project), { agent: 'codex', request: 'x', name: 'finished', mode: 'ask' }, deps);
  const original = SessionStore.prototype.requestStop;
  SessionStore.prototype.requestStop = function(id, n) { this.needsYou(id, 'finished before stop', n); original.call(this, id, n); };
  try {
    const result = await runSessionsCommand('sessions:stop', ['finished'], where(project), { ...deps, write: () => {} });
    assert.match(result.output, /turn 1.*needs you/);
    assert.doesNotMatch(result.output, /was stopped|newer turn/);
  } finally { SessionStore.prototype.requestStop = original; }
});

test('a legacy writer ending a turn cannot release a live worker worktree', async () => {
  const project = tempProject();
  const { deps } = fakeDeps(fakeAgents().run, { startWorker: () => 7123, isAlive: () => true });
  const session = await startSession(where(project), { agent: 'codex', request: 'x', mode: 'ask' }, deps);
  const legacy = new DatabaseSync(path.join(project.dataDir, 'acp.sqlite'));
  legacy.prepare("UPDATE sessions SET status='done',pid=NULL WHERE id=?").run(session.id);
  legacy.prepare("UPDATE session_turns SET outcome='done',ended_at='finished' WHERE session_id=?").run(session.id);
  legacy.close();
  await assert.rejects(sendFollowUp(where(project), session.name, 'again', deps), /still running|worktree/);
  const after = await sendFollowUp(where(project), session.name, 'again', { ...deps, isAlive: () => false });
  assert.equal(after.turns, 2);
});

test('reconciliation cannot end a replacement worker after inspecting an earlier PID', async () => {
 const project = tempProject();
 const { deps } = fakeDeps(fakeAgents().run, { startWorker: () => 8123, isAlive: () => true });
 const session = await startSession(where(project), {agent: 'codex', request: 'x', mode: 'ask'}, deps);
 const store = new SessionStore(project.dataDir);
 await listSessions(where(project), {isAlive: () => {store.setPid(session.id, 8124); return false;}});
 assert.equal(store.get(session.id)!.status, 'working');
 assert.equal(store.get(session.id)!.pid, 8124);
 store.close();
});

test('a thrown worker turn writes its own failure checkpoint instead of retaining the earlier turn', async () => {
 const project = tempProject();
 const {run} = fakeAgents();
 const {deps} = fakeDeps(run);
 const session = await startSession(where(project), {agent: 'codex', request: 'first', mode: 'ask'}, deps);
 await runTurn({dataDir: project.dataDir}, session.id, {run});
 await sendFollowUp(where(project), session.name, 'second', deps);
 await runTurn({dataDir: project.dataDir}, session.id, {run: async () => {throw new Error('runner failed');}});
 const store = new SessionStore(project.dataDir);
 const after = store.get(session.id)!;
 assert.equal(after.checkpoint!.turn, 2);
 assert.equal(after.checkpoint!.lastRequest, 'second');
 assert.equal(after.checkpoint!.status, 'needs you');
 store.close();
});

test('desktop instance identity is not inherited by agent processes', () => {
 assert.deepEqual(agentEnv({PATH: '/bin', ACP_DESKTOP_INSTANCE: 'private-desktop-instance', Acp_Desktop_Instance: 'mixed-case'}), {PATH: '/bin'});
});

test('a Claude follow-up without a native session ID warns that only prior requests are restored', async()=>{
 const project=tempProject();const {deps}=fakeDeps(fakeAgents().run);
 const session=await startSession(where(project),{agent:'codex',request:'first',name:'interrupted',mode:'ask'},deps);
 const store=new SessionStore(project.dataDir);store.needsYou(session.id,'interrupted',1);store.close();
 const db=new DatabaseSync(path.join(project.dataDir,'acp.sqlite'));db.prepare("UPDATE sessions SET agent='claude' WHERE id=?").run(session.id);db.close();
 const result=await runSessionsCommand('sessions:send',['interrupted','continue'],where(project),{...deps,write:()=>{}});
 assert.match(result.output,/new Claude.*conversation|Claude.*new conversation/);
 assert.match(result.output,/earlier requests/);

});

test('a follow-up whose worker throws releases only its own turn', async () => {
 const project=tempProject(); const {run}=fakeAgents(); const {deps}=fakeDeps(run);
 const session=await startSession(where(project),{agent:'codex',request:'first',mode:'ask'},deps);
 await runTurn({dataDir:project.dataDir},session.id,{run});
 const next=await sendFollowUp(where(project),session.name,'next',{...deps,startWorker:()=>{throw new Error('EMFILE: synthetic startup failure')}});
 assert.equal(next.status,'needs you');assert.match(next.reason!,/EMFILE/);
 const store=new SessionStore(project.dataDir);try{assert.equal(store.turns(session.id).at(-1)?.outcome,'needs you');}finally{store.close();}
});
test('POSIX project matching does not equate a backslash with a separator',{skip:process.platform==='win32'},async()=>{
 const project=tempProject();const {run}=fakeAgents();const {deps}=fakeDeps(run);
 const session=await startSession(where(project),{agent:'codex',request:'first',mode:'ask'},deps);
 const store=new SessionStore(project.dataDir);try{
 const other=session.project.replace(/\//g,'\\');
 assert.equal(store.find(other,session.name),undefined);assert.deepEqual(store.list(other),[]);assert.equal(store.nameTaken(other,session.name),false);
 }finally{store.close();}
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

test('a long progress message never pushes the final answer out of the checkpoint', async () => {
  const { checkpointMessage } = await import('../src/sessions/checkpoint.js');
  const final = 'Done: the login test passes now.';
  const kept = checkpointMessage(['Looking around. '.repeat(60), final]);
  assert.ok(kept.endsWith(final), kept);
  assert.ok(kept.length <= 600);
  assert.equal(checkpointMessage(['First.', 'Second.']), 'First. Second.');
  assert.equal(checkpointMessage([]), '');
});
