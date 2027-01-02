// The message queue with an agent that speaks the protocol. Everything here
// is real but the agent: the background workers, their processes, and a
// stand-in `opencode` found on PATH.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readQueue, resumeQueue, sendOrQueue } from '../src/sessions/queue.js';
import { realSessionDeps } from '../src/sessions/process.js';
import { showSession, startSession, stopSession } from '../src/sessions/service.js';
import { readEvents } from '../src/sessions/worker.js';

const FAKE = fileURLToPath(new URL('./fixtures/protocol-agent.js', import.meta.url));
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-protocol-queue-')));
const running: Array<() => Promise<unknown>> = [];
test.after(async () => {
  // A test that failed half way can leave a worker and its agent waiting.
  for (const stop of running) await stop().catch(() => {});
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

// The workers inherit these. One data folder serves every project here, as on a real computer.
const bin = path.join(base, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'opencode'), `#!/bin/sh
case "$1" in
  --version) echo 1.19.6;;
  auth) echo '●  Test api';;
  acp) exec "${process.execPath}" "${FAKE}" by-request "$(git rev-parse --path-format=absolute --git-common-dir)/fake-agent.json";;
esac
`, { mode: 0o755 });
Object.assign(process.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, ACP_DATA_DIR: path.join(base, 'data'), ACP_WORKTREE_DIR: path.join(base, 'trees') });

let made = 0;
async function thread(first: string) {
  const root = path.join(base, `project-${++made}`);
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init');
  const where = { root, dataDir: path.join(base, 'data'), worktreeDir: path.join(base, 'trees') };
  const deps = realSessionDeps(where);
  const { id } = await startSession(where, { agent: 'opencode', request: first, mode: 'edit' }, deps);
  const stop = () => stopSession(where, id, deps);
  running.push(async () => { if ((await showSession(where, id, deps)).session.status === 'working') await stop(); });
  const stateFile = path.join(root, '.git', 'fake-agent.json');
  const log = (): Array<Record<string, any>> => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')).log; } catch { return []; } };
  const show = () => showSession(where, id, deps);
  const until = async (what: string, met: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 60_000; !(await met());) {
      if (Date.now() > end) throw new Error(`never happened: ${what}. ${JSON.stringify({ log: log().slice(-3), queue: readQueue(where, id) })}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  return {
    log, show, until,
    send: (text: string) => sendOrQueue(where, id, { text }, deps),
    queue: () => readQueue(where, id),
    stop,
    resume: () => resumeQueue(where, id, deps),
    go: () => fs.writeFileSync(`${stateFile}.go`, ''),
    prompts: () => log().filter(entry => entry.prompt).map(entry => entry.prompt as string),
    events: () => readEvents(where.dataDir, id, 0),
    // The session's own count, read together with its status. The list of turns is read just after,
    // so it can already hold a queued turn that this status is too old for.
    settled: (turns: number) => until(`${turns} turns over`, async () => { const { session } = await show(); return session.turns === turns && session.status !== 'working'; }),
  };
}

describe('the queue with a protocol agent', { concurrency: 3, skip: process.platform === 'win32' && 'the stand-in is a shell script' }, () => {
  test('messages run one at a time, in order, in the same conversation', async () => {
    const t = await thread('WAIT first');
    await t.until('the agent has the first message', () => t.prompts().length === 1);
    assert.equal((await t.send('Second')).queued, true);
    assert.equal((await t.send('Third')).queued, true);
    assert.equal(t.prompts().length, 1, 'nothing starts while the agent works');
    t.go();
    await t.settled(3);
    assert.equal((await t.show()).session.status, 'done');
    assert.match(t.prompts()[0], /WAIT first/);
    assert.deepEqual(t.prompts().slice(1), ['Second', 'Third']);
    assert.equal(t.log().filter(entry => entry.returned === 'session/resume').length, 2);
    assert.deepEqual(t.queue(), { ...t.queue(), messages: [], paused: null });
  });

  test('Stop ends the agent and holds the rest until Resume', async () => {
    const t = await thread('HANG');
    await t.until('the agent is working', () => t.events().some(event => event.text === 'thinking') || t.log().some(entry => entry.pid));
    await t.send('Second');
    await t.stop();
    const { pid } = t.log().find(entry => entry.pid)!;
    assert.throws(() => process.kill(pid, 0), 'the agent has gone');
    assert.equal((await t.show()).session.status, 'stopped');
    assert.equal(t.queue().paused?.why, 'stopped');
    assert.deepEqual(t.queue().messages.map(message => message.text), ['Second']);
    assert.equal(t.prompts().length, 1);
    await t.resume();
    await t.settled(2);
    assert.match(t.prompts()[1], /Second/);
  });

  test('a turn that ends on a refused command is not done, and holds the rest', async () => {
    const t = await thread('WAIT first');
    await t.until('the agent has the first message', () => t.prompts().length === 1);
    await t.send('Run the TESTS');
    await t.send('Now publish it');
    t.go();
    await t.settled(2);
    const { session } = await t.show();
    assert.equal(session.status, 'needs you');
    assert.match(session.reason!, /stopped when acp refused/);
    assert.equal(t.queue().paused?.why, 'failed');
    assert.deepEqual(t.queue().messages.map(message => message.text), ['Now publish it']);
    assert.ok(t.events().some(event => event.kind === 'error' && /^Refused: \$ npm …\. It was not run/.test(event.text)));
    await t.resume();
    await t.settled(3);
    assert.equal(t.prompts().at(-1), 'Now publish it');
  });
});
