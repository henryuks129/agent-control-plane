import test from 'node:test';
import assert from 'node:assert/strict';
import { signIns } from '../src/app/sign-in.js';
import type { CommandRunner } from '../src/providers/detect.js';
import type { ProgramExit, ProgramOpener } from '../src/providers/open.js';
import { agentById } from '../src/providers/registry.js';

const codex = agentById('codex')!;

function setup(options: { signedIn?: boolean; refuse?: boolean; limitMs?: number; ignoresStop?: boolean; ignoresForce?: boolean } = {}) {
  const opened: string[][] = [];
  let end: (exit: ProgramExit) => void = () => {};
  let stopped = 0;
  let changed = 0;
  const open: ProgramOpener = (binary, args) => {
    if (options.refuse) throw new Error('its path is unsafe');
    opened.push([binary, ...args]);
    const exited = new Promise<ProgramExit>(resolve => { end = resolve; });
    return { write: () => {}, closeInput: () => {}, stop: force => { stopped++; if (!options.ignoresForce && (force || !options.ignoresStop)) end({ code: null, missing: false }); }, exited };
  };
  const run: CommandRunner = async (_binary, args) => ({ code: 0, missing: false, stderr: '', stdout: args.includes('--version') ? '1.0.0' : options.signedIn ? 'Logged in using ChatGPT' : 'Not logged in' });
  const flow = signIns({ open, run, onChange: () => { changed++; }, limitMs: options.limitMs, graceMs: 30 });
  return { flow, opened, end: (code: number | null) => end({ code, missing: false }), stopped: () => stopped, changed: () => changed };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('signing in opens the tool\'s own sign-in once, and is done when the tool says so', async () => {
  const s = setup({ signedIn: true });
  assert.equal((await s.flow.start(codex)).state, 'waiting');
  assert.equal((await s.flow.start(codex)).state, 'waiting');
  assert.deepEqual(s.opened, [['codex', 'login']]);
  s.end(0);
  await settle();
  assert.equal(s.flow.state('codex').state, 'signed-in');
  assert.equal(s.changed(), 1, 'the agents are checked again');
});

test('a sign-in that ends without one says so, and can be tried again', async () => {
  const s = setup();
  await s.flow.start(codex);
  s.end(1);
  await settle();
  const after = s.flow.state('codex');
  assert.equal(after.state, 'failed');
  assert.match(after.message!, /did not finish/);
  assert.equal((await s.flow.start(codex)).state, 'waiting');
  assert.equal(s.opened.length, 2);
});

test('a tool still holding an old sign-in does not turn a failed one into success', async () => {
  const s = setup({ signedIn: true });
  await s.flow.start(codex);
  s.end(1);
  await settle();
  assert.equal(s.flow.state('codex').state, 'failed');
});

test('a sign-in can be cancelled, and ends by itself when nobody finishes it', async () => {
  const s = setup();
  await s.flow.start(codex);
  s.flow.cancel('codex');
  await settle();
  assert.deepEqual([s.flow.state('codex').state, s.stopped()], ['idle', 1]);
  const slow = setup({ limitMs: 5 });
  await slow.flow.start(codex);
  await settle();
  assert.deepEqual([slow.flow.state('codex').state, slow.stopped()], ['failed', 1]);
});

test('a tool that cannot be started, or needs a terminal to sign in, is not opened', async () => {
  assert.equal((await setup({ refuse: true }).flow.start(codex)).state, 'failed');
  const s = setup();
  assert.equal((await s.flow.start(agentById('opencode')!)).state, 'failed');
  assert.equal(s.opened.length, 0);
});

test('a sign-in that ignores being closed is forced, and another waits until it has gone', async () => {
  const s = setup({ ignoresStop: true });
  await s.flow.start(codex);
  s.flow.cancel('codex');
  const again = [s.flow.start(codex), s.flow.start(codex)];
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(s.opened.length, 1, 'the first is still there');
  assert.deepEqual((await Promise.all(again)).map(next => next.state), ['waiting', 'waiting']);
  assert.deepEqual([s.opened.length, s.stopped()], [2, 2]);
});

test('no second sign-in opens while one cannot be ended, however often it is tried', async () => {
  const s = setup({ ignoresForce: true });
  await s.flow.start(codex);
  s.flow.cancel('codex');
  for (const _ of [1, 2]) {
    const { state, message } = await s.flow.start(codex);
    assert.equal(state, 'failed');
    assert.match(message!, /still closing/);
  }
  assert.equal(s.opened.length, 1);
});
