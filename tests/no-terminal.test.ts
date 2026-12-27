// The desktop app never asks a person for terminal work (the owner's rule):
// no command in any screen, dialog, error or help text it shows. A browser
// opened from a terminal may keep them.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hints } from '../web/src/hints.js';
import { noProjectPage } from '../web/src/no-project.js';
import { createAppApi } from '../src/app/api.js';
import { appError, forApp } from '../src/sessions/app-text.js';
import { checkHasCommit, projectOf } from '../src/sessions/service.js';
import { gitInstall, terminalLaunches, type SystemDeps } from '../src/app/terminal.js';

/** Every scratch folder these tests make, removed at the end. */
const made: string[] = [];
const scratch = (name: string) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), name)); made.push(dir); return dir; };
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

const COMMAND = /\bacp (ui|init|accept|follow|import|run|connect|stop|usage)\b|\bnpm (install|link)\b|\bnode \/|\bgit (init|add|commit)\b|xcode-select|\bsudo\b|\bapt\b|run this command|in your terminal|from your terminal/i;

const every = (desktop: boolean) => [
  hints.offline(desktop), hints.memoryEmpty(desktop), hints.acceptProposal(desktop, 'a-rule'), hints.oldOutput(desktop, 'swift-otter'),
  hints.noMcp(desktop), hints.singleRuns(desktop, 'gemini'), hints.install(desktop, 'npm install -g @openai/codex'),
  hints.signIn(desktop, 'Codex', 'acp connect codex'), hints.usageNote(desktop),
  noProjectPage(undefined, desktop, 'darwin'), noProjectPage('Git is not installed.', desktop, 'darwin'), noProjectPage('Git is not installed.', desktop, 'linux'),
];

test('no hint in the desktop app holds a command, and every one that needs a step has a button for it', () => {
  for (const hint of every(true)) {
    assert.equal(hint.command, undefined, `${hint.text} shows a command`);
    assert.doesNotMatch(hint.text, COMMAND, hint.text);
  }
  assert.equal(hints.memoryEmpty(true).action, 'init-memory');
  assert.equal(hints.acceptProposal(true, 'x').action, 'accept');
  assert.equal(hints.oldOutput(true, 'x').action, 'show-output');
  assert.equal(hints.install(true, 'npm install -g x').action, 'install-agent');
  assert.equal(hints.signIn(true, 'Codex', 'acp connect codex').action, 'sign-in');
});

test('a browser keeps the commands', () => {
  assert.equal(hints.offline(false).command, 'acp ui');
  assert.equal(hints.memoryEmpty(false).command, 'acp init');
  assert.equal(hints.acceptProposal(false, 'a-rule').command, 'acp accept a-rule');
  assert.equal(hints.oldOutput(false, 'swift-otter').command, 'acp follow swift-otter');
  assert.equal(noProjectPage(undefined, false).command, 'git init');
});

test('the pages hold no command of their own: every one comes from web/src/hints.ts', () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else if (/\.tsx$/.test(entry.name)) files.push(full); } };
  walk(path.join(process.cwd(), 'web', 'src'));
  assert.ok(files.length > 5);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(text, COMMAND, path.relative(process.cwd(), file));
  }
});

test('a refusal that names a command for a terminal user carries app words and a code for the app', async () => {
  const error = forApp(new Error('Run acp stop x again.'), 'still-starting', 'Stop it again in a moment.');
  assert.deepEqual(appError(error), { error: 'Stop it again in a moment.', code: 'still-starting' });
  assert.deepEqual(appError(new Error('plain')), { error: 'plain' });
  const root = scratch('acp-noterm-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const refused = await checkHasCommit(root).catch(caught => caught as Error);
  assert.match((refused as Error).message, /git commit/, 'the terminal keeps its command');
  assert.equal(appError(refused).code, 'no-commits');
  assert.doesNotMatch(appError(refused).error, COMMAND);
  const plain = scratch('acp-noterm-plain-');
  const notGit = await projectOf(plain).catch(caught => caught as Error);
  assert.equal(appError(notGit).code, 'not-git');
  assert.doesNotMatch(appError(notGit).error, COMMAND);
});

test('each system opens a terminal window that runs the one command, and starts its own Git installer', () => {
  const mac = terminalLaunches('codex login', 'darwin');
  assert.equal(mac[0].file, 'osascript');
  assert.match(mac[0].args.join(' '), /do script "codex login"/);
  assert.match(terminalLaunches('say "hi" \\ there', 'darwin')[0].args[1], /do script "say \\"hi\\" \\\\ there"/, 'quotes cannot end the script early');
  assert.deepEqual(terminalLaunches('codex login', 'win32')[0].args.slice(-2), ['/k', 'codex login']);
  assert.ok(terminalLaunches('codex login', 'linux').length > 1, 'Linux tries several terminals');
  assert.deepEqual(gitInstall('darwin'), { file: 'xcode-select', args: ['--install'] });
  assert.equal(gitInstall('linux'), null);
});

/** The app API with a fake terminal, served on a real port. */
async function withApi(root: string, system: SystemDeps, work: (call: (method: string, route: string, body?: unknown, origin?: string) => Promise<{ status: number; body: Record<string, unknown> }>) => Promise<void>) {
  const http = await import('node:http');
  const dataDir = scratch('acp-noterm-data-');
  const api = createAppApi({ root, dataDir, worktreeDir: path.join(dataDir, 'worktrees'), version: '0.0.0' }, { run: async () => ({ code: 1, stdout: '', stderr: '', missing: true }), startWorker: () => 1, stopProcess: () => {}, isAlive: () => false } as never, new Set(), undefined, system);
  const server = http.createServer((request, response) => { void api(request, response, new URL(request.url ?? '/', 'http://localhost')).then(handled => { if (!handled) { response.statusCode = 404; response.end('{}'); } }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await work(async (method, route, body, origin) => {
      const reply = await fetch(`http://127.0.0.1:${port}/api/app${route}`, { method, headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: reply.status, body: await reply.json() as Record<string, unknown> };
    });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test('the buttons: make a repository, a first commit, set up memory, and open an agent\'s own installer or sign-in', async () => {
  const opened: string[] = [];
  const system: SystemDeps = { openTerminal: async command => { opened.push(command); return true; }, installGit: async () => true };
  const root = fs.realpathSync(scratch('acp-noterm-project-'));
  fs.writeFileSync(path.join(root, 'secret.txt'), 'not for history\n');
  await withApi(root, system, async call => {
    assert.equal((await call('POST', '/projects/git-init', {}, 'http://evil.example')).status, 403, 'a page elsewhere cannot use it');
    assert.equal((await call('POST', '/projects/git-init', {})).status, 200);
    assert.ok(fs.existsSync(path.join(root, '.git')));
    assert.equal((await call('POST', '/projects/git-init', {})).status, 409, 'never a repository inside another');
    assert.equal((await call('POST', '/projects/first-commit', {})).status, 200);
    assert.match(await checkHasCommit(root), /^[0-9a-f]{40}$/);
    assert.equal(execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' }), '', 'the first commit takes no file the person did not choose');
    assert.equal((await call('POST', '/projects/first-commit', {})).status, 409);

    const memory = await call('POST', '/memory/init', {});
    assert.equal(memory.status, 200);
    assert.ok(fs.existsSync(path.join(root, '.acp', 'knowledge.md')));

    const signIn = await call('POST', '/agents/codex/connect', { open: true });
    assert.equal(signIn.body.opened, true);
    const install = await call('POST', '/agents/codex/install', { open: true });
    assert.equal(install.body.opened, true);
    assert.deepEqual(opened, ['codex login', 'npm install -g @openai/codex'], 'only the agent\'s own commands, from acp\'s table');
    assert.equal((await call('POST', '/agents/codex/connect', {})).body.opened, false, 'nothing opens unless asked');
    assert.equal((await call('POST', '/agents/nobody/install', { open: true })).status, 404);
    assert.equal((await call('POST', '/memory/accept', { name: 'missing' })).status, 404);
    assert.equal((await call('POST', '/git/install', {})).body.started, true);
  });
});
