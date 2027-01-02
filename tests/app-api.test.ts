import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { createAppApi } from '../src/app/api.js';
import type { AgentsResponse, Attachment, Capabilities, Changes, FolderListing, MemoryResponse, Overview, ProjectEntry, ResolvedMemory, Review, RunEvent, SlashEntry, ThreadDetail, ThreadSummary } from '../src/app/contracts.js';
import type { CommandResult, CommandRunner } from '../src/providers/detect.js';
import { readAgentEvents, readAgentLine, sessionTurnArgs } from '../src/sessions/agents.js';
import { sendFollowUp, type SessionDeps } from '../src/sessions/service.js';
import { eventsFile, outputFile, readEvents, runTurn } from '../src/sessions/worker.js';
import { UsageLedger } from '../src/usage/ledger.js';
import { withDecisions } from '../src/app/decisions.js';

// ---- A project and agents that stand in for the real tools ----

function tempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-app-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  // A machine-wide autocrlf would change what checkouts hold; the test that needs it sets it.
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, worktreeDir: path.join(root, 'worktrees'), dataDir: path.join(root, '.data'), git };
}

const ok = (stdout = '', code: number | null = 0): CommandResult => ({ code, stdout, stderr: '', missing: false });
const missing: CommandResult = { code: null, stdout: '', stderr: '', missing: true };

/** Codex signed in and editing files when asked; Claude Code signed out; nothing else installed. */
function fakeAgents(options: { edit?: (cwd: string) => void; claude?: boolean; calls?: Array<{ binary: string; args: string[]; input?: string }> } = {}) {
  let threads = 0;
  const run: CommandRunner = async (binary, args, opts = {}) => {
    const key = `${binary} ${args.join(' ')}`;
    if (key === 'codex --version') return ok('codex-cli 0.160.0');
    if (key === 'codex login status') return ok('Logged in using ChatGPT\n');
    if (key === 'claude --version') return ok('2.1.190 (Claude Code)');
    if (key === 'claude auth status') return ok(JSON.stringify({ loggedIn: Boolean(options.claude) }));
    if (binary === 'claude' && options.claude && !key.includes('--version') && !key.includes('auth')) {
      options.calls?.push({ binary, args, input: (opts as { input?: string }).input });
      const all = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Carried on.' }] } }) + '\n';
      opts.onStdout?.(all);
      return ok(all);
    }
    if (key.endsWith('--version') || key.includes(' status') || key.includes('auth list') || key.includes('models')) return missing;
    if (binary === 'codex') {
      options.calls?.push({ binary, args, input: (opts as { input?: string }).input });
      options.edit?.(opts.cwd!);
      const thread = args[1] === 'resume' ? args[args.length - 2] : `thread-${++threads}`;
      const all = [
        JSON.stringify({ type: 'thread.started', thread_id: thread }),
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test' } }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Added the greeting.' } }),
      ].join('\n') + '\n';
      opts.onStdout?.(all);
      return ok(all);
    }
    return missing;
  };
  return run;
}

function fakeDeps(run: CommandRunner): SessionDeps {
  const alive = new Set<number>();
  let pid = 2000;
  return {
    run,
    startWorker: () => { const next = ++pid; alive.add(next); return next; },
    stopProcess: target => { alive.delete(target); },
    isAlive: target => alive.has(target),
  };
}

async function withApp(project: ReturnType<typeof tempProject>, deps: SessionDeps, use: (base: string) => Promise<void>, trusted: Set<string> = new Set(), closing = false) {
  const api = createAppApi({ root: project.root, worktreeDir: project.worktreeDir, dataDir: project.dataDir, version: '9.9.9' }, deps, trusted);
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    // As acp ui does for the desktop app (src/cli/ui.ts).
    if (closing) response.setHeader('Connection', 'close');
    if (!(await api(request, response, url))) { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await use(base);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

const post = (base: string, url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = async <T>(base: string, url: string) => (await fetch(base + url)).json() as Promise<T>;

// ---- The worker's event log ----

test('each turn writes an ordered event log: the request, actions, messages and how it ended', async () => {
  const project = tempProject();
  const run = fakeAgents();
  const deps = fakeDeps(run);
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const events = readEvents(project.dataDir, thread.id, 0);
    assert.deepEqual(events.map(event => [event.seq, event.turn, event.kind, event.text]), [
      [1, 1, 'request', 'Say hello'],
      [2, 1, 'action', '$ npm …'],
      [3, 1, 'message', 'Added the greeting.'],
      [4, 1, 'status', 'done'],
    ]);
    assert.equal(events[3].status, 'done');
    assert.deepEqual(readEvents(project.dataDir, thread.id, 2).map(event => event.seq), [3, 4], 'reading resumes after the last seen event');
  });
});

test('a secret in a command an agent runs reaches neither the session output nor its event log', async () => {
  const project = tempProject();
  const secret = 'ghp_' + 'S'.repeat(36);
  const base = fakeAgents();
  const run: CommandRunner = async (binary, args, opts = {}) => {
    if (binary !== 'codex' || args[0] !== 'exec') return base(binary, args, opts);
    const all = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-secret' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: `bash -lc 'GITHUB_TOKEN=${secret} gh api user'` } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: `curl -H "Authorization: Bearer ${secret}" https://x.example` } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Checked.' } }),
    ].join('\n') + '\n';
    opts.onStdout?.(all);
    return ok(all);
  };
  await withApp(project, fakeDeps(run), async api => {
    const thread = await (await post(api, '/api/app/threads', { agent: 'codex', request: 'Check the token' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const output = fs.readFileSync(outputFile(project.dataDir, thread.id), 'utf8');
    const events = fs.readFileSync(eventsFile(project.dataDir, thread.id), 'utf8');
    assert.match(output, /Checked\./, 'the turn ran and wrote its output');
    assert.ok(!output.includes(secret), output);
    assert.ok(!events.includes(secret), events);
  });
});

test('Claude Code streams JSON events, so its tool calls show while it works', () => {
  const args = sessionTurnArgs('claude', { mode: 'ask', cwd: '/w', agentSessionId: 'abc', firstTurn: true });
  assert.ok(args.includes('stream-json') && args.includes('--verbose'));
  assert.deepEqual(args.slice(-2), ['--session-id', 'abc']);
  assert.deepEqual(readAgentLine('claude', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'abc' })), { sessionId: 'abc' });
  assert.deepEqual(readAgentLine('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }] } })), { text: 'Looking.', kind: 'message' });
  assert.deepEqual(readAgentLine('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -a' } }] } })), { text: '$ ls …', kind: 'action' });
  assert.deepEqual(readAgentLine('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/w/src/a.ts' } }] } })), { text: '[Edit] /w/src/a.ts', kind: 'action' });
  assert.deepEqual(readAgentLine('claude', JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Too many turns' })), { text: 'error: Too many turns', kind: 'error' });
  assert.deepEqual(readAgentLine('claude', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Looking.' })), {}, 'the final result repeats the last message, so it is not shown twice');
  assert.deepEqual(readAgentLine('claude', 'plain line'), { text: 'plain line', kind: 'message' });
});

test('Codex file edits, tool calls and searches show as steps', () => {
  assert.deepEqual(readAgentLine('codex', JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: '/w/HELLO.md', kind: 'add' }, { path: '/w/a.ts', kind: 'update' }] } })), { text: '[add] /w/HELLO.md, [update] /w/a.ts', kind: 'action' });
  assert.deepEqual(readAgentLine('codex', JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'github', tool: 'search' } })), { text: '[github.search]', kind: 'action' });
  assert.deepEqual(readAgentLine('codex', JSON.stringify({ type: 'item.completed', item: { type: 'web_search', query: 'vite proxy' } })), { text: '[search] vite proxy', kind: 'action' });
});

// ---- Overview, agents and usage ----

test('the overview names the project and its branch', async () => {
  const project = tempProject();
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const overview = await get<Overview>(base, '/api/app/overview');
    assert.equal(overview.version, '9.9.9');
    assert.equal(overview.project.root, fs.realpathSync.native(project.root));
    assert.equal(overview.project.name, path.basename(project.root));
    assert.equal(overview.project.branch, 'main');
  });
});

test('agents carry readiness, models and reported usage, and unknown stays unknown', async () => {
  const project = tempProject();
  const ledger = new UsageLedger(project.dataDir);
  const now = new Date();
  ledger.save([{ agentId: 'codex', window: '5h', windowMinutes: 300, used: 39, limit: 100, unit: 'percent', resetsAt: new Date(now.getTime() + 3_600_000).toISOString(), source: 'reported', from: 'Codex app server', checkedAt: now.toISOString(), plan: 'plus' }]);
  ledger.close();
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const { agents } = await get<AgentsResponse>(base, '/api/app/agents');
    const codex = agents.find(agent => agent.id === 'codex')!;
    assert.equal(codex.readiness, 'ready');
    assert.equal(codex.version, '0.160.0');
    assert.equal(codex.canStartThreads, true);
    assert.equal(codex.usage.remainingPercent, 61);
    assert.deepEqual(codex.usage.windows.map(window => [window.window, window.usedPercent, window.plan]), [['5h', 39, 'plus']]);
    const claude = agents.find(agent => agent.id === 'claude')!;
    assert.equal(claude.readiness, 'signed-out');
    assert.equal(claude.usage.remainingPercent, null, 'no reading means not known, never full');
    assert.match(claude.connectCommand, /^acp connect claude$/);
    const gemini = agents.find(agent => agent.id === 'gemini')!;
    assert.equal(gemini.readiness, 'not-installed');
    assert.equal(gemini.canStartThreads, false);
    assert.ok(gemini.install.length > 0);
  });
});

test('connect hands back the terminal command and never starts a sign-in itself', async () => {
  const project = tempProject();
  const calls: string[] = [];
  const base = fakeAgents();
  const run: CommandRunner = async (binary, args, opts) => { calls.push(`${binary} ${args.join(' ')}`); return base(binary, args, opts); };
  await withApp(project, fakeDeps(run), async url => {
    const reply = await (await post(url, '/api/app/agents/claude/connect', {})).json() as { command: string };
    assert.equal(reply.command, 'acp connect claude');
    assert.ok(!calls.some(call => call.includes('login')), 'no sign-in was run');
    assert.equal((await post(url, '/api/app/agents/nobody/connect', {})).status, 404);
  });
});

// ---- Threads ----

test('threads start, list, show, take follow-ups and stop through the app API', async () => {
  const project = tempProject();
  const run = fakeAgents();
  const deps = fakeDeps(run);
  await withApp(project, deps, async base => {
    const created = await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' });
    assert.equal(created.status, 201);
    const thread = await created.json() as ThreadSummary;
    assert.equal(thread.status, 'working');
    assert.equal(thread.mode, 'edit');
    assert.equal(thread.agentName, 'Codex');

    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const list = await get<{ threads: ThreadSummary[] }>(base, '/api/app/threads');
    assert.deepEqual(list.threads.map(item => [item.id, item.status]), [[thread.id, 'done']]);

    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(detail.turnsList.length, 1);
    assert.equal(detail.checkpoint!.goal, 'Say hello');
    assert.equal(detail.decision, null);

    assert.equal((await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Again' })).status, 200);
    const stopped = await (await post(base, `/api/app/threads/${thread.id}/stop`, { turn: 2 })).json() as ThreadSummary;
    assert.equal(stopped.status, 'stopped');
    assert.equal((await fetch(`${base}/api/app/threads/nobody`)).status, 404);
    const refused = await (await post(base, '/api/app/threads', { agent: 'claude', request: 'x' })).json() as { error: string };
    assert.match(refused.error, /not signed in/);
  });
});

test('stop names the turn the person saw, and a different running turn is not stopped', async () => {
  // A browser can resend a refused Stop after renewing its session. By then
  // the turn the person meant may have ended and a new one started.
  const project = tempProject();
  const run = fakeAgents();
  const deps = fakeDeps(run);
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    assert.equal((await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Again' })).status, 200);

    const stale = await post(base, `/api/app/threads/${thread.id}/stop`, { turn: 1 });
    assert.equal(stale.status, 409);
    assert.match((await stale.json() as { error: string }).error, /turn 2/);
    const unnamed = await post(base, `/api/app/threads/${thread.id}/stop`, {});
    assert.equal(unnamed.status, 400);
    const still = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(still.status, 'working', 'the newer turn keeps running');
    // A refused stop changes nothing, the queue included; the one meant holds it.
    const queued = await (await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Later', queue: true })).json() as { queued: boolean; queue: { paused: unknown } };
    assert.equal(queued.queued, true);
    assert.equal((await post(base, `/api/app/threads/${thread.id}/stop`, { turn: 1 })).status, 409);
    const resent = await (await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Even later', queue: true })).json() as { queue: { paused: unknown } };
    assert.equal(resent.queue.paused, null, 'a refused stop does not hold the queue');

    const stopped = await (await post(base, `/api/app/threads/${thread.id}/stop`, { turn: 2 })).json() as ThreadSummary;
    assert.equal(stopped.status, 'stopped');
    const held = await (await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'After the stop', queue: true })).json() as { queue: { paused: unknown } };
    assert.notEqual(held.queue.paused, null, 'the stop the person meant holds the queue');
  });
});

test('writes take JSON from acp itself only', async () => {
  const project = tempProject();
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const form = await fetch(`${base}/api/app/threads`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 415);
    assert.equal((await post(base, '/api/app/threads', { agent: 'codex', request: 'x' }, { origin: 'https://evil.example' })).status, 403);
  });
});

test('writes from the configured public address are accepted behind a proxy, others still refused', async () => {
  const project = tempProject();
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const trusted = await post(base, '/api/app/agents/codex/connect', {}, { origin: 'https://acp.example.org' });
    assert.equal(trusted.status, 200);
    assert.equal((await post(base, '/api/app/agents/codex/connect', {}, { origin: 'https://acp.example.org:8443' })).status, 403);
  }, new Set(['https://acp.example.org']));
});

test('with no connection kept open, the event stream, a large upload and many quick requests still work', async () => {
  const project = tempProject();
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello' })).json() as ThreadSummary;
    // The stream keeps the server's Connection: close, and still streams.
    const stream = await new Promise<{ connection?: string; first: string }>((resolve, reject) => {
      const request = http.get(`${base}/api/app/threads/${thread.id}/events`, response => {
        response.once('data', chunk => { resolve({ connection: response.headers.connection, first: String(chunk) }); request.destroy(); });
      });
      request.on('error', error => { if (!request.destroyed) reject(error); });
    });
    assert.equal(stream.connection, 'close');
    assert.match(stream.first, /data: /);
    // Near the attachment limit.
    const big = Buffer.alloc(9 * 1024 * 1024, 7).toString('base64');
    const uploaded = await post(base, '/api/app/attachments', { name: 'big.bin', type: 'application/octet-stream', data: big });
    assert.equal(uploaded.status, 201);
    // A new connection each time, many at once.
    for (let round = 0; round < 4; round++) {
      const answers = await Promise.all(Array.from({ length: 50 }, () => fetch(`${base}/api/app/threads`).then(response => response.status)));
      assert.deepEqual([...new Set(answers)], [200]);
    }
  }, new Set(), true);
});

test('the event stream sends what happened so far, then new events and thread changes as they come', async () => {
  const project = tempProject();
  const run = fakeAgents();
  const deps = fakeDeps(run);
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello' })).json() as ThreadSummary;
    // The timeout aborts a read that is waiting, not only between reads.
    const response = await fetch(`${base}/api/app/threads/${thread.id}/events`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body!.getReader();
    let text = '';
    const runEvents: RunEvent[] = [];
    const statuses: string[] = [];
    const turn = runTurn({ dataDir: project.dataDir }, thread.id, { run });
    try {
      while (!(statuses.includes('done') && runEvents.some(event => event.kind === 'status'))) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
        const blocks = text.split('\n\n');
        text = blocks.pop()!;
        for (const block of blocks) {
          const data = block.split('\n').find(line => line.startsWith('data: '))?.slice(6);
          if (!data) continue;
          const message = JSON.parse(data);
          if (message.type === 'event') runEvents.push(message.event);
          if (message.type === 'thread') statuses.push(message.thread.status);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      await turn;
    }
    assert.deepEqual(runEvents.map(event => event.kind), ['request', 'action', 'message', 'status']);
    assert.deepEqual(runEvents.map(event => event.seq), [1, 2, 3, 4]);
    assert.ok(statuses.includes('done'));
  });
});

test('a page file that cannot be read fails that request only', async () => {
  const { serveWeb } = await import('../src/app/static.js');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<div id="root"></div>');
  fs.chmodSync(path.join(dist, 'index.html'), 0o000);
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (!serveWeb(request, response, url, dist)) { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const reply = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    // Running as root reads the file anyway; anyone else gets an error, not a crash.
    assert.ok(reply.status === 500 || reply.status === 200);
    assert.ok(server.listening, 'the server is still up');
  } finally {
    fs.chmodSync(path.join(dist, 'index.html'), 0o644);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// ---- Changes and review ----

function editingProject() {
  const project = tempProject();
  const run = fakeAgents({
    edit: cwd => {
      fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nworld\n');
      fs.writeFileSync(path.join(cwd, 'greeting.txt'), 'hi\n');
    },
  });
  return { project, run, deps: fakeDeps(run) };
}

test('changes list every changed and new file with line counts, a diff and a revision, without touching the worktree index', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadDetail;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const changes = await get<Changes>(base, `/api/app/threads/${thread.id}/changes`);
    assert.equal(changes.available, true);
    assert.deepEqual(changes.files.map(file => [file.path, file.added, file.removed, file.status]), [['README.md', 1, 0, 'modified'], ['greeting.txt', 1, 0, 'added']]);
    assert.match(changes.diff, /\+world/);
    assert.match(changes.diff, /\+hi/);
    assert.match(changes.revision!, /^[0-9a-f]{12}$/);
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: detail.worktree, encoding: 'utf8' });
    assert.equal(staged, '', 'the worktree index is left alone');
  });
});

test('review keeps facts apart from the agent\'s words, and approval is off while the agent works', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    const working = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    assert.match(working.evidence.blockedBy!, /still working/);
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const review = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    assert.equal(review.evidence.blockedBy, null);
    assert.equal(review.evidence.agentSays, 'Added the greeting.');
    const tests = review.evidence.checks.find(check => check.name === 'Tests')!;
    assert.equal(tests.state, 'not-run', 'no check result is invented');
  });
});

test('approval applies exactly the reviewed revision to the project, once; a changed revision is refused', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);

    const stale = await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'approved', revision: 'aaaaaaaaaaaa' });
    assert.equal(stale.status, 409);
    assert.equal(fs.readFileSync(path.join(project.root, 'README.md'), 'utf8'), 'hello\n', 'nothing applied on a stale approval');

    const approved = await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'approved', revision: changes.revision });
    assert.equal(approved.status, 200);
    const decision = (await approved.json() as Review).decision!;
    assert.equal(decision.verdict, 'approved');
    assert.deepEqual(decision.applied, ['README.md', 'greeting.txt']);
    assert.equal(fs.readFileSync(path.join(project.root, 'README.md'), 'utf8'), 'hello\nworld\n');
    assert.equal(fs.readFileSync(path.join(project.root, 'greeting.txt'), 'utf8'), 'hi\n');
    assert.equal(project.git('log', '--oneline').trim().split('\n').length, 1, 'approval writes files; it does not commit or merge');

    const again = await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'approved', revision: changes.revision });
    assert.equal(again.status, 409);
  });
});

test('a rejection is recorded and applies nothing', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    const rejected = await (await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'rejected', revision: changes.revision, note: 'Wrong file' })).json() as Review;
    assert.equal(rejected.decision!.verdict, 'rejected');
    assert.equal(rejected.decision!.note, 'Wrong file');
    assert.equal(fs.existsSync(path.join(project.root, 'greeting.txt')), false);
  });
});

test('approval is refused when the project already has edits to the same files', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    fs.writeFileSync(path.join(project.root, 'README.md'), 'my own edit\n');
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    const refused = await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'approved', revision: changes.revision });
    assert.equal(refused.status, 409);
    assert.match((await refused.json() as { error: string }).error, /README\.md/);
    assert.equal(fs.readFileSync(path.join(project.root, 'README.md'), 'utf8'), 'my own edit\n');
    assert.equal(fs.existsSync(path.join(project.root, 'greeting.txt')), false);
  });
});

test('a second thread on a file the first one changed is refused before anything is written, with a next step, and stays usable', async () => {
  const project = tempProject();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(path.join(project.root, 'notes.txt'), lines.join('\n') + '\n');
  project.git('add', '-A');
  project.git('commit', '-q', '-m', 'notes');
  let edits = 0;
  const run = fakeAgents({
    edit: cwd => {
      const file = path.join(cwd, 'notes.txt');
      const now = fs.readFileSync(file, 'utf8').split('\n');
      // The first thread changes the first line, the second the last.
      if (edits++ === 0) now[0] = 'first, changed'; else now[11] = 'last, changed';
      fs.writeFileSync(file, now.join('\n'));
    },
  });
  await withApp(project, fakeDeps(run), async base => {
    const first = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Change the first line', mode: 'edit' })).json() as ThreadSummary;
    const second = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Change the last line', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, first.id, { run });
    await runTurn({ dataDir: project.dataDir }, second.id, { run });

    const one = await get<Review>(base, `/api/app/threads/${first.id}/review`);
    assert.equal((await post(base, `/api/app/threads/${first.id}/decision`, { verdict: 'approved', revision: one.changes.revision })).status, 200);
    project.git('add', '-A');
    project.git('commit', '-q', '-m', 'first thread');

    // The lines differ, but the file is not the one this thread was reviewed against: approving it would write something nobody reviewed.
    const firstOnly = [...lines];
    firstOnly[0] = 'first, changed';
    const two = await get<Review>(base, `/api/app/threads/${second.id}/review`);
    const applies = two.evidence.checks.find(check => check.name === 'Applies to your project');
    assert.equal(applies?.state, 'failed', 'the review never says it applies cleanly');
    assert.match(applies!.detail, /new thread/);
    const refused = await post(base, `/api/app/threads/${second.id}/decision`, { verdict: 'approved', revision: two.changes.revision });
    assert.equal(refused.status, 409);
    const error = (await refused.json() as { error: string }).error;
    assert.doesNotMatch(error, /part way/);
    assert.match(error, /new thread/, 'it says what to do next');
    assert.equal(fs.readFileSync(path.join(project.root, 'notes.txt'), 'utf8'), firstOnly.join('\n') + '\n', 'nothing was written');
    assert.equal(withDecisions(project.dataDir, store => store.pending(second.id)), null, 'nothing is left pending');
    // Still usable: it can be rejected.
    assert.equal((await post(base, `/api/app/threads/${second.id}/decision`, { verdict: 'rejected', revision: two.changes.revision })).status, 200);
  });
});

test('two servers approving two threads on one file at once: one writes, the other is refused before writing and stays usable', async () => {
  const project = tempProject();
  const lines = Array.from({ length: 4000 }, (_, i) => `line ${i}`);
  fs.writeFileSync(path.join(project.root, 'a.txt'), lines.join('\n') + '\n');
  project.git('add', '-A');
  project.git('commit', '-q', '-m', 'lines');
  let edits = 0;
  const run = fakeAgents({
    edit: cwd => {
      const now = [...lines];
      if (edits++ === 0) now[2] = 'ONE'; else now[3500] = 'TWO';
      fs.writeFileSync(path.join(cwd, 'a.txt'), now.join('\n') + '\n');
    },
  });
  const deps = fakeDeps(run);
  await withApp(project, deps, async first => {
    await withApp(project, deps, async second => {
      const one = await (await post(first, '/api/app/threads', { agent: 'codex', request: 'one', mode: 'edit' })).json() as ThreadSummary;
      const two = await (await post(first, '/api/app/threads', { agent: 'codex', request: 'two', mode: 'edit' })).json() as ThreadSummary;
      await runTurn({ dataDir: project.dataDir }, one.id, { run });
      await runTurn({ dataDir: project.dataDir }, two.id, { run });
      const [r1, r2] = [await get<Review>(first, `/api/app/threads/${one.id}/review`), await get<Review>(second, `/api/app/threads/${two.id}/review`)];
      // Each server has its own queue; only a lock on the project keeps the two writes apart.
      const [a, b] = await Promise.all([
        post(first, `/api/app/threads/${one.id}/decision`, { verdict: 'approved', revision: r1.changes.revision }),
        post(second, `/api/app/threads/${two.id}/decision`, { verdict: 'approved', revision: r2.changes.revision }),
      ]);
      assert.deepEqual([a.status, b.status].sort(), [200, 409], `${await a.clone().text()} ${await b.clone().text()}`);
      const text = fs.readFileSync(path.join(project.root, 'a.txt'), 'utf8');
      const [won, lost] = a.status === 200 ? [one, two] : [two, one];
      // Exactly the winner's change, and nothing of the other: never both half way.
      assert.equal(text.includes('ONE\n'), won === one);
      assert.equal(text.includes('TWO\n'), won === two);
      assert.doesNotMatch(await (a.status === 200 ? b : a).text(), /part way/);
      assert.equal(withDecisions(project.dataDir, store => store.pending(lost.id)), null);
      const review = await get<Review>(first, `/api/app/threads/${lost.id}/review`);
      assert.equal((await post(first, `/api/app/threads/${lost.id}/decision`, { verdict: 'rejected', revision: review.changes.revision })).status, 200);
    });
  });
});

test('a second thread whose lines the first one changed is refused before anything is written, and stays usable', async () => {
  const project = tempProject();
  fs.writeFileSync(path.join(project.root, 'notes.txt'), 'one\ntwo\n');
  project.git('add', '-A');
  project.git('commit', '-q', '-m', 'notes');
  let edits = 0;
  const run = fakeAgents({ edit: cwd => { fs.writeFileSync(path.join(cwd, 'notes.txt'), edits++ === 0 ? 'one, first\ntwo\n' : 'one, second\ntwo\n'); } });
  await withApp(project, fakeDeps(run), async base => {
    const first = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'a', mode: 'edit' })).json() as ThreadSummary;
    const second = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'b', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, first.id, { run });
    await runTurn({ dataDir: project.dataDir }, second.id, { run });
    const one = await get<Review>(base, `/api/app/threads/${first.id}/review`);
    assert.equal((await post(base, `/api/app/threads/${first.id}/decision`, { verdict: 'approved', revision: one.changes.revision })).status, 200);
    project.git('add', '-A');
    project.git('commit', '-q', '-m', 'first thread');

    const two = await get<Review>(base, `/api/app/threads/${second.id}/review`);
    const applies = two.evidence.checks.find(check => check.name === 'Applies to your project');
    assert.equal(applies?.state, 'failed', 'the review never says it applies cleanly');
    const refused = await post(base, `/api/app/threads/${second.id}/decision`, { verdict: 'approved', revision: two.changes.revision });
    assert.equal(refused.status, 409);
    assert.doesNotMatch((await refused.json() as { error: string }).error, /part way/);
    assert.equal(fs.readFileSync(path.join(project.root, 'notes.txt'), 'utf8'), 'one, first\ntwo\n', 'nothing was written');
    // Nothing is left pending: the thread can still be rejected.
    const rejected = await post(base, `/api/app/threads/${second.id}/decision`, { verdict: 'rejected', revision: two.changes.revision });
    assert.equal(rejected.status, 200);
  });
});

// ---- Memory and the `/` menu ----

test('memory shows each layer from its real file, and what one file would receive', async () => {
  const project = tempProject();
  fs.mkdirSync(path.join(project.root, '.acp', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(project.root, '.acp', 'knowledge.md'), '# Project knowledge\n\n- Test first.\n');
  fs.writeFileSync(path.join(project.root, '.acp', 'rules', 'docker-env.md'), '---\npaths: [compose.yaml]\n---\nUse env_file.\n');
  fs.mkdirSync(path.join(project.dataDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(project.dataDir, 'memory', 'user.md'), 'Short answers.\n');
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const memory = await get<MemoryResponse>(base, '/api/app/memory');
    assert.deepEqual(memory.layers.map(layer => layer.layer), ['user', 'project', 'rule', 'task']);
    assert.equal(memory.layers[0].inGit, false);
    assert.equal(memory.layers[1].inGit, true);
    assert.match(memory.knowledge, /Test first/);
    assert.equal(memory.layers[0].summary, '1 line');
    assert.deepEqual(memory.rules.map(rule => [rule.name, rule.paths]), [['docker-env', ['compose.yaml']]]);
    const resolved = await get<ResolvedMemory>(base, '/api/app/memory/resolve?file=compose.yaml');
    assert.deepEqual(resolved.sections.map(section => section.layer), ['user', 'project', 'rule']);
    const other = await get<ResolvedMemory>(base, '/api/app/memory/resolve?file=src/a.ts');
    assert.deepEqual(other.sections.map(section => section.layer), ['user', 'project']);
  });
});

test('the / menu lists acp words first, then the project\'s skills', async () => {
  const project = tempProject();
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const { entries } = await get<{ entries: SlashEntry[] }>(base, '/api/app/slash');
    assert.ok(entries.length > 0);
    assert.equal(entries[0].kind, 'command');
    assert.ok(entries.every(entry => entry.label.startsWith('/')));
  });
});

// ---- Review fixes: exact bytes, literal names, renames, secrets, submodules, recovery ----

/** A project with `setup` committed before the thread starts, and an agent that runs `edit` in its worktree. */
async function threadThatEdits(setup: (project: ReturnType<typeof tempProject>) => void | 'staged', edit: (cwd: string) => void, use: (base: string, project: ReturnType<typeof tempProject>, id: string) => Promise<void>) {
  const project = tempProject();
  // 'staged': setup staged exactly what it wants committed.
  if (setup(project) !== 'staged') project.git('add', '-A');
  project.git('commit', '-q', '--allow-empty', '-m', 'setup');
  const run = fakeAgents({ edit });
  const deps = fakeDeps(run);
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Edit', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    await use(base, project, thread.id);
  });
}

/** What approval records before it writes anything: what a stop right after that leaves behind. */
async function beginApproval(base: string, project: { root: string; dataDir: string }, id: string, owner?: number) {
  const { DecisionStore } = await import('../src/app/decisions.js');
  const { readChanges, stateOf } = await import('../src/app/changes.js');
  const detail = await get<ThreadDetail>(base, `/api/app/threads/${id}`);
  const full = await readChanges(detail.worktree, detail.base, detail.branch);
  const before = await stateOf(project.root, full.result.map(item => item.path));
  const store = new DecisionStore(project.dataDir);
  try {
    store.begin(id, { revision: full.changes.revision!, note: null, applied: full.changes.files.map(file => file.path), result: full.result, before, owner });
  } finally {
    store.close();
  }
}

const approve = async (base: string, id: string) => {
  const { changes } = await get<Review>(base, `/api/app/threads/${id}/review`);
  return post(base, `/api/app/threads/${id}/decision`, { verdict: 'approved', revision: changes.revision });
};

test('a reject is not saved when a turn ran to its end after the thread was read', async () => {
  const { SessionStore } = await import('../src/sessions/store.js');
  const { DecisionStore } = await import('../src/app/decisions.js');
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, 'notes.txt'), 'a\n'), cwd => fs.writeFileSync(path.join(cwd, 'notes.txt'), 'b\n'), async (_base, project, id) => {
    const store = new SessionStore(project.dataDir);
    const read = store.get(id)!.turns;
    // Between the read and the save, a follow-up is admitted and finishes: idle again, one turn more.
    const opened = store.openTurn(id, 'One more thing', 10);
    store.finishTurn(id, opened.turns, { status: 'done', exitCode: 0, checkpoint: opened.checkpoint! });
    assert.equal(store.get(id)!.status, 'done');
    store.close();
    const decision = { verdict: 'rejected' as const, revision: 'r', note: null, applied: [], at: new Date().toISOString() };
    const decisions = new DecisionStore(project.dataDir);
    try {
      assert.equal(decisions.rejectIfIdle(id, decision, read), false, 'refused: the thread has a turn the reader did not see');
      assert.equal(decisions.get(id), null);
      assert.equal(decisions.rejectIfIdle(id, decision, read + 1), true, 'saved when the count matches');
      // A decision already there (an approval in progress, say) is a refusal, not a database error.
      assert.equal(decisions.rejectIfIdle(id, decision, read + 1), false, 'a second verdict is refused');
    } finally { decisions.close(); }
  });
});

test('a reject is refused while a follow-up that another acp admitted is starting, and the thread stays open', async () => {
  const { SessionStore } = await import('../src/sessions/store.js');
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, 'notes.txt'), 'a\n'), cwd => fs.writeFileSync(path.join(cwd, 'notes.txt'), 'b\n'), async (base, project, id) => {
    const { changes } = await get<Review>(base, `/api/app/threads/${id}/review`);
    // Admitted by a terminal acp or another server after this review was read.
    const store = new SessionStore(project.dataDir);
    store.openTurn(id, 'One more thing', 10);
    store.close();
    const refused = await post(base, `/api/app/threads/${id}/decision`, { verdict: 'rejected', revision: changes.revision });
    assert.equal(refused.status, 409);
    assert.match((await refused.json() as { error: string }).error, /worked again|working/);
    assert.equal(withDecisions(project.dataDir, decisions => decisions.get(id)), null, 'no verdict was recorded');
  });
});

test('approval writes the agent\'s exact bytes, even in a file that is not UTF-8', async () => {
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, 'menu.txt'), 'tea\n'), cwd => fs.writeFileSync(path.join(cwd, 'menu.txt'), Buffer.concat([Buffer.from('tea\n'), latin1])), async (base, project, id) => {
    assert.equal((await approve(base, id)).status, 200);
    assert.deepEqual(fs.readFileSync(path.join(project.root, 'menu.txt')), Buffer.concat([Buffer.from('tea\n'), latin1]));
  });
});

// Windows does not allow ">" in a file name.
test('a file whose name contains " => " keeps its literal name', { skip: process.platform === 'win32' }, async () => {
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, 'draft => final.txt'), 'a\n'), cwd => fs.writeFileSync(path.join(cwd, 'draft => final.txt'), 'a\nb\n'), async (base, _project, id) => {
    const changes = await get<Changes>(base, `/api/app/threads/${id}/changes`);
    assert.deepEqual(changes.files.map(file => [file.path, file.status]), [['draft => final.txt', 'modified']]);
  });
});

test('a file whose name looks like a pattern keeps its literal name, on every system', async () => {
  await threadThatEdits(project => { fs.writeFileSync(path.join(project.root, '[draft].txt'), 'a\n'); fs.writeFileSync(path.join(project.root, 'd.txt'), 'a\n'); }, cwd => fs.writeFileSync(path.join(cwd, '[draft].txt'), 'a\nb\n'), async (base, project, id) => {
    const changes = await get<Changes>(base, `/api/app/threads/${id}/changes`);
    assert.deepEqual(changes.files.map(file => file.path), ['[draft].txt']);
    // "[draft].txt" as a pattern matches d.txt; an edit there must not block approval.
    fs.writeFileSync(path.join(project.root, 'd.txt'), 'mine\n');
    assert.equal((await approve(base, id)).status, 200);
  });
});

test('a rename is checked against your own edits to the old name too', async () => {
  const body = 'line one\nline two\nline three\nline four\n';
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, 'old.txt'), body), cwd => fs.renameSync(path.join(cwd, 'old.txt'), path.join(cwd, 'new.txt')), async (base, project, id) => {
    const changes = await get<Changes>(base, `/api/app/threads/${id}/changes`);
    assert.deepEqual(changes.files.map(file => [file.path, file.previousPath, file.status]), [['new.txt', 'old.txt', 'renamed']]);
    // A staged edit to old.txt, with the working copy put back as it was.
    fs.writeFileSync(path.join(project.root, 'old.txt'), `${body}mine\n`);
    project.git('add', 'old.txt');
    fs.writeFileSync(path.join(project.root, 'old.txt'), body);
    const refused = await approve(base, id);
    assert.equal(refused.status, 409);
    assert.match((await refused.json() as { error: string }).error, /old\.txt/);
  });
});

test('the secret scan reads added lines by hunk, so content that starts like a header is still scanned', async () => {
  const token = `ghp_${'a'.repeat(36)}`;
  await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'notes.txt'), `++ ${token}\n`), async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.equal(review.evidence.checks.find(check => check.name === 'Secret scan')!.state, 'failed');
    assert.match(review.evidence.blockedBy!, /secret/);
  });
});

test('an attribute that marks text as binary hides no secret from the scan, and the review shows the text', async () => {
  const token = `ghp_${'b'.repeat(36)}`;
  await threadThatEdits(() => {}, cwd => {
    // The change itself adds the attribute, so Git would diff the token as a binary file.
    fs.writeFileSync(path.join(cwd, '.gitattributes'), '*.txt -diff\n');
    fs.writeFileSync(path.join(cwd, 'notes.txt'), `key ${token}\n`);
  }, async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.equal(review.evidence.checks.find(check => check.name === 'Secret scan')!.state, 'failed');
    assert.match(review.evidence.blockedBy!, /secret/);
    assert.match(review.changes.diff, /\+key ghp_/, 'the review shows the text, not "Binary files differ"');
    assert.equal(review.changes.files.find(file => file.path === 'notes.txt')?.added, 1);
    assert.equal((await approve(base, id)).status, 409);
  });
});

test('an external diff tool changes neither the review nor the secret scan', async () => {
  const token = `ghp_${'c'.repeat(36)}`;
  await threadThatEdits(project => {
    const tool = path.join(project.root, '..', `quiet-diff-${path.basename(project.root)}.sh`);
    fs.writeFileSync(tool, '#!/bin/sh\necho "nothing to see"\n', { mode: 0o755 });
    project.git('config', 'diff.external', tool);
  }, cwd => fs.writeFileSync(path.join(cwd, 'notes.txt'), `key ${token}\n`), async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.doesNotMatch(review.changes.diff, /nothing to see/);
    assert.match(review.changes.diff, /\+key ghp_/);
    assert.equal(review.evidence.checks.find(check => check.name === 'Secret scan')!.state, 'failed');
  });
});

test('a truly binary file is listed as not checked by the secret scan, never as clean', async () => {
  await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])), async (base, _project, id) => {
    const scan = (await get<Review>(base, `/api/app/threads/${id}/review`)).evidence.checks.find(check => check.name === 'Secret scan')!;
    assert.notEqual(scan.state, 'passed');
    assert.match(scan.detail, /not checked/i);
    assert.match(scan.detail, /logo\.png/);
    assert.doesNotMatch(scan.detail, /^No secrets/, 'never reads as clean first');
  });
});

test('every file the secret scan could not read is named where the person approves, however many', async () => {
  await threadThatEdits(() => {}, cwd => { for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(cwd, `img${i}.png`), Buffer.from([0x89, 0x50, 0x00, i])); }, async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.deepEqual([...review.evidence.unscanned].sort(), Array.from({ length: 12 }, (_, i) => `img${i}.png`).sort());
    const scan = review.evidence.checks.find(check => check.name === 'Secret scan')!;
    for (let i = 0; i < 12; i++) assert.match(scan.detail, new RegExp(`img${i}\\.png`));
    assert.equal(review.evidence.blockedBy, null, 'a warning, not a block');
  });
});

test('UTF-16 text with a byte order mark is decoded and scanned, not listed as unread', async () => {
  const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'notes.txt'), utf16('just words\n')), async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.equal(review.evidence.checks.find(check => check.name === 'Secret scan')!.state, 'passed');
    assert.deepEqual(review.evidence.unscanned, []);
  });
  await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'notes.txt'), utf16(`key ${scanToken}\n`)), async (base, _project, id) => {
    assert.equal((await scanOf(base, id)).state, 'failed');
    assert.notEqual((await approve(base, id)).status, 200);
  });
});

test('new files that .gitignore leaves out of the change are named in the review', async () => {
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, '.gitignore'), '*.log\n'), cwd => {
    fs.writeFileSync(path.join(cwd, 'app.txt'), 'app\n');
    fs.writeFileSync(path.join(cwd, 'debug.log'), 'trace\n');
  }, async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.deepEqual(review.changes.files.map(file => file.path), ['app.txt']);
    const left = review.evidence.checks.find(check => check.name === 'Left out');
    assert.ok(left, 'a check names what was left out');
    assert.match(left.detail, /debug\.log/);
    assert.match(left.detail, /\.gitignore/);
  });
});

test('two approvals sent at once to one server write one after the other, and one thread is approved once', async () => {
  const project = tempProject();
  let edits = 0;
  const run = fakeAgents({ edit: cwd => { fs.writeFileSync(path.join(cwd, edits++ === 0 ? 'one.txt' : 'two.txt'), 'x\n'); } });
  await withApp(project, fakeDeps(run), async base => {
    const one = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'one', mode: 'edit' })).json() as ThreadSummary;
    const two = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'two', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, one.id, { run });
    await runTurn({ dataDir: project.dataDir }, two.id, { run });
    const [r1, r2] = [await get<Review>(base, `/api/app/threads/${one.id}/review`), await get<Review>(base, `/api/app/threads/${two.id}/review`)];
    const decide = (id: string, revision: string | null) => post(base, `/api/app/threads/${id}/decision`, { verdict: 'approved', revision });
    const results = await Promise.all([decide(one.id, r1.changes.revision), decide(two.id, r2.changes.revision), decide(one.id, r1.changes.revision)]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 200, 409]);
    assert.equal(fs.readFileSync(path.join(project.root, 'one.txt'), 'utf8'), 'x\n');
    assert.equal(fs.readFileSync(path.join(project.root, 'two.txt'), 'utf8'), 'x\n');
  });
});

test('a change to a submodule pointer cannot be approved, because writing files cannot apply it', async () => {
  const sub = tempProject();
  const first = sub.git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(sub.root, 'more.txt'), 'x\n');
  sub.git('add', '-A');
  sub.git('commit', '-q', '-m', 'more');
  const second = sub.git('rev-parse', 'HEAD').trim();
  await threadThatEdits(
    project => { project.git('update-index', '--add', '--cacheinfo', `160000,${first},vendor/lib`); return 'staged'; },
    cwd => execFileSync('git', ['update-index', '--cacheinfo', `160000,${second},vendor/lib`], { cwd }),
    async (base, _project, id) => {
      const review = await get<Review>(base, `/api/app/threads/${id}/review`);
      assert.equal(review.evidence.checks.find(check => check.name === 'Submodules')!.state, 'failed');
      assert.match(review.evidence.blockedBy!, /submodule/i);
    });
});

test('a Git setting that hides submodules cannot hide a moved pointer from review', async () => {
  const sub = tempProject();
  const first = sub.git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(sub.root, 'more.txt'), 'x\n');
  sub.git('add', '-A');
  sub.git('commit', '-q', '-m', 'more');
  const second = sub.git('rev-parse', 'HEAD').trim();
  await threadThatEdits(
    project => { project.git('update-index', '--add', '--cacheinfo', `160000,${first},vendor/lib`); project.git('config', 'diff.ignoreSubmodules', 'all'); return 'staged'; },
    cwd => { execFileSync('git', ['update-index', '--cacheinfo', `160000,${second},vendor/lib`], { cwd }); fs.writeFileSync(path.join(cwd, 'notes.txt'), 'hi\n'); },
    async (base, _project, id) => {
      const review = await get<Review>(base, `/api/app/threads/${id}/review`);
      assert.equal(review.evidence.checks.find(check => check.name === 'Submodules')!.state, 'failed');
      assert.match(review.evidence.blockedBy!, /submodule/i);
    });
});

test('a diff too large to show whole can be read in full for the reviewed revision', async () => {
  const big = `${'x'.repeat(200)}\n`.repeat(2500);
  await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'big.txt'), big), async (base, _project, id) => {
    const changes = await get<Changes>(base, `/api/app/threads/${id}/changes`);
    assert.equal(changes.truncated, true);
    const full = await get<{ revision: string; diff: string }>(base, `/api/app/threads/${id}/diff?revision=${changes.revision}`);
    assert.equal(full.revision, changes.revision);
    assert.ok(full.diff.length > changes.diff.length);
    assert.equal((await fetch(`${base}/api/app/threads/${id}/diff?revision=aaaaaaaaaaaa`)).status, 409);
  });
});

test('an approval interrupted after writing the files is finished on the next look, never applied twice', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    // What a crash between writing the files and recording the decision leaves behind.
    await beginApproval(base, project, thread.id);
    fs.writeFileSync(path.join(project.root, 'README.md'), 'hello\nworld\n');
    fs.writeFileSync(path.join(project.root, 'greeting.txt'), 'hi\n');
    const review = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    assert.equal(review.decision?.verdict, 'approved');
    assert.equal(fs.readFileSync(path.join(project.root, 'README.md'), 'utf8'), 'hello\nworld\n');
  });
});

test('an approval interrupted before writing anything is dropped, so the change can be approved again', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    await beginApproval(base, project, thread.id);
    const review = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    assert.equal(review.decision, null);
    assert.equal(review.evidence.blockedBy, null);
    assert.equal((await approve(base, thread.id)).status, 200);
  });
});

test('after a decision, a follow-up is refused: the thread is closed', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'rejected', revision: changes.revision });
    const refused = await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Try again' });
    assert.equal(refused.status, 409);
    assert.match((await refused.json() as { error: string }).error, /rejected/);
  });
});

test('memory is read from the repository root even when acp ui starts in a subfolder, and never returns your personal notes\' text', async () => {
  const project = tempProject();
  fs.mkdirSync(path.join(project.root, '.acp'), { recursive: true });
  fs.writeFileSync(path.join(project.root, '.acp', 'knowledge.md'), '# Project knowledge\n\n- Root.\n');
  fs.mkdirSync(path.join(project.root, 'packages', 'web'), { recursive: true });
  fs.mkdirSync(path.join(project.dataDir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(project.dataDir, 'memory', 'user.md'), 'Private preference.\n');
  await withApp({ ...project, root: path.join(project.root, 'packages', 'web') }, fakeDeps(fakeAgents()), async base => {
    const memory = await get<MemoryResponse & { user?: string }>(base, '/api/app/memory');
    assert.match(memory.knowledge, /Root\./);
    assert.equal(memory.user, undefined);
    assert.equal(memory.layers[0].summary, '1 line');
  });
});

test('a Claude message with text and several tool calls keeps all of them, in order', async () => {
  const { readAgentEvents } = await import('../src/sessions/agents.js');
  const line = JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'text', text: 'Checking.' },
    { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } },
  ] } });
  assert.deepEqual(readAgentEvents('claude', line), [{ text: 'Checking.', kind: 'message' }, { text: '$ ls …', kind: 'action' }, { text: '[Read] a.ts', kind: 'action' }]);
  assert.deepEqual(readAgentEvents('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'a' } }, { type: 'tool_use', name: 'Bash', input: { command: 'b' } }] } })).map(event => event.text), ['$ a …', '$ b …']);
});

test('a torn last line in the event log is left behind, and new events start on a line of their own', async () => {
  const project = tempProject();
  const run = fakeAgents();
  const deps = fakeDeps(run);
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello' })).json() as ThreadSummary;
    const { eventsFile } = await import('../src/sessions/worker.js');
    fs.mkdirSync(path.dirname(eventsFile(project.dataDir, thread.id)), { recursive: true });
    fs.writeFileSync(eventsFile(project.dataDir, thread.id), `${JSON.stringify({ seq: 1, turn: 0, kind: 'message', text: 'kept', at: 'x' })}\n{"seq":2,"tu`);
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const events = readEvents(project.dataDir, thread.id, 0);
    assert.deepEqual(events.map(event => [event.seq, event.kind]), [[1, 'message'], [2, 'request'], [3, 'action'], [4, 'message'], [5, 'status']]);
  });
});

test('the stream\'s thread state carries the decision', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'rejected', revision: changes.revision });
    const response = await fetch(`${base}/api/app/threads/${thread.id}/events`, { signal: AbortSignal.timeout(5000) });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let state: ThreadSummary | undefined;
    try {
      // A frame is whole only at its blank line; a chunk may end anywhere inside one.
      while (!state) {
        const { value, done } = await reader.read();
        assert.ok(!done, 'the stream ended before it sent the thread state');
        text += decoder.decode(value, { stream: true });
        const frames = text.split('\n\n');
        text = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6);
          const message = data ? JSON.parse(data) : null;
          if (message?.type === 'thread') state = message.thread;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    assert.equal(state.decided, 'rejected');
  });
});

test('overlapping agent refreshes each report the time of their own check', async () => {
  const project = tempProject();
  const base = fakeAgents();
  let probes = 0;
  // The first refresh's probe is slow; the second one's is quick.
  const run: CommandRunner = async (binary, args, options) => {
    if (binary === 'codex' && args[0] === '--version') { const mine = ++probes; if (mine === 2) await new Promise(resolve => setTimeout(resolve, 150)); }
    return base(binary, args, options);
  };
  await withApp(project, fakeDeps(run), async url => {
    await get<AgentsResponse>(url, '/api/app/agents');
    const first = get<AgentsResponse>(url, '/api/app/agents?refresh=1');
    await new Promise(resolve => setTimeout(resolve, 30));
    const second = await get<AgentsResponse>(url, '/api/app/agents?refresh=1');
    const older = await first;
    assert.ok(Date.parse(older.checkedAt) < Date.parse(second.checkedAt), `${older.checkedAt} should be before ${second.checkedAt}`);
  });
});

// ---- Projects: the sidebar's list, local folders and clones ----

test('the folder acp ui started in is the current project, and more Git folders can be added and removed', async () => {
  const project = tempProject();
  const other = tempProject();
  fs.mkdirSync(path.join(other.root, 'packages'));
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-plain-'));
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const { projects } = await get<{ projects: ProjectEntry[] }>(base, '/api/app/projects');
    assert.deepEqual(projects.map(entry => [entry.root, entry.current]), [[fs.realpathSync.native(project.root), true]]);

    // A subfolder registers the repository it belongs to.
    const added = await post(base, '/api/app/projects', { path: path.join(other.root, 'packages') });
    assert.equal(added.status, 201);
    const entry = await added.json() as ProjectEntry;
    assert.equal(entry.root, fs.realpathSync.native(other.root));
    assert.equal(entry.current, false);
    assert.equal((await post(base, '/api/app/projects', { path: other.root })).status, 409, 'once only');

    const refused = await post(base, '/api/app/projects', { path: plain });
    assert.equal(refused.status, 400);
    assert.match((await refused.json() as { error: string }).error, /not a Git repository/);
    assert.equal((await post(base, '/api/app/projects', { path: 'relative/path' })).status, 400);

    assert.equal((await post(base, `/api/app/projects/${entry.id}/remove`, {})).status, 200);
    const after = await get<{ projects: ProjectEntry[] }>(base, '/api/app/projects');
    assert.equal(after.projects.length, 1);
    assert.ok(fs.existsSync(other.root), 'removing only takes it off the list');
  });
});

test('threads, overview and memory follow the chosen project', async () => {
  const project = tempProject();
  const other = tempProject();
  fs.mkdirSync(path.join(other.root, '.acp'));
  fs.writeFileSync(path.join(other.root, '.acp', 'knowledge.md'), '# Project knowledge\n\n- Other.\n');
  const run = fakeAgents();
  await withApp(project, fakeDeps(run), async base => {
    const entry = await (await post(base, '/api/app/projects', { path: other.root })).json() as ProjectEntry;
    const q = `?project=${entry.id}`;
    assert.equal((await get<Overview>(base, `/api/app/overview${q}`)).project.root, fs.realpathSync.native(other.root));
    assert.match((await get<MemoryResponse>(base, `/api/app/memory${q}`)).knowledge, /Other\./);
    const thread = await (await post(base, `/api/app/threads${q}`, { agent: 'codex', request: 'Hi there' })).json() as ThreadSummary;
    assert.deepEqual((await get<{ threads: ThreadSummary[] }>(base, `/api/app/threads${q}`)).threads.map(item => item.id), [thread.id]);
    assert.deepEqual((await get<{ threads: ThreadSummary[] }>(base, '/api/app/threads')).threads, [], 'not in the current project');
    assert.equal((await fetch(`${base}/api/app/threads?project=nope`)).status, 404);
  });
});

test('a project can be cloned from a Git address into a folder you choose', async () => {
  const project = tempProject();
  const source = tempProject();
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-clones-'));
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const cloned = await post(base, '/api/app/projects/clone', { url: pathToFileURL(source.root).href, parent });
    assert.equal(cloned.status, 201);
    const entry = await cloned.json() as ProjectEntry;
    assert.equal(entry.root, fs.realpathSync.native(path.join(parent, path.basename(source.root))));
    assert.ok(fs.existsSync(path.join(entry.root, 'README.md')));
    assert.equal((await post(base, '/api/app/projects/clone', { url: pathToFileURL(source.root).href, parent })).status, 409, 'the folder is taken');
    for (const url of ['--upload-pack=touch /tmp/x', 'ext::sh -c touch% /tmp/x', '/just/a/path']) {
      assert.equal((await post(base, '/api/app/projects/clone', { url, parent })).status, 400, url);
    }
  });
});

test('folders can be browsed to pick a project, and inside a project to pick context', async () => {
  const project = tempProject();
  fs.mkdirSync(path.join(project.root, 'src', 'pages'), { recursive: true });
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    // A parent of this test's own, so other folders in the system's temp folder cannot push it off the list.
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-browse-'));
    fs.mkdirSync(path.join(own, 'repo'));
    fs.mkdirSync(path.join(own, 'plain'));
    execFileSync('git', ['init', '-q'], { cwd: path.join(own, 'repo') });
    const listing = await get<FolderListing>(base, `/api/app/folders?path=${encodeURIComponent(own)}`);
    assert.deepEqual(listing.entries.map(entry => [entry.name, entry.isGit]), [['plain', false], ['repo', true]]);
    const inside = await get<FolderListing>(base, '/api/app/folders?scope=project');
    assert.ok(inside.entries.some(entry => entry.path === 'src'));
    assert.equal(inside.entries.some(entry => entry.name === '.git'), false);
    const deeper = await get<FolderListing>(base, '/api/app/folders?scope=project&path=src');
    assert.deepEqual(deeper.entries.map(entry => entry.path), ['src/pages']);
    assert.equal((await fetch(`${base}/api/app/folders?scope=project&path=..`)).status, 400);
  });
});

// ---- The composer's +: attachments, context folders, skills and MCP servers ----

test('the + menu lists acp\'s words, every skill a task can get, and imported MCP servers', async () => {
  const project = tempProject();
  fs.mkdirSync(path.join(project.root, '.acp', 'skills', 'house-style'), { recursive: true });
  fs.writeFileSync(path.join(project.root, '.acp', 'skills', 'house-style', 'SKILL.md'), '---\nname: house-style\ndescription: Our tone.\n---\nBe brief.\n');
  fs.writeFileSync(path.join(project.root, '.acp', 'mcp.json'), JSON.stringify({ servers: { github: { from: 'Claude Code', transport: 'http', url: 'https://example.invalid/mcp' } } }));
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const inventory = await get<Capabilities>(base, '/api/app/capabilities');
    assert.ok(inventory.commands.length > 0);
    const style = inventory.skills.find(skill => skill.name === 'house-style')!;
    assert.equal(style.source, 'this project');
    assert.equal(style.summary, 'Our tone.');
    assert.ok(inventory.skills.some(skill => skill.source === 'built in'));
    assert.deepEqual(inventory.mcp.map(server => [server.name, server.from, server.transport]), [['github', 'Claude Code', 'http']]);
  });
});

test('a message carries attached files, folders, skills and MCP servers to the agent, and none of it lands in the change', async () => {
  const project = tempProject();
  fs.mkdirSync(path.join(project.root, 'src'));
  fs.writeFileSync(path.join(project.root, 'src', 'a.ts'), 'export {};\n');
  fs.mkdirSync(path.join(project.root, '.acp'));
  fs.writeFileSync(path.join(project.root, '.acp', 'mcp.json'), JSON.stringify({ servers: { github: { from: 'Claude Code', transport: 'http', url: 'https://example.invalid/mcp' } } }));
  project.git('add', '-A');
  project.git('commit', '-q', '-m', 'src');
  const { loadCatalog } = await import('../src/design/skills.js');
  const shipped = loadCatalog()[0].name;
  const inputs: string[] = [];
  const base = fakeAgents();
  const run: CommandRunner = async (binary, args, opts = {}) => {
    if (binary === 'codex' && args[0] === 'exec') inputs.push(opts.input ?? '');
    return base(binary, args, opts);
  };
  const deps = fakeDeps(run);
  await withApp(project, deps, async url => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploaded = await post(url, '/api/app/attachments', { name: '../shot one.png', type: 'image/png', data: png.toString('base64') });
    assert.equal(uploaded.status, 201);
    const attachment = await uploaded.json() as Attachment;
    assert.equal(attachment.size, 8);
    assert.doesNotMatch(attachment.name, /[\/\\]/, 'a name never carries a path');

    const created = await post(url, '/api/app/threads', { agent: 'codex', request: 'Match the screenshot', mode: 'edit', context: { attachments: [attachment.id], folders: ['src'], skills: [shipped], mcp: ['github'] } });
    assert.equal(created.status, 201);
    const thread = await created.json() as ThreadSummary;
    const detail = await get<ThreadDetail>(url, `/api/app/threads/${thread.id}`);
    const copied = path.join(detail.worktree, '.acp', 'local', 'attachments', `${attachment.id}-${attachment.name}`);
    assert.deepEqual(fs.readFileSync(copied), png);
    assert.ok(fs.existsSync(path.join(detail.worktree, '.claude', 'skills', shipped)));

    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const prompt = inputs[0];
    assert.match(prompt, /Match the screenshot/);
    assert.match(prompt, new RegExp(`\\.acp/local/attachments/${attachment.id}-`));
    assert.match(prompt, /src/);
    assert.match(prompt, new RegExp(shipped));
    assert.match(prompt, /github/);

    const changes = await get<Changes>(url, `/api/app/threads/${thread.id}/changes`);
    assert.deepEqual(changes.files, [], 'attachments and attached skills are not part of the change');

    const turns = (await get<ThreadDetail>(url, `/api/app/threads/${thread.id}`)).turnsList;
    assert.equal(turns[0].request, 'Match the screenshot', 'the person\'s words stay as written');
    assert.deepEqual(turns[0].context?.attachments.map(item => item.name), [attachment.name]);
    assert.deepEqual(turns[0].context?.folders, ['src']);
  });
});

test('a skill chosen for one turn is withdrawn when a follow-up chooses none', async () => {
  const project = tempProject();
  const { loadCatalog } = await import('../src/design/skills.js');
  const shipped = loadCatalog()[0].name;
  const deps = fakeDeps(fakeAgents());
  await withApp(project, deps, async url => {
    const created = await post(url, '/api/app/threads', { agent: 'codex', request: 'Fix the typo', mode: 'edit', context: { skills: [shipped] } });
    assert.equal(created.status, 201);
    const thread = await created.json() as ThreadSummary;
    const detail = await get<ThreadDetail>(url, `/api/app/threads/${thread.id}`);
    // Codex reads .agents/skills; both folders get the copy, so both are checked.
    const copies = ['.claude', '.agents'].map(folder => path.join(detail.worktree, folder, 'skills', shipped));
    await runTurn({ dataDir: project.dataDir }, thread.id, { run: fakeAgents() });
    for (const copy of copies) assert.ok(fs.existsSync(copy), `the worker keeps the skill chosen for the turn in ${copy}`);
    assert.equal((await post(url, `/api/app/threads/${thread.id}/messages`, { text: 'Now the heading' })).status, 200);
    for (const copy of copies) assert.equal(fs.existsSync(copy), false, `the next turn chose no skills, so ${copy} is gone`);
  });
});

test('a follow-up sent without the app (CLI or sessions route) also withdraws the skill chosen earlier', async () => {
  const project = tempProject();
  const { loadCatalog } = await import('../src/design/skills.js');
  const shipped = loadCatalog()[0].name;
  const deps = fakeDeps(fakeAgents());
  await withApp(project, deps, async url => {
    const created = await post(url, '/api/app/threads', { agent: 'codex', request: 'Fix the typo', mode: 'edit', context: { skills: [shipped] } });
    const thread = await created.json() as ThreadSummary;
    const detail = await get<ThreadDetail>(url, `/api/app/threads/${thread.id}`);
    const copies = ['.claude', '.agents'].map(folder => path.join(detail.worktree, folder, 'skills', shipped));
    await runTurn({ dataDir: project.dataDir }, thread.id, { run: fakeAgents() });
    for (const copy of copies) assert.ok(fs.existsSync(copy));
    // `acp send` and POST /api/sessions/<id>/messages call sendFollowUp with no prepare step.
    await sendFollowUp({ root: project.root, worktreeDir: project.worktreeDir, dataDir: project.dataDir }, thread.id, 'Now the heading', deps);
    for (const copy of copies) assert.equal(fs.existsSync(copy), false, `${copy} was chosen only for the first turn`);
  });
});

test('context that does not exist or points outside the project is refused before anything starts', async () => {
  const project = tempProject();
  const { deps } = { deps: fakeDeps(fakeAgents()) };
  await withApp(project, deps, async base => {
    const start = (context: unknown) => post(base, '/api/app/threads', { agent: 'codex', request: 'x', context });
    assert.equal((await start({ attachments: ['nope'] })).status, 400);
    assert.equal((await start({ folders: ['../outside'] })).status, 400);
    assert.equal((await start({ folders: ['missing'] })).status, 400);
    assert.equal((await start({ skills: ['no-such-skill'] })).status, 400);
    assert.equal((await start({ mcp: ['no-such-server'] })).status, 400);
    assert.deepEqual((await get<{ threads: ThreadSummary[] }>(base, '/api/app/threads')).threads, []);
    const big = Buffer.alloc(11 * 1024 * 1024).toString('base64');
    assert.equal((await post(base, '/api/app/attachments', { name: 'big.bin', type: 'application/octet-stream', data: big })).status, 413);
  });
});

test('a follow-up can carry its own attachments', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const attachment = await (await post(base, '/api/app/attachments', { name: 'notes.txt', type: 'text/plain', data: Buffer.from('more').toString('base64') })).json() as Attachment;
    assert.equal((await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Use these notes', context: { attachments: [attachment.id] } })).status, 200);
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.ok(fs.existsSync(path.join(detail.worktree, '.acp', 'local', 'attachments', `${attachment.id}-notes.txt`)));
    assert.deepEqual(detail.turnsList[1].context?.attachments.map(item => item.name), ['notes.txt']);
  });
});

// ---- Approval writes exactly the reviewed result, and is settled only from it ----

test('finishing an approval that was never started is an error, not an empty decision', async () => {
  const { DecisionStore } = await import('../src/app/decisions.js');
  const store = new DecisionStore(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-dec-')));
  try {
    assert.throws(() => store.finish('s-none'), /no approval in progress/i);
  } finally {
    store.close();
  }
});

test('git settings that rewrite whitespace cannot change what approval writes', async () => {
  await threadThatEdits(
    project => { fs.writeFileSync(path.join(project.root, 'notes.md'), 'one\n'); project.git('config', 'apply.whitespace', 'fix'); },
    cwd => fs.writeFileSync(path.join(cwd, 'notes.md'), 'one\ntwo  \n'),
    async (base, project, id) => {
      assert.equal((await approve(base, id)).status, 200);
      assert.equal(fs.readFileSync(path.join(project.root, 'notes.md'), 'utf8'), 'one\ntwo  \n');
    });
});

// Only where Git tracks the executable bit: with core.fileMode=false (Windows) a mode change is no change at all.
test('approval applies a change of file mode, and an interrupted one is settled by the mode actually on disk', { skip: process.platform === 'win32' }, async () => {
  await threadThatEdits(
    project => fs.writeFileSync(path.join(project.root, 'run.sh'), 'echo hi\n'),
    cwd => fs.chmodSync(path.join(cwd, 'run.sh'), 0o755),
    async (base, project, id) => {
      const review = await get<Review>(base, `/api/app/threads/${id}/review`);
      // A stop between recording the approval and writing anything: run.sh is still not executable.
      await beginApproval(base, project, id);
      const settled = await get<Review>(base, `/api/app/threads/${id}/review`);
      assert.equal(settled.decision, null, 'not finished: the project does not hold the result');
      assert.equal(settled.evidence.blockedBy, null, 'dropped: nothing was written');
      assert.equal((await approve(base, id)).status, 200);
      assert.equal(fs.statSync(path.join(project.root, 'run.sh')).mode & 0o111, 0o111);
    });
});

// The CLI and other processes send follow-ups through the same service call,
// so an approval blocks them by what it records in the data folder.
test('a follow-up from another process is refused while an approval is applying or recorded', async () => {
  const { sendFollowUp } = await import('../src/sessions/service.js');
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const where = { root: project.root, worktreeDir: project.worktreeDir, dataDir: project.dataDir };
    const { markApplying } = await import('../src/app/api.js');
    const release = markApplying(project.dataDir, thread.id);
    try { await assert.rejects(sendFollowUp(where, thread.id, 'More', deps), /being applied/); }
    finally { release(); }
    await beginApproval(base, project, thread.id);
    await assert.rejects(sendFollowUp(where, thread.id, 'More', deps), /closed/);
  });
});

test('an approval in progress is reported as in progress, not settled underneath it', async () => {
  const { DecisionStore } = await import('../src/app/decisions.js');
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    // The approval is recorded, and its files are not written yet.
    await beginApproval(base, project, thread.id);
    const { markApplying } = await import('../src/app/api.js');
    const release = markApplying(project.dataDir, thread.id);
    try {
      const during = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
      assert.match(during.evidence.blockedBy!, /being applied/);
      const follow = await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'More' });
      assert.equal(follow.status, 409);
      const again = new DecisionStore(project.dataDir);
      assert.ok(again.pending(thread.id), 'the record is still there');
      again.close();
    } finally {
      release();
    }
  });
});

// ---- Line endings, stored recovery and partial writes ----

test('with core.autocrlf on, approval writes the reviewed change the way the project checks files out, and settles', async () => {
  await threadThatEdits(
    project => { fs.writeFileSync(path.join(project.root, 'notes.txt'), 'one\n'); project.git('config', 'core.autocrlf', 'true'); },
    cwd => fs.writeFileSync(path.join(cwd, 'notes.txt'), 'one\r\ntwo\r\n'),
    async (base, project, id) => {
      // The project's checkout carries CRLF, as Git writes it with autocrlf.
      fs.writeFileSync(path.join(project.root, 'notes.txt'), 'one\r\n');
      const approved = await approve(base, id);
      assert.equal(approved.status, 200, await approved.clone().text());
      assert.equal((await approved.json() as Review).decision!.verdict, 'approved');
      const reviewed = execFileSync('git', ['hash-object', '--stdin'], { input: 'one\ntwo\n', encoding: 'utf8' }).trim();
      assert.equal(project.git('hash-object', 'notes.txt').trim(), reviewed, 'Git sees exactly the reviewed content');
    });
});

// Content, not modes: where Git ignores the executable bit, a mode-only partial write would look like nothing written.
test('an approval interrupted after a partial write is kept, and settles once the files are back as they were', async () => {
  await threadThatEdits(
    project => { fs.writeFileSync(path.join(project.root, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(project.root, 'b.txt'), 'one\n'); },
    cwd => { fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\ntwo\n'); fs.writeFileSync(path.join(cwd, 'b.txt'), 'one\ntwo\n'); },
    async (base, project, id) => {
      await beginApproval(base, project, id);
      // The stop came after a.txt was written and before b.txt.
      fs.writeFileSync(path.join(project.root, 'a.txt'), 'one\ntwo\n');
      const partial = await get<Review>(base, `/api/app/threads/${id}/review`);
      assert.equal(partial.decision, null);
      assert.match(partial.evidence.blockedBy!, /stopped part way/);
      fs.writeFileSync(path.join(project.root, 'a.txt'), 'one\n');
      const restored = await get<Review>(base, `/api/app/threads/${id}/review`);
      assert.equal(restored.evidence.blockedBy, null, 'back as it was: the approval never happened');
      assert.equal((await approve(base, id)).status, 200);
    });
});

test('an interrupted approval settles from what it recorded, even after the worktree is gone', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    await beginApproval(base, project, thread.id);
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    project.git('worktree', 'remove', '--force', detail.worktree);
    // Nothing was written: the record goes and the thread can be decided again.
    const review = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    assert.doesNotMatch(review.evidence.blockedBy ?? '', /stopped part way|being settled/);
    const { DecisionStore } = await import('../src/app/decisions.js');
    const store = new DecisionStore(project.dataDir);
    try { assert.equal(store.pending(thread.id), null); } finally { store.close(); }
  });
});

test('a tracked file replaced by a folder of the same name is approved and settles', async () => {
  await threadThatEdits(
    project => fs.writeFileSync(path.join(project.root, 'config'), 'port=1\n'),
    cwd => { fs.rmSync(path.join(cwd, 'config')); fs.mkdirSync(path.join(cwd, 'config')); fs.writeFileSync(path.join(cwd, 'config', 'default.json'), '{"port":1}\n'); },
    async (base, project, id) => {
      const approved = await approve(base, id);
      assert.equal(approved.status, 200, await approved.clone().text());
      assert.equal(fs.readFileSync(path.join(project.root, 'config', 'default.json'), 'utf8'), '{"port":1}\n');
    });
});

// ---- What the log keeps ----

test('commands an agent runs are logged by program only, so a secret in their arguments never reaches the log', async () => {
  const { readAgentEvents } = await import('../src/sessions/agents.js');
  const secret = `ghp_${'s'.repeat(36)}`;
  const claude = readAgentEvents('claude', JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Bash', input: { command: `GITHUB_TOKEN=${secret} gh api user` } },
    { type: 'tool_use', name: 'Bash', input: { command: `curl -H "Authorization: Bearer ${secret}" https://x.example` } },
    { type: 'tool_use', name: 'WebFetch', input: { url: `https://x.example/p?token=${secret}` } },
  ] } }));
  const codex = readAgentLine('codex', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: `bash -lc 'export TOKEN=${secret}; npm test'` } }));
  for (const event of [...claude, codex]) assert.ok(!event.text!.includes(secret), event.text);
  assert.deepEqual(claude.map(event => event.text), ['$ gh …', '$ curl …', '[WebFetch] https://x.example']);
  // The agent's own description of a step is free text, so it can hold a token too: it is not logged.
  const described = readAgentEvents('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'gh auth status', description: `Check ${secret} works` } }] } }));
  assert.deepEqual(described.map(event => event.text), ['$ gh …']);
  assert.equal(codex.text, '$ bash …');
});

// ---- Switching agents inside a thread ----

test('a follow-up can switch the thread to another agent, which starts its own conversation with the earlier requests', async () => {
  const project = tempProject();
  const calls: Array<{ binary: string; args: string[]; input?: string }> = [];
  const run = fakeAgents({ claude: true, calls });
  const deps = fakeDeps(run);
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const switched = await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Now polish it', agent: 'claude' });
    assert.equal(switched.status, 200, await switched.clone().text());
    const summary = await switched.json() as ThreadSummary;
    assert.equal(summary.agent, 'claude');
    assert.equal(summary.agentName, 'Claude Code');
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const last = calls.at(-1)!;
    assert.equal(last.binary, 'claude');
    assert.ok(last.args.includes('--session-id'), 'a new conversation, not a resume of the other agent\'s');
    assert.match(last.input ?? '', /Say hello/);
    assert.match(last.input ?? '', /Now polish it/);
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(detail.status, 'done');
    assert.equal(detail.agent, 'claude');
    assert.deepEqual(detail.turnsList.map(turn => turn.agentName), ['Codex', 'Claude Code'], 'each turn keeps the agent that ran it');
  });
});

test('switching to an agent that cannot start is refused and changes nothing', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const refused = await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Go', agent: 'claude' });
    assert.equal(refused.status, 400);
    assert.match((await refused.json() as { error: string }).error, /not signed in/);
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(detail.agent, 'codex');
    assert.equal(detail.turnsList.length, 1);
  });
});

// ---- Follow-ups through either API ----

test('a follow-up to a decided thread is refused through the sessions API too', async () => {
  const { createSessionsApi } = await import('../src/sessions/api.js');
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const { changes } = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    await post(base, `/api/app/threads/${thread.id}/decision`, { verdict: 'rejected', revision: changes.revision });
  });
  const api = createSessionsApi({ root: project.root, worktreeDir: project.worktreeDir, dataDir: project.dataDir }, deps, {token:'test-session-api-token'});
  const server = http.createServer(async (request, response) => { if (!(await api(request, response, new URL(request.url ?? '/', 'http://x')))) { response.writeHead(404); response.end(); } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { sessions } = await (await fetch(`${base}/api/sessions`,{headers:{authorization:'Bearer test-session-api-token'}})).json() as { sessions: Array<{ id: string }> };
    const refused = await fetch(`${base}/api/sessions/${sessions[0].id}/messages`, { method:'POST', headers:{authorization:'Bearer test-session-api-token','content-type':'application/json'},body:JSON.stringify({text:'More'}) });
    assert.equal(refused.status, 409);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a follow-up refused because the agent is working leaves its worktree untouched', async () => {
  const { project, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    const attachment = await (await post(base, '/api/app/attachments', { name: 'notes.txt', type: 'text/plain', data: Buffer.from('more').toString('base64') })).json() as Attachment;
    const refused = await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Use these', context: { attachments: [attachment.id] } });
    assert.equal(refused.status, 409);
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(fs.existsSync(path.join(detail.worktree, '.acp', 'local', 'attachments')), false);
  });
});

// ---- Context: names, links and the person's own words ----

test('an upload named meta.json reaches the agent as uploaded', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const attachment = await (await post(base, '/api/app/attachments', { name: 'meta.json', type: 'application/json', data: Buffer.from('{"mine":true}').toString('base64') })).json() as Attachment;
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Read it', mode: 'edit', context: { attachments: [attachment.id] } })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(fs.readFileSync(path.join(detail.worktree, '.acp', 'local', 'attachments', `${attachment.id}-meta.json`), 'utf8'), '{"mine":true}');
  });
});

test('an MCP name that is only an inherited property is refused', async () => {
  const project = tempProject();
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    assert.equal((await post(base, '/api/app/threads', { agent: 'codex', request: 'x', context: { mcp: ['toString'] } })).status, 400);
  });
});

test('the person\'s own words are kept whole, even when they contain acp\'s own heading', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const attachment = await (await post(base, '/api/app/attachments', { name: 'a.txt', type: 'text/plain', data: Buffer.from('a').toString('base64') })).json() as Attachment;
    const words = 'Before\n\n# Added to this message\nmy own heading';
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: words, mode: 'edit', context: { attachments: [attachment.id] } })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(detail.turnsList[0].request, words);
  });
});

test('a linked folder that leads outside the project is neither listed nor taken as context', async () => {
  const project = tempProject();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-outside-'));
  fs.mkdirSync(path.join(outside, 'secret-dir'));
  fs.symlinkSync(outside, path.join(project.root, 'linked'), 'dir');
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    assert.equal((await fetch(`${base}/api/app/folders?scope=project&path=linked`)).status, 400);
    assert.equal((await post(base, '/api/app/threads', { agent: 'codex', request: 'x', context: { folders: ['linked'] } })).status, 400);
  });
});

test('attachments are not written through a link in the worktree', async () => {
  const project = tempProject();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-outside-'));
  // The repository itself carries .acp/local as a link to somewhere else.
  fs.mkdirSync(path.join(project.root, '.acp'));
  fs.symlinkSync(outside, path.join(project.root, '.acp', 'local'), 'dir');
  project.git('add', '-A');
  project.git('commit', '-q', '-m', 'link');
  await withApp(project, fakeDeps(fakeAgents()), async base => {
    const attachment = await (await post(base, '/api/app/attachments', { name: 'a.txt', type: 'text/plain', data: Buffer.from('a').toString('base64') })).json() as Attachment;
    const refused = await post(base, '/api/app/threads', { agent: 'codex', request: 'x', context: { attachments: [attachment.id] } });
    assert.equal(refused.status, 400);
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});

test('plain http clone addresses are refused, so a stored credential is never sent unencrypted', async () => {
  const { cloneAddressProblem } = await import('../src/app/projects.js');
  assert.match(cloneAddressProblem('http://git.example/repo.git') ?? '', /https/);
  assert.equal(cloneAddressProblem('https://git.example/repo.git'), null);
});

// ---- A turn being prepared belongs to that turn only ----

/** A thread that finished turn 1, with deps that count worker starts. */
async function finishedThread() {
  const { project, run, deps } = editingProject();
  const starts: string[] = [];
  const counting: SessionDeps = { ...deps, startWorker: id => { starts.push(id); return deps.startWorker(id); } };
  const where = { root: project.root, worktreeDir: project.worktreeDir, dataDir: project.dataDir };
  const { startSession } = await import('../src/sessions/service.js');
  const session = await startSession(where, { agent: 'codex', request: 'Say hello', mode: 'edit' }, counting);
  await runTurn({ dataDir: project.dataDir }, session.id, { run });
  starts.length = 0;
  return { project, where, deps: counting, starts, id: session.id };
}

test('a follow-up stopped while it is being prepared never starts, and does not take over a newer turn', async () => {
  const { sendFollowUp, stopSession, showSession } = await import('../src/sessions/service.js');
  const { where, deps, starts, id } = await finishedThread();
  let finish!: () => void;
  const slow = sendFollowUp(where, id, 'Turn two', deps, { prepare: () => new Promise<void>(resolve => { finish = resolve; }) });
  while (!finish) await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(stopSession(where, id, deps), /still starting/);
  // Stand in for an older ACP process ending the preparation's turn.
  const {SessionStore}=await import('../src/sessions/store.js');
  const legacy=new SessionStore(where.dataDir); legacy.stop(id,2); legacy.close();
  await sendFollowUp(where, id, 'Turn three', deps);
  finish();
  await assert.rejects(slow, /stopped before it started/);
  assert.equal(starts.length, 1, 'only turn three started a worker');
  const { session, turns } = await showSession(where, id, deps);
  assert.equal(session.status, 'working');
  assert.deepEqual(turns.map(turn => [turn.n, turn.outcome ?? null]), [[1, 'done'], [2, 'stopped'], [3, null]]);
});

test('a failed preparation does not undo a newer turn', async () => {
  const { sendFollowUp, stopSession, showSession } = await import('../src/sessions/service.js');
  const { where, deps, id } = await finishedThread();
  let fail!: (error: Error) => void;
  const slow = sendFollowUp(where, id, 'Turn two', deps, { prepare: () => new Promise<void>((_resolve, reject) => { fail = reject; }) });
  while (!fail) await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(stopSession(where, id, deps), /still starting/);
  // Stand in for an older ACP process ending the preparation's turn.
  const {SessionStore}=await import('../src/sessions/store.js');
  const legacy=new SessionStore(where.dataDir); legacy.stop(id,2); legacy.close();
  await sendFollowUp(where, id, 'Turn three', deps);
  fail(new Error('copy failed'));
  await assert.rejects(slow, /copy failed/);
  const { session, turns } = await showSession(where, id, deps);
  assert.equal(session.status, 'working');
  assert.equal(turns.length, 3);
});

test('a session with an unrecorded worker stays occupied even after preparation ages', async () => {
  const { SessionStore } = await import('../src/sessions/store.js');
  const { showSession, sendFollowUp } = await import('../src/sessions/service.js');
  const { where, deps, id } = await finishedThread();
  const store = new SessionStore(where.dataDir);
  store.openTurn(id, 'Turn two', 3);
  // As if the process died during preparation, long enough ago.
  (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): void } } }).db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(new Date(Date.now() - 60 * 60_000).toISOString(), id);
  store.close();
  const { session } = await showSession(where, id, deps);
  assert.equal(session.status, 'working');
  assert.equal(session.pid, undefined);
  await assert.rejects(() => sendFollowUp(where, id, 'Do not overlap an unrecorded worker', deps), /still working/);
});

test('files of a follow-up whose preparation failed are taken out of the worktree again', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const attachment = await (await post(base, '/api/app/attachments', { name: 'a.txt', type: 'text/plain', data: Buffer.from('a').toString('base64') })).json() as Attachment;
    const detail = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    // A file where the second attachment must go: the copy of the first is done, then the second fails.
    const second = await (await post(base, '/api/app/attachments', { name: 'b.txt', type: 'text/plain', data: Buffer.from('b').toString('base64') })).json() as Attachment;
    fs.mkdirSync(path.join(detail.worktree, '.acp', 'local', 'attachments', `${second.id}-b.txt`), { recursive: true });
    const refused = await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Use these', context: { attachments: [attachment.id, second.id] } });
    assert.ok(refused.status >= 400);
    assert.equal(fs.existsSync(path.join(detail.worktree, '.acp', 'local', 'attachments', `${attachment.id}-a.txt`)), false);
    const after = await get<ThreadDetail>(base, `/api/app/threads/${thread.id}`);
    assert.equal(after.turnsList.length, 1);
  });
});

// ---- Models, older paths and approvals another process is writing ----

test('a follow-up can change the model and stay in the same conversation', async () => {
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    const next = await (await post(base, `/api/app/threads/${thread.id}/messages`, { text: 'Again', model: 'gpt-5' })).json() as ThreadSummary;
    assert.equal(next.model, 'gpt-5');
    assert.equal(next.agent, 'codex');
  });
});

// Windows only: elsewhere a backslash is part of a name, not a separator.
test('sessions saved with Git\'s spelling of the project path are still found', { skip: process.platform !== 'win32' }, async () => {
  const { SessionStore } = await import('../src/sessions/store.js');
  const store = new SessionStore(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-spell-')));
  try {
    store.create({ id: 's-old', name: 'old', project: 'C:/code/app', agent: 'codex', mode: 'ask', files: [], worktree: 'w', branch: 'b', base: 'x' }, 'hi', 3);
    assert.equal(store.find('C:\\code\\app', 's-old')?.id, 's-old');
    assert.deepEqual(store.list('C:\\code\\app').map(session => session.id), ['s-old']);
  } finally {
    store.close();
  }
});

test('once its writer gives up, an approval is no longer being written, though that process lives on', async () => {
  const { DecisionStore } = await import('../src/app/decisions.js');
  const store = new DecisionStore(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-dec-')));
  try {
    // Another acp ui, still running: its row reads as being written...
    const generation = store.begin('s-1', { revision: 'r', note: null, applied: ['a.txt'], result: [], before: [], owner: process.ppid });
    assert.equal(store.beingWritten('s-1'), true);
    // ...until that server's attempt ends, whatever it left behind.
    store.writerDone('s-1', generation);
    assert.equal(store.beingWritten('s-1'), false);
    assert.ok(store.pending('s-1'), 'the record stays, for recovery to settle');
  } finally {
    store.close();
  }
});

test('an approval that lost the race to record itself never clears the winner as its writer', async () => {
  const { DecisionStore } = await import('../src/app/decisions.js');
  const store = new DecisionStore(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-dec-')));
  try {
    const pending = { revision: 'r', note: null, applied: ['a.txt'], result: [], before: [], owner: process.ppid };
    const winner = store.begin('s-1', pending);
    assert.throws(() => store.begin('s-1', pending));
    // The loser's clean-up names its own generation, or none, and leaves the winner's row alone.
    store.writerDone('s-1', 'some-other-generation');
    assert.equal(store.beingWritten('s-1'), true);
    store.writerDone('s-1', winner);
    assert.equal(store.beingWritten('s-1'), false);
  } finally {
    store.close();
  }
});

test('an approval another live process is writing is left alone; one whose process is gone is settled', async () => {
  const { DecisionStore } = await import('../src/app/decisions.js');
  const { project, run, deps } = editingProject();
  await withApp(project, deps, async base => {
    const thread = await (await post(base, '/api/app/threads', { agent: 'codex', request: 'Say hello', mode: 'edit' })).json() as ThreadSummary;
    await runTurn({ dataDir: project.dataDir }, thread.id, { run });
    // The test runner that started this process is alive and is not this process.
    await beginApproval(base, project, thread.id, process.ppid);
    const during = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    assert.match(during.evidence.blockedBy!, /being applied/);
    const store = new DecisionStore(project.dataDir);
    try {
      assert.ok(store.pending(thread.id), 'not dropped underneath the other process');
    } finally {
      store.close();
    }
    // Now the process that owned it has ended.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(project.dataDir, 'acp.sqlite'));
    db.prepare('UPDATE thread_decisions SET owner=? WHERE session_id=?').run(Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).trim()), thread.id);
    db.close();
    const after = await get<Review>(base, `/api/app/threads/${thread.id}/review`);
    assert.equal(after.evidence.blockedBy, null, 'nothing was written and its process is gone: dropped');
  });
});


test('review never runs a repository textconv program', async () => {
  const { readChanges } = await import('../src/app/changes.js');
  const project = tempProject();
  const converter = path.join(project.root, 'converter.cjs');
  const marker = path.join(project.root, 'converter-ran');
  fs.writeFileSync(converter, 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "ran");console.log("converted");');
  fs.writeFileSync(path.join(project.root, '.gitattributes'), 'README.md diff=custom\n');
  project.git('config', 'diff.custom.textconv', 'node ' + converter);
  const base = project.git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(project.root, 'README.md'), 'reviewed bytes\n');
  const full = await readChanges(project.root, base, 'main');
  assert.equal(fs.existsSync(marker), false);
  assert.match(full.fullDiff, /reviewed bytes/);
});

test('review excludes private attachment files even when an agent force-staged them', async () => {
  const { readChanges } = await import('../src/app/changes.js');
  const project = tempProject();
  const base = project.git('rev-parse', 'HEAD').trim();
  fs.mkdirSync(path.join(project.root, '.acp/local/attachments'), { recursive: true });
  fs.writeFileSync(path.join(project.root, '.acp/local/attachments/private.txt'), 'private upload');
  project.git('add', '-f', '.acp/local/attachments/private.txt');
  fs.writeFileSync(path.join(project.root, 'README.md'), 'public change\n');
  const full = await readChanges(project.root, base, 'main');
  assert.deepEqual(full.changes.files.map(file => file.path), ['README.md']);
  assert.equal(full.patch.includes(Buffer.from('private upload')), false);
});

test('tool step labels never log a search pattern or a quoted shell assignment', async () => {
  const { readAgentEvents, commandProgram } = await import('../src/sessions/agents.js');
  const secret = 'private-search-value';
  const events = readAgentEvents('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: secret } }] } }));
  assert.equal(events[0].text, '[Grep]');
  assert.equal(commandProgram('TOKEN="some ' + secret + '" gh api user').includes(secret), false);
  assert.equal(commandProgram('TOKEN="some secret" gh api user'), '$ command …');
});

test('an assignment the label cannot split safely never shows its value', async () => {
  const { commandProgram } = await import('../src/sessions/agents.js');
  const secret = 'SYNTHETIC_SECRET';
  for (const command of [`AUTH=Bearer\\ ${secret} curl`, `AUTH=$(echo ${secret}) curl`, `AUTH=\`${secret}\` curl`, `A=1 B=x\\ ${secret} curl`]) {
    assert.equal(commandProgram(command), '$ command …', command);
  }
  assert.equal(commandProgram('NODE_ENV=test npm test'), '$ npm …', 'plain assignments still name the program');
});


test('a symlink whose target is not UTF-8 is hashed from its bytes', async t => {
  if (process.platform === 'win32') return t.skip('Windows links have Unicode targets');
  const { stateOf } = await import('../src/app/changes.js');
  const project = tempProject();
  const target = Buffer.from([0x61, 0xff]);
  try { fs.symlinkSync(target, path.join(project.root, 'link')); }
  catch (error) { if (['EILSEQ', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) return t.skip('The file system refuses non-UTF-8 link targets'); throw error; }
  const [state] = await stateOf(project.root, ['link']);
  assert.equal(state.mode, '120000');
  assert.equal(state.sha, execFileSync('git', ['hash-object', '--stdin'], { input: target, encoding: 'utf8' }).trim());
});

test('a review refuses paths that cannot round-trip through its UTF-8 wire format', async t => {
  if (process.platform === 'win32') return t.skip('Windows file names use Unicode paths');
  const { readChanges } = await import('../src/app/changes.js');
  const project = tempProject();
  const base = project.git('rev-parse','HEAD').trim();
  try { fs.writeFileSync(Buffer.concat([Buffer.from(project.root + '/bad-'),Buffer.from([255])]), 'content'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EILSEQ') return t.skip('The file system refuses non-UTF-8 names'); throw error; }
  await assert.rejects(readChanges(project.root,base,'main'), /UTF-8/);
});


test('recovery cannot remove a replacement approval or settle a live writer', async () => {
  const { DecisionStore, markApplying } = await import('../src/app/decisions.js');
  const project=tempProject();
  const store=new DecisionStore(project.dataDir);
  const pending={revision:'one',note:null,applied:[],result:[],before:[]};
  try {
    store.begin('thread',pending);
    const original=store.pendingKey('thread');
    store.drop('thread');
    store.begin('thread',pending);
    assert.equal(store.settle('thread', original, 'drop'),false);
    assert.ok(store.pending('thread'));
    const release=markApplying(project.dataDir,'thread');
    try { assert.equal(store.settle('thread',store.pendingKey('thread'),'drop'),false); }
    finally { release(); }
    assert.equal(store.settle('thread',store.pendingKey('thread'),'drop'),true);
  } finally {store.close();}
});


test('invalid UTF-8 metadata is refused before a path can reach approval', async () => {
  const {utf8Paths}=await import('../src/app/changes.js');
  assert.throws(()=>utf8Paths(Buffer.from([98,97,100,255])), /UTF-8/);
  assert.equal(utf8Paths(Buffer.from('café.txt')), 'café.txt');
});


test('a delayed worker reserved for an older turn cannot execute the replacement turn', async () => {
  const {where,deps,id}=await finishedThread();
  const {sendFollowUp}=await import('../src/sessions/service.js');
  await sendFollowUp(where,id,'new turn',deps);
  let calls=0;
  await runTurn({dataDir:where.dataDir},id,{run:async()=>{calls++;return {code:0,stdout:'',stderr:'',missing:false};}},1);
  assert.equal(calls,0);
});

test('tool event descriptions omit credentials carried in URL paths',()=>{
 const secret='SYNTHETIC_PATH_CREDENTIAL';
 const events=readAgentEvents('claude',JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'WebFetch',input:{url:'https://example.test/reset/'+secret}}]}}));
 assert.deepEqual(events.map(event=>event.text),['[WebFetch] https://example.test']);
 assert.ok(!JSON.stringify(events).includes(secret));
});


test('private inputs are excluded before Git writes review blobs', async () => {
 const {readChanges}=await import('../src/app/changes.js'); const project=tempProject();const base=project.git('rev-parse','HEAD').trim();
 const file=path.join(project.root,'.acp/local/attachments/private.txt');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'synthetic private upload not for Git');
 fs.writeFileSync(path.join(project.root,'.gitignore'),'!.acp/\n!.acp/local/\n!.acp/local/attachments/\n');
 const sha=project.git('hash-object',file).trim();await readChanges(project.root,base,'main');
 assert.throws(()=>project.git('cat-file','-e',sha),'review must not write the attachment blob');
});

test('approval patch ignores display prefix preferences',async()=>{
 const {readChanges,checkApplies}=await import('../src/app/changes.js');const project=tempProject();const base=project.git('rev-parse','HEAD').trim();
 project.git('config','diff.noprefix','true');fs.writeFileSync(path.join(project.root,'README.md'),'edited\n');const full=await readChanges(project.root,base,'main');
 project.git('checkout','--','README.md');assert.equal(await checkApplies(project.root,full.patch),null);
});

test('approval refuses independently committed content outside the edited hunk',async()=>{
 const lines=Array.from({length:40},(_,i)=>'line '+i+'\n');
 await threadThatEdits(project=>fs.writeFileSync(path.join(project.root,'a.txt'),lines.join('')),cwd=>fs.writeFileSync(path.join(cwd,'a.txt'),lines.map((l,i)=>i===1?'agent edit\n':l).join('')),async(base,project,id)=>{
 const original=lines.map((l,i)=>i===35?'project edit\n':l).join('');fs.writeFileSync(path.join(project.root,'a.txt'),original);project.git('add','a.txt');project.git('commit','-qm','independent change');
 assert.equal((await approve(base,id)).status,409);assert.equal(fs.readFileSync(path.join(project.root,'a.txt'),'utf8'),original);
 const {DecisionStore}=await import('../src/app/decisions.js');const store=new DecisionStore(project.dataDir);try{assert.equal(store.pending(id),null);}finally{store.close();}
 });
});

test('approval refuses an independently committed mode change before writing', {skip:process.platform==='win32'},async()=>{
 await threadThatEdits(project=>fs.writeFileSync(path.join(project.root,'a.txt'),'before\n'),cwd=>fs.writeFileSync(path.join(cwd,'a.txt'),'after\n'),async(base,project,id)=>{
 project.git('config','core.fileMode','true');fs.chmodSync(path.join(project.root,'a.txt'),0o755);project.git('add','a.txt');project.git('commit','-qm','mode change');
 assert.equal((await approve(base,id)).status,409);assert.equal(fs.readFileSync(path.join(project.root,'a.txt'),'utf8'),'before\n');
 });
});

test('recorded recovery settles before inspecting an invalid worktree', async()=>{
 const {project,run,deps}=editingProject();
 await withApp(project,deps,async base=>{const thread=await(await post(base,'/api/app/threads',{agent:'codex',request:'edit',mode:'edit'})).json() as ThreadSummary;await runTurn({dataDir:project.dataDir},thread.id,{run});await beginApproval(base,project,thread.id);
 const detail=await get<ThreadDetail>(base,'/api/app/threads/'+thread.id);// Removed first: Windows refuses to overwrite Git's hidden .git file.
 const dotGit=path.join(detail.worktree,'.git');fs.rmSync(dotGit,{force:true});fs.writeFileSync(dotGit,'gitdir: /missing-acp-test-git-directory');
 await fetch(base+'/api/app/threads/'+thread.id+'/review');const {DecisionStore}=await import('../src/app/decisions.js');const store=new DecisionStore(project.dataDir);try{assert.equal(store.pending(thread.id),null);}finally{store.close();}
 });
});

test('selected context folders must exist in the destination checkout',async()=>{
 const {placeContext}=await import('../src/app/context.js');const project=tempProject();
 await assert.rejects(placeContext(project.root,project.dataDir,{folders:['missing-notes'],attachments:[],skills:[],mcp:[]}),/thread checkout/);
});

test('encoded upload bodies over sixteen MiB receive 413',async()=>{
 const project=tempProject();await withApp(project,fakeDeps(fakeAgents()),async base=>{
 const result=await post(base,'/api/app/attachments',{name:'large',data:'A'.repeat(16*1024*1024+1)});assert.equal(result.status,413);assert.match((await result.json()).error,/10 MB/);
 });
});

 test('an oversized streaming upload gets a response before its body finishes',async()=>{
 const project=tempProject();await withApp(project,fakeDeps(fakeAgents()),async base=>{
 await new Promise<void>((resolve,reject)=>{const request=http.request(base+'/api/app/attachments',{method:'POST',headers:{'content-type':'application/json'}},response=>{try{assert.equal(response.statusCode,413);response.resume();request.destroy();resolve();}catch(e){reject(e);}});request.on('error',reject);request.write('A'.repeat(17*1024*1024));});
 });
 });

 test('declared oversized uploads are refused without waiting for any body bytes',async()=>{
 const project=tempProject();await withApp(project,fakeDeps(fakeAgents()),async base=>{
 await new Promise<void>((resolve,reject)=>{const request=http.request(base+'/api/app/attachments',{method:'POST',headers:{'content-type':'application/json','content-length':20*1024*1024}},response=>{try{assert.equal(response.statusCode,413);response.resume();request.destroy();resolve();}catch(e){reject(e);}});request.setTimeout(2000,()=>request.destroy(new Error('No rejection before body upload')));request.on('error',reject);request.flushHeaders();});
 });
 });

 test('event readers resume after complete lines and do not reread idle history',async()=>{
 const {createEventReader}=await import('../src/app/api.js');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'acp-event-reader-'));const file=path.join(dir,'events.jsonl');
 const one=JSON.stringify({seq:1,text:'one'});const two=JSON.stringify({seq:2,text:'two'});fs.writeFileSync(file,one+'\n'+two.slice(0,8));
 const read=createEventReader(file);assert.deepEqual((await read(0)).map(e=>e.seq),[1]);
 const old=fs.readFileSync;fs.readFileSync=((...args:any[])=>{throw new Error('sync log reread');}) as any;
 try{assert.deepEqual(await read(1),[]);}finally{fs.readFileSync=old;}
 fs.appendFileSync(file,two.slice(8)+'\n');assert.deepEqual((await read(1)).map(e=>e.seq),[2]);assert.deepEqual(await read(2),[]);
 });

test('concurrent event polls cannot consume the same bytes twice',async()=>{
 const {createEventReader}=await import('../src/app/api.js');const bytes=Buffer.from(JSON.stringify({seq:1,text:'one'})+'\n');const original=fs.promises.open;
 fs.promises.open=(async()=>({stat:async()=>({dev:1,ino:1,size:bytes.length}),read:async(buffer:Buffer,offset:number,length:number,position:number)=>{await Promise.resolve();const count=bytes.copy(buffer,offset,position,position+length);return {bytesRead:count,buffer}},close:async()=>{}})) as any;
 try{const read=createEventReader('synthetic-event-log');const polls=await Promise.all([read(0),read(0)]);assert.deepEqual(polls.flat().map(e=>e.seq),[1]);}finally{fs.promises.open=original}
});

test('a clean committed agent change remains visible to the review queue',async()=>{
 await threadThatEdits(()=>{},cwd=>{fs.writeFileSync(path.join(cwd,'README.md'),'agent committed change\n');execFileSync('git',['add','README.md'],{cwd});execFileSync('git',['commit','-qm','agent change'],{cwd});},async(base,_project,id)=>{
  const detail=await get<ThreadDetail>(base,'/api/app/threads/'+id);assert.equal(detail.changedFiles,1);assert.deepEqual(detail.checkpoint?.changed,['README.md']);
  const review=await get<Review>(base,'/api/app/threads/'+id+'/review');assert.deepEqual(review.changes.files.map(f=>f.path),['README.md']);
 });
});

 test('a committed edit restored in the worktree has no net review changes',async()=>{
 await threadThatEdits(()=>{},cwd=>{const original=fs.readFileSync(path.join(cwd,'README.md'));fs.writeFileSync(path.join(cwd,'README.md'),'temporary committed change\n');execFileSync('git',['add','README.md'],{cwd});execFileSync('git',['commit','-qm','temporary edit'],{cwd});fs.writeFileSync(path.join(cwd,'README.md'),original);},async(base,_project,id)=>{
 const detail=await get<ThreadDetail>(base,'/api/app/threads/'+id);assert.equal(detail.changedFiles,0);assert.deepEqual(detail.checkpoint?.changed,[]);
 });
 });

test('an approval stops counting as being written even when recording that fails', async () => {
  const { markApplying, isApplying, settleWriter } = await import('../src/app/decisions.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-settle-'));
  const release = markApplying(dir, 'thread');
  // A locked database makes the record fail; follow-ups must not stay refused until a restart.
  assert.throws(() => settleWriter(() => { throw new Error('database is locked'); }, release), /locked/);
  assert.equal(isApplying(dir, 'thread'), false);
});

test('a stopping server waits until the files of an approval are written', async () => {
  const { markApplying, writesFinished } = await import('../src/app/decisions.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-drain-'));
  await writesFinished();
  const release = markApplying(dir, 'thread');
  let finished = false;
  const waiting = writesFinished().then(() => { finished = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(finished, false, 'Git may still be writing the project');
  release();
  await waiting;
  assert.equal(finished, true);
});

test('an event batch already read is kept when closing the log fails', async (t) => {
  const { createEventReader } = await import('../src/app/api.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-close-'));
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ seq: 1, turn: 1, kind: 'status', text: 'a', at: 'now' })}\n`);
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); throw new Error('EIO on close'); };
    return handle;
  });
  const read = createEventReader(file);
  assert.deepEqual((await read(0)).map(event => event.seq), [1]);
});

// ---- The secret scan against what risk review found on its first version ----

const scanToken = `ghp_${'q'.repeat(36)}`;
const scanOf = async (base: string, id: string) => (await get<Review>(base, `/api/app/threads/${id}/review`)).evidence.checks.find(check => check.name === 'Secret scan')!;
const page = 'plain line of text\n'.repeat(600);

test('a token in a file with a NUL byte is found, wherever the NUL is, and such a file is never approved with it', async () => {
  for (const body of [`${page}key ${scanToken}\n\0\n`, `\0\nkey ${scanToken}\n`]) {
    await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'a.txt'), body), async (base, project, id) => {
      const scan = await scanOf(base, id);
      assert.equal(scan.state, 'failed', scan.detail);
      assert.notEqual((await approve(base, id)).status, 200);
      assert.equal(fs.existsSync(path.join(project.root, 'a.txt')), false, 'nothing reaches the project');
    });
  }
});

test('git replace cannot show the scan another file than the one the change holds', async () => {
  await threadThatEdits(() => {}, cwd => {
    fs.writeFileSync(path.join(cwd, 'a.txt'), `key ${scanToken}\n`);
    fs.writeFileSync(path.join(cwd, 'clean.txt'), 'clean\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git('replace', git('hash-object', '-w', 'a.txt'), git('hash-object', '-w', 'clean.txt'));
  }, async (base, _project, id) => {
    assert.equal((await scanOf(base, id)).state, 'failed');
    assert.notEqual((await approve(base, id)).status, 200);
  });
});

test('renaming a file that already held a token adds nothing to scan', async () => {
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, 'old.txt'), `${page}key ${scanToken}\n`), cwd => fs.renameSync(path.join(cwd, 'old.txt'), path.join(cwd, 'new.txt')), async (base, _project, id) => {
    const scan = await scanOf(base, id);
    assert.equal(scan.state, 'passed', scan.detail);
  });
});

test('a change to a file larger than 64 MB is still read and scanned', async () => {
  const { readChanges } = await import('../src/app/changes.js');
  const project = tempProject();
  fs.writeFileSync(path.join(project.root, 'big.txt'), `${'x'.repeat(1023)}\n`.repeat(66 * 1024));
  project.git('add', '-A');
  project.git('commit', '-qm', 'big');
  const base = project.git('rev-parse', 'HEAD').trim();
  fs.appendFileSync(path.join(project.root, 'big.txt'), `key ${scanToken}\n`);
  const read = await readChanges(project.root, base, 'x');
  assert.equal(read.changes.added, 1);
  assert.match(read.scan.text, new RegExp(scanToken));
});

test('reading the contents of many changed files takes one Git process, not one each', { skip: process.platform === 'win32' }, async () => {
  const { readChanges } = await import('../src/app/changes.js');
  const project = tempProject();
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(project.root, `f${i}.txt`), `one ${i}\n`);
  project.git('add', '-A');
  project.git('commit', '-qm', 'many');
  const base = project.git('rev-parse', 'HEAD').trim();
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(project.root, `f${i}.txt`), `two ${i}\n`);
  // A git in front of the real one that notes each cat-file it is asked for.
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-git-shim-'));
  const log = path.join(shim, 'calls');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\ncase "$1" in cat-file) echo "$*" >> ${JSON.stringify(log)};; esac\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${shim}${path.delimiter}${before}`;
  try {
    const read = await readChanges(project.root, base, 'x');
    assert.equal(read.changes.files.length, 60);
  } finally {
    process.env.PATH = before;
  }
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  fs.rmSync(shim, { recursive: true, force: true });
  assert.deepEqual(calls, ['cat-file --batch'], 'one process reads every blob');
});

test('an edit of the same size made in the same second as the last index write is still in the review', async () => {
  const { readChanges } = await import('../src/app/changes.js');
  const project = tempProject();
  fs.writeFileSync(path.join(project.root, 'a.txt'), 'safe text here\n');
  project.git('add', '-A');
  project.git('commit', '-qm', 'a');
  const base = project.git('rev-parse', 'HEAD').trim();
  const index = fs.statSync(path.join(project.root, '.git', 'index'));
  fs.writeFileSync(path.join(project.root, 'a.txt'), `${scanToken.slice(0, 14)}\n`);
  // The same size, and the index's own time: Git must compare the contents.
  fs.utimesSync(path.join(project.root, 'a.txt'), index.atime, index.mtime);
  // The review reads later, as it does when a person opens it.
  await new Promise(resolve => setTimeout(resolve, 1_100));
  const read = await readChanges(project.root, base, 'x');
  assert.deepEqual(read.changes.files.map(file => file.path), ['a.txt']);
});

test('a byte order mark in front of plain text cannot hide a token, and an odd length still opens the review', async () => {
  for (const mark of [[0xff, 0xfe], [0xfe, 0xff]]) {
    await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'a.txt'), Buffer.concat([Buffer.from(mark), Buffer.from(`key ${scanToken}\n`)])), async (base, project, id) => {
      assert.equal((await scanOf(base, id)).state, 'failed', `mark ${mark}`);
      assert.notEqual((await approve(base, id)).status, 200);
      assert.equal(fs.existsSync(path.join(project.root, 'a.txt')), false);
    });
  }
  for (const mark of [[0xfe, 0xff], [0xff, 0xfe]]) {
    await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'odd.txt'), Buffer.from([...mark, 0x41, 0x00, 0x42])), async (base, _project, id) => {
      const response = await fetch(`${base}/api/app/threads/${id}/review`);
      assert.equal(response.status, 200);
      assert.deepEqual(((await response.json()) as Review).evidence.unscanned, ['odd.txt'], 'a malformed UTF-16 file is named as not checked');
    });
  }
});

test('UTF-16 without a byte order mark is read both ways, so a token in it is found', async () => {
  for (const [name, bytes] of [['le.txt', Buffer.from(`key ${scanToken}\n`, 'utf16le')], ['be.txt', (() => { const b = Buffer.from(`key ${scanToken}\n`, 'utf16le'); b.swap16(); return b; })()]] as const) {
    await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, name), bytes), async (base, _project, id) => {
      assert.equal((await scanOf(base, id)).state, 'failed', name);
    });
  }
});

test('a file with a UTF-16 mark counts as read only when it really is UTF-16 text', async () => {
  const { gzipSync } = await import('node:zlib');
  const utf32le = Buffer.alloc((`key ${scanToken}\n`.length + 1) * 4);
  [...`\ufeffkey ${scanToken}\n`].forEach((char, at) => utf32le.writeUInt32LE(char.codePointAt(0)!, at * 4));
  let packed = Buffer.concat([Buffer.from([0xff, 0xfe]), gzipSync(`key ${scanToken}\n`)]);
  if (packed.length % 2) packed = Buffer.concat([packed, Buffer.from([0])]);
  for (const [name, bytes] of [['wide.txt', utf32le], ['packed.bin', packed]] as const) {
    await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, name), bytes), async (base, _project, id) => {
      const review = await get<Review>(base, `/api/app/threads/${id}/review`);
      assert.deepEqual(review.evidence.unscanned, [name]);
      assert.notEqual(review.evidence.checks.find(check => check.name === 'Secret scan')!.state, 'passed', name);
    });
  }
});

test('a change made only of files .gitignore leaves out still names them, and cannot be approved', async () => {
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, '.gitignore'), '*.log\n'), cwd => fs.writeFileSync(path.join(cwd, 'debug.log'), 'trace\n'), async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.deepEqual(review.changes.files, []);
    const left = review.evidence.checks.find(check => check.name === 'Left out');
    assert.ok(left, 'a check names what was left out');
    assert.match(left.detail, /debug\.log/);
    assert.notEqual((await approve(base, id)).status, 200);
  });
});

test('a line already there is not taken as added when the file gains a NUL, whatever its letters', async () => {
  const line = `café key ${scanToken}\n`;
  await threadThatEdits(project => fs.writeFileSync(path.join(project.root, 'notes.txt'), line), cwd => fs.appendFileSync(path.join(cwd, 'notes.txt'), '\0\n'), async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.notEqual(review.evidence.checks.find(check => check.name === 'Secret scan')!.state, 'failed', 'the token was there before');
    assert.deepEqual(review.evidence.unscanned, ['notes.txt'], 'the NUL still makes it a file the scan cannot fully read');
  });
});

test('bytes that are not UTF-8 text and hold no NUL are named as not checked', async () => {
  const { deflateSync } = await import('node:zlib');
  // Compressed, with any NUL changed so none is left: data no reading shows, and nothing marks it as binary.
  const packed = Buffer.from(deflateSync(`key ${scanToken}\nextra0`).map(byte => byte || 1));
  assert.equal(packed.includes(0), false, 'the case CodeRabbit found: no NUL');
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(packed), 'and not UTF-8');
  await threadThatEdits(() => {}, cwd => fs.writeFileSync(path.join(cwd, 'packed.bin'), packed), async (base, _project, id) => {
    const review = await get<Review>(base, `/api/app/threads/${id}/review`);
    assert.deepEqual(review.evidence.unscanned, ['packed.bin']);
    assert.notEqual(review.evidence.checks.find(check => check.name === 'Secret scan')!.state, 'passed');
  });
});
