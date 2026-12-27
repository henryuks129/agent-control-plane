// What a person sees the first time acp starts on a machine or a folder
// that is not ready yet: each problem named for what it is, with the step
// that fixes it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectOf } from '../src/sessions/service.js';
import { noProjectPage } from '../web/src/no-project.js';
import { onActivate } from '../desktop/src/core/activate.js';

/** Runs `work` with PATH set to `dirs` only, and puts PATH back. */
async function withPath<T>(dirs: string[], work: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = dirs.join(path.delimiter);
  try { return await work(); } finally { process.env.PATH = saved; }
}

function repository(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-first-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

test('with no Git installed, a real repository is reported as Git missing, with how to install it', async () => {
  const root = repository();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-nogit-'));
  const error = await withPath([empty], () => projectOf(root).then(() => null, (failure: Error) => failure));
  assert.ok(error, 'it fails');
  assert.doesNotMatch(error.message, /not a Git repository/);
  assert.match(error.message, /Git is not installed/);
  assert.match(error.message, process.platform === 'darwin' ? /xcode-select --install/ : process.platform === 'win32' ? /git-scm\.com/ : /package manager/);
});

test('a Git that cannot run (a Mac without its command line tools) is reported as Git missing too', { skip: process.platform === 'win32' }, async () => {
  const root = repository();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-brokengit-'));
  // What /usr/bin/git does on a Mac without the command line tools.
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho "xcode-select: note: No developer tools were found, requesting install." >&2\nexit 1\n', { mode: 0o755 });
  const error = await withPath([bin, '/bin'], () => projectOf(root).then(() => null, (failure: Error) => failure));
  assert.ok(error);
  assert.match(error.message, /Git is not installed/);
});

test('a folder that is not a repository is still reported as one, when Git works', async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-plain-'));
  await assert.rejects(projectOf(plain), /not a Git repository/);
});

test('the page for a missing project shows the actual problem, with the desktop app\'s way out', () => {
  const missing = 'Git is not installed. Install it, then open the project again.';
  const page = noProjectPage(missing, false);
  assert.match(page.text, /Git is not installed/);
  assert.equal(page.command, undefined, 'git init cannot help without Git');
  const desktop = noProjectPage('This folder is not a Git repository, so sessions cannot have their own worktrees.', true);
  assert.match(desktop.text, /File › Open Project/);
  assert.doesNotMatch(desktop.text, /acp ui/);
  assert.equal(desktop.command, undefined, 'the desktop app asks for no terminal work');
  assert.equal(desktop.action, 'git-init');
  assert.equal(noProjectPage(missing, true, 'darwin').action, 'install-git');
  assert.equal(noProjectPage(missing, true, 'linux').action, undefined, 'there is no installer acp can start on Linux');
  assert.doesNotMatch(noProjectPage(missing, true, 'linux').text, /apt|sudo|xcode-select/);
  const terminal = noProjectPage(undefined, false);
  assert.match(terminal.text, /acp ui/);
  assert.equal(terminal.command, 'git init');
});

test('a repository with no commits yet asks for a first commit before a thread can start', async () => {
  const { checkHasCommit } = await import('../src/sessions/service.js');
  const root = repository();
  await assert.rejects(checkHasCommit(root), (error: Error) => /first commit/.test(error.message) && !/ambiguous argument/.test(error.message));
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first'], { cwd: root });
  assert.match(await checkHasCommit(root), /^[0-9a-f]{40}$/);
});

test('clicking the Dock icon with no window asks for a project when none is open', () => {
  assert.equal(onActivate({ hasWindow: false, hasServer: false }), 'choose-project');
  assert.equal(onActivate({ hasWindow: false, hasServer: true }), 'open-window');
  assert.equal(onActivate({ hasWindow: true, hasServer: true }), 'nothing');
  assert.equal(onActivate({ hasWindow: true, hasServer: false }), 'nothing');
});

test('a server start given up on while its port or PATH is still being found starts no server', async () => {
  const { beforeFork } = await import('../desktop/src/core/server.js');
  let wanted = true;
  const steps = {
    clearCache: async () => {},
    port: async () => 5001,
    // The person's login shell can take seconds; the start runs out of time meanwhile.
    shellPath: async () => { wanted = false; return '/usr/bin'; },
  };
  await assert.rejects(beforeFork(() => wanted, steps), /given up on/);
  wanted = true;
  assert.deepEqual(await beforeFork(() => wanted, { ...steps, shellPath: async () => '/usr/bin' }), { port: 5001, shellPath: '/usr/bin' });
});
