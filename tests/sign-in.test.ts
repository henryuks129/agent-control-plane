import test from 'node:test';
import assert from 'node:assert/strict';
import { signIns } from '../src/app/sign-in.js';
import type { CommandRunner } from '../src/providers/detect.js';
import type { ProgramExit, ProgramOpener } from '../src/providers/open.js';
import { agentById } from '../src/providers/registry.js';

const codex = agentById('codex')!;

function setup(options: { signedIn?: boolean; refuse?: boolean; limitMs?: number } = {}) {
  const opened: string[][] = [];
  let end: (exit: ProgramExit) => void = () => {};
  let stopped = 0;
  let changed = 0;
  const open: ProgramOpener = (binary, args) => {
    if (options.refuse) throw new Error('its path is unsafe');
    opened.push([binary, ...args]);
    const exited = new Promise<ProgramExit>(resolve => { end = resolve; });
    return { write: () => {}, closeInput: () => {}, stop: () => { stopped++; end({ code: null, missing: false }); }, exited };
  };
  const run: CommandRunner = async (_binary, args) => ({ code: 0, missing: false, stderr: '', stdout: args.includes('--version') ? '1.0.0' : options.signedIn ? 'Logged in using ChatGPT' : 'Not logged in' });
  const flow = signIns({ open, run, onChange: () => { changed++; }, limitMs: options.limitMs });
  return { flow, opened, end: (code: number | null) => end({ code, missing: false }), stopped: () => stopped, changed: () => changed };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('signing in opens the tool\'s own sign-in once, and is done when the tool says so', async () => {
  const s = setup({ signedIn: true });
  assert.equal(s.flow.start(codex).state, 'waiting');
  assert.equal(s.flow.start(codex).state, 'waiting');
  assert.deepEqual(s.opened, [['codex', 'login']]);
  s.end(0);
  await settle();
  assert.equal(s.flow.state('codex').state, 'signed-in');
  assert.equal(s.changed(), 1, 'the agents are checked again');
});

test('a sign-in that ends without one says so, and can be tried again', async () => {
  const s = setup();
  s.flow.start(codex);
  s.end(1);
  await settle();
  const after = s.flow.state('codex');
  assert.equal(after.state, 'failed');
  assert.match(after.message!, /did not finish/);
  assert.equal(s.flow.start(codex).state, 'waiting');
  assert.equal(s.opened.length, 2);
});

test('a tool still holding an old sign-in does not turn a failed one into success', async () => {
  const s = setup({ signedIn: true });
  s.flow.start(codex);
  s.end(1);
  await settle();
  assert.equal(s.flow.state('codex').state, 'failed');
});

test('a sign-in can be cancelled, and ends by itself when nobody finishes it', async () => {
  const s = setup();
  s.flow.start(codex);
  s.flow.cancel('codex');
  await settle();
  assert.deepEqual([s.flow.state('codex').state, s.stopped()], ['idle', 1]);
  const slow = setup({ limitMs: 5 });
  slow.flow.start(codex);
  await settle();
  assert.deepEqual([slow.flow.state('codex').state, slow.stopped()], ['failed', 1]);
});

test('a tool that cannot be started, or needs a terminal to sign in, is not opened', () => {
  assert.equal(setup({ refuse: true }).flow.start(codex).state, 'failed');
  const s = setup();
  assert.equal(s.flow.start(agentById('opencode')!).state, 'failed');
  assert.equal(s.opened.length, 0);
});
