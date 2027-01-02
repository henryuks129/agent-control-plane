// The update's wait for agents, end to end: acp's real server and real
// session workers, a stand-in agent program, and the app's own flow
// (desktop/src/core/update/flow.ts) with nothing mocked between them. Only
// the dialogs (answered here) and the installer (a stand-in) are not real.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startUi } from '../src/cli/ui.js';
import { groupAlive, installGate, listWorkers, stopWorkerGroup, type Worker } from '../desktop/src/core/update/agents.js';
import { installWhenAgentsFinish, listAgents, serverClient } from '../desktop/src/core/update/flow.js';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const runText = (file: string, args: string[]) => new Promise<string>((resolve, reject) => execFile(file, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(String(stdout)))));
const taskkill = (pid: number) => { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
async function until(what: string, check: () => boolean | Promise<boolean>, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return;
  throw new Error(`timed out waiting for: ${what}`);
}

/** The wait between looks, which fails the test rather than looping past it when the update never goes ahead. */
function lookAgainUpTo(looks: number) {
  let count = 0;
  return async () => {
    if (++count > looks) throw new Error(`the update was still waiting after ${looks} looks`);
    await sleep(200);
  };
}

/** A project, a stand-in `codex` on PATH that works until it is stopped, and acp's server on it. */
async function realServer() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-flow-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T'); git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n'); git('add', '-A'); git('commit', '-qm', 'init');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-flow-bin-'));
  const agents = path.join(bin, 'agents');
  fs.writeFileSync(path.join(bin, 'agent.cjs'), `const fs = require('fs'); const a = process.argv.slice(2);
if (a[0] === '--version') console.log('codex-cli 0.160.0');
else if (a[0] === 'login' && a[1] === 'status') console.log('Logged in using ChatGPT');
else if (a.includes('exec')) { fs.appendFileSync(${JSON.stringify(agents)}, process.pid + '\\n'); console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-' + process.pid })); setInterval(() => {}, 1000); }
else process.exit(1);\n`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), `@"${process.execPath}" "%~dp0agent.cjs" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'agent.cjs')}" "$@"\n`, { mode: 0o755 });
  const before = { path: process.env.PATH, cwd: process.cwd() };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.chdir(root);
  const token = 'update-flow-test-token-0123456789abcdef';
  const quiet = console.log; console.log = () => {};
  const server = startUi({ dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') }, 0, '127.0.0.1', { ACP_API_TOKEN: token });
  await new Promise<void>((resolve, reject) => { server.once('listening', () => resolve()); server.once('error', reject); });
  console.log = quiet;
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const client = serverClient(() => ({ origin: base, token }));
  const post = (route: string, body: unknown) => fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const agentPids = () => (fs.existsSync(agents) ? fs.readFileSync(agents, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  const thread = async (id: string) => (await client.threads())!.find(row => row.id === id)!;
  // Only this test's workers: other test files may run acp workers at the same time.
  const ours = async (): Promise<Worker[] | null> => {
    const threads = new Set(((await client.threads()) ?? []).map(row => row.id));
    const all = await listWorkers(process.platform, process.execPath, runText, { flag: 'sessions:work' });
    return all && all.filter(worker => threads.has(worker.sessionId));
  };
  const start = async () => {
    const started = await post('/api/app/threads', { agent: 'codex', request: 'Work for a while', mode: 'edit' });
    assert.equal(started.status, 201, await started.clone().text());
    const summary = await started.json() as { id: string; name: string };
    const count = agentPids().length;
    await until('the stand-in agent to be working', () => agentPids().length > count);
    await until('acp to count the thread as working', async () => (await thread(summary.id)).status === 'working');
    return summary;
  };
  const close = async () => {
    for (const pid of agentPids()) try { process.kill(pid, 'SIGKILL'); } catch { /* ended */ }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    process.chdir(before.cwd);
    process.env.PATH = before.path;
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  };
  return { base, client, post, agentPids, thread, ours, start, close };
}

test('an update waits for a working agent; Stop Them and Install Now stops it as acp’s own Stop, holds new turns, then installs', { timeout: 120_000 }, async () => {
  const s = await realServer();
  try {
    const { id, name } = await s.start();
    const asked: Array<{ state: string; words: string }> = [];
    const log: string[] = [];
    let installs = 0;
    let waited = 0;
    await installWhenAgentsFinish({
      client: s.client,
      listWorkers: s.ours,
      exclusive: task => task(),
      ask: async (gate, words, outside) => { asked.push({ state: gate.state, words }); assert.equal(outside, 0, 'this project’s own thread is not counted as another project’s'); return 'stop'; },
      install: async () => {
        installs++;
        // By now: recorded as stopped, as acp's own Stop records it, and nothing of the turn runs.
        assert.equal((await s.thread(id)).status, 'stopped');
        for (const pid of s.agentPids()) assert.equal(alive(pid), false, `agent ${pid} still runs`);
        assert.deepEqual(await s.ours(), [], 'no worker is left');
        // Held: a message sent now is refused before it is recorded.
        const during = await s.post(`/api/app/threads/${id}/messages`, { text: 'one more thing' });
        assert.equal(during.status, 409);
        assert.match(((await during.json()) as { error: string }).error, /installing an update/);
      },
      waiting: () => { waited++; },
      reask: () => false,
      pause: lookAgainUpTo(100),
      stopGroup: pid => stopWorkerGroup(pid, { taskkill }),
      groupAlive,
      log: line => log.push(line),
    });
    assert.equal(installs, 1, 'the install step ran once, after the stop');
    assert.ok(waited >= 1, 'it waited first');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].state, 'busy');
    assert.match(asked[0].words, new RegExp(name), 'the person is shown which agent would stop');
    assert.deepEqual(log.filter(line => /refused/.test(line)), [], `acp took the stop: ${log.join(' | ')}`);
  } finally { await s.close(); }
});

test('an agent whose worker died holds the update only until acp records its turn as over, and can be stopped like any other', { timeout: 120_000 }, async () => {
  const s = await realServer();
  try {
    const gate = () => installGate({ hold: on => s.client.hold(on), list: () => listAgents({ client: s.client, listWorkers: s.ours }) });
    const killWorkerOnly = async (id: string) => {
      const worker = (await s.ours())!.find(row => row.sessionId === id)!;
      process.kill(worker.pid, 'SIGKILL');
      await until('the worker to end', () => !alive(worker.pid));
    };

    // The agent goes on alone: acp still counts the turn as working, so the update waits and names it.
    const first = await s.start();
    await killWorkerOnly(first.id);
    if (process.platform !== 'win32') {
      const busy = await gate();
      assert.equal(busy.state, 'busy');
      assert.deepEqual(busy.state === 'busy' && busy.workers.map(worker => [worker.sessionId, worker.pid]), [[first.id, 0]], 'seen through acp, with no worker to signal');
    }
    // Once the agent ends too, acp records the turn as over, and the update goes ahead.
    for (const pid of s.agentPids()) try { process.kill(pid, 'SIGKILL'); } catch { /* ended */ }
    await until('acp to record the turn as over', async () => (await s.thread(first.id)).status !== 'working');
    assert.equal((await gate()).state, 'go');
    await s.client.hold(false);

    // The same, stopped from the update instead: acp's own stop ends what is left.
    const second = await s.start();
    await killWorkerOnly(second.id);
    let installs = 0;
    await installWhenAgentsFinish({
      client: s.client,
      listWorkers: s.ours,
      exclusive: task => task(),
      ask: async () => 'stop',
      install: async () => { installs++; assert.notEqual((await s.thread(second.id)).status, 'working'); },
      waiting: () => {},
      reask: () => false,
      pause: lookAgainUpTo(100),
      stopGroup: pid => stopWorkerGroup(pid, { taskkill }),
      groupAlive,
      log: () => {},
    });
    assert.equal(installs, 1);
    await s.client.hold(false);
  } finally { await s.close(); }
});
