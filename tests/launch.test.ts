import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchFor } from '../src/process/launch.js';
import { runCommand } from '../src/providers/detect.js';
import { openProgram } from '../src/providers/open.js';

// npm installs every command-line tool on Windows, npm itself included, as a
// `.cmd` file. These tests describe a Windows computer to `launchFor`, so they
// run on any operating system.
const WIN_ENV = { PATH: 'C:\\Users\\dev\\AppData\\Roaming\\npm;C:\\Program Files\\Git\\cmd', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
const onDisk = (...files: string[]) => (file: string) => files.includes(file);

// ---- Choosing how to start a program ----

test('a Windows .cmd tool is started through cmd.exe with every argument quoted', () => {
  const launch = launchFor('claude', ['-p', '--permission-mode', 'plan'], { platform: 'win32', env: WIN_ENV, exists: onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd') });
  assert.deepEqual(launch, {
    file: 'C:\\Windows\\system32\\cmd.exe',
    args: ['/d', '/s', '/c', '""C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd" "-p" "--permission-mode" "plan""'],
    windowsVerbatimArguments: true,
  });
});

test('a Windows path with spaces and brackets stays one argument', () => {
  const launch = launchFor('codex', ['-C', 'C:\\Users\\dev\\WEB DEV\\my app (copy)'], { platform: 'win32', env: WIN_ENV, exists: onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd') });
  assert.equal(launch.args[3], '""C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd" "-C" "C:\\Users\\dev\\WEB DEV\\my app (copy)""');
});

test('a trailing backslash cannot escape the closing quote', () => {
  const launch = launchFor('codex', ['-C', 'C:\\work\\'], { platform: 'win32', env: WIN_ENV, exists: onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd') });
  assert.match(launch.args[3], /"C:\\work\\\\""$/);
});

test('an argument cmd.exe would read as a command or variable is refused, not run', () => {
  const exists = onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd');
  for (const bad of ['a" & calc & "', '%PATH%', 'hi!', 'a^b', 'line\nbreak']) {
    assert.throws(() => launchFor('claude', ['--model', bad], { platform: 'win32', env: WIN_ENV, exists }), /cannot be passed safely/, bad);
  }
});

test('a Windows .exe tool is started directly, without cmd.exe', () => {
  const launch = launchFor('git', ['status'], { platform: 'win32', env: WIN_ENV, exists: onDisk('C:\\Program Files\\Git\\cmd\\git.exe') });
  assert.deepEqual(launch, { file: 'git', args: ['status'] });
});

test('the first folder on PATH wins, as in the Windows shell', () => {
  const launch = launchFor('tool', [], { platform: 'win32', env: WIN_ENV, exists: onDisk('C:\\Users\\dev\\AppData\\Roaming\\npm\\tool.cmd', 'C:\\Program Files\\Git\\cmd\\tool.exe') });
  assert.equal(launch.file, 'C:\\Windows\\system32\\cmd.exe');
});

test('a tool that is not installed is left for the program start to report as missing', () => {
  assert.deepEqual(launchFor('opencode', ['auth', 'list'], { platform: 'win32', env: WIN_ENV, exists: onDisk() }), { file: 'opencode', args: ['auth', 'list'] });
});

test('macOS and Linux start every tool directly, whatever its arguments', () => {
  assert.deepEqual(launchFor('claude', ['--model', 'a&b'], { platform: 'darwin', env: { PATH: '/usr/local/bin' }, exists: () => true }), { file: 'claude', args: ['--model', 'a&b'] });
});

// ---- Real programs on Windows ----

const windowsOnly = { skip: process.platform !== 'win32' && 'needs Windows' };

/** A folder holding `fake-agent.cmd`, written the way npm writes its shims. */
function fakeAgentOnPath(script: string): { dir: string; restore: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp launch '));
  fs.writeFileSync(path.join(dir, 'agent.js'), script);
  fs.writeFileSync(path.join(dir, 'fake-agent.cmd'), `@"${process.execPath}" "%~dp0agent.js" %*\r\n`);
  const before = process.env.PATH;
  process.env.PATH = `${dir};${before}`;
  return { dir, restore: () => { process.env.PATH = before; fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('a .cmd agent receives its arguments unchanged and its request on standard input', windowsOnly, async () => {
  const agent = fakeAgentOnPath("let input='';process.stdin.on('data',d=>input+=d).on('end',()=>console.log(JSON.stringify({args:process.argv.slice(2),input})));");
  try {
    const result = await runCommand('fake-agent', ['-C', 'C:\\a b\\c (d)', 'plan'], { input: 'fix it; rm -rf ~' });
    assert.equal(result.missing, false);
    assert.deepEqual(JSON.parse(result.stdout), { args: ['-C', 'C:\\a b\\c (d)', 'plan'], input: 'fix it; rm -rf ~' });
  } finally { agent.restore(); }
});

test('stopping a .cmd agent that ran too long also stops the program it started', windowsOnly, async () => {
  const agent = fakeAgentOnPath("require('fs').writeFileSync(require('path').join(__dirname,'pid'),String(process.pid));setTimeout(()=>{},60000);");
  try {
    const result = await runCommand('fake-agent', [], { timeoutMs: 1500 });
    assert.equal(result.timedOut, true);
    const pid = Number(fs.readFileSync(path.join(agent.dir, 'pid'), 'utf8'));
    // taskkill returns before Windows has finished removing the process.
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      try { process.kill(pid, 0); await new Promise(resolve => setTimeout(resolve, 100)); } catch { alive = false; }
    }
    assert.equal(alive, false, 'the agent process is still running');
  } finally { agent.restore(); }
});


// ---- A start cmd.exe cannot carry is a failed start, not a crash ----

import { commandRunner, interactiveRunner, listAgents } from '../src/providers/detect.js';

test('a Windows user folder holding ! makes the program path unsafe, and the message says it is the path', () => {
  const env = { PATH: 'C:\\Users\\Anna!\\AppData\\Roaming\\npm', PATHEXT: '.EXE;.CMD' };
  const found = (file: string) => file === 'C:\\Users\\Anna!\\AppData\\Roaming\\npm\\claude.cmd';
  assert.throws(() => launchFor('claude', ['--version'], { platform: 'win32', env, exists: found }), /The program path .*Anna!.* cannot be started safely through cmd\.exe/);
});

test('when the start cannot be planned, the runner reports a failed start instead of rejecting', async () => {
  const refuse = () => { throw new Error('The program path "C:\\\\Users\\\\Anna!\\\\claude.cmd" cannot be started safely through cmd.exe.'); };
  const result = await commandRunner(refuse)('claude', ['--version']);
  assert.deepEqual({ code: result.code, missing: result.missing, timedOut: result.timedOut }, { code: null, missing: false, timedOut: false });
  assert.match(result.stderr, /cannot be started safely/);
  assert.match(result.refused ?? '', /cannot be started safely/);
  const opened = await interactiveRunner(refuse)('claude', ['auth', 'login']);
  assert.deepEqual({ code: opened.code, missing: opened.missing }, { code: null, missing: false });
  assert.match(opened.refused ?? '', /cannot be started safely/);
});

test('one agent that cannot be started does not stop the others from being listed', async () => {
  const refuse = () => { throw new Error('unsafe'); };
  const agents = await listAgents(commandRunner(refuse));
  assert.ok(agents.length > 1);
  assert.ok(agents.every(agent => agent.installed), 'a refused start is not "not installed"');
  assert.ok(agents.every(agent => !agent.ready && agent.cannotStart === 'unsafe'), 'a refused start is never ready');
});

// ---- A refused start is never reported as ready ----

import { execFileSync } from 'node:child_process';
import { agentById } from '../src/providers/registry.js';
import { agentStatus, type CommandRunner } from '../src/providers/detect.js';
import { runAgent } from '../src/providers/run.js';
import { runAgentsCommand } from '../src/providers/cli.js';

const UNSAFE_PATH = 'The program path "C:\\Users\\Anna!\\gemini.cmd" cannot be started safely through cmd.exe.';
const refusePath = () => { throw new Error(UNSAFE_PATH); };

test('an agent with no sign-in check whose start is refused is not ready, and the status gives the reason', async () => {
  const status = await agentStatus(agentById('gemini')!, commandRunner(refusePath));
  assert.equal(status.ready, false);
  assert.equal(status.cannotStart, UNSAFE_PATH);
  assert.match(status.detail, /cannot be started safely/);
});

test('a run whose agent cannot be started is refused before any worktree is made', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-refused-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktreeDir = path.join(root, 'w');
  await assert.rejects(
    runAgent({ root, worktreeDir, dataDir: root, agentId: 'gemini', request: 'x', mode: 'ask', files: [], runId: 'r1' }, { run: commandRunner(refusePath) }),
    /Gemini CLI cannot be started: The program path/,
  );
  assert.equal(fs.existsSync(worktreeDir), false);
});

test('acp connect fails when ACP refuses to open the sign-in', async () => {
  const where = { root: process.cwd(), worktreeDir: process.cwd(), dataDir: process.cwd() };
  // The program path itself is refused: connect stops before opening anything.
  const refused = await runAgentsCommand('agents:connect', ['gemini'], where, { run: commandRunner(refusePath), interactive: interactiveRunner(refusePath) });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.output, /cannot be started safely/);
  // Only the sign-in start is refused: the exit code still says it never opened.
  const version: CommandRunner = async () => ({ code: 0, stdout: '0.1.0\n', stderr: '', missing: false });
  const signIn = await runAgentsCommand('agents:connect', ['gemini'], where, { run: version, interactive: interactiveRunner(refusePath) });
  assert.equal(signIn.exitCode, 1);
  assert.match(signIn.output, /cannot be started safely/);
});

test('a run whose own start is refused says why, not that the agent finished', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-refused-run-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init');
  // The probes pass; only the run's own arguments (its worktree path) are refused.
  const run: CommandRunner = async (_binary, args) => args[0] === '--version'
    ? { code: 0, stdout: '0.1.0\n', stderr: '', missing: false }
    : { code: null, stdout: '', stderr: 'unsafe worktree path', missing: false, refused: 'unsafe worktree path' };
  const where = { root, worktreeDir: path.join(root, 'w'), dataDir: root };
  const result = await runAgent({ ...where, agentId: 'gemini', request: 'x', mode: 'ask', files: [], runId: 'r1' }, { run });
  assert.equal(result.refused, 'unsafe worktree path');
  const shown = await runAgentsCommand('agents:run', ['gemini', 'x'], where, { run });
  assert.equal(shown.exitCode, 1);
  assert.match(shown.output, /Gemini CLI was not started: unsafe worktree path/);
  assert.doesNotMatch(shown.output, /finished|--model/);
});

test('acp connect fails when the tool becomes refused after its sign-in opened', async () => {
  const where = { root: process.cwd(), worktreeDir: process.cwd(), dataDir: process.cwd() };
  let opened = false;
  const run: CommandRunner = async () => opened
    ? { code: null, stdout: '', stderr: 'unsafe', missing: false, refused: 'unsafe' }
    : { code: 0, stdout: '0.1.0\n', stderr: '', missing: false };
  const interactive = async () => { opened = true; return { code: 0, missing: false }; };
  const result = await runAgentsCommand('agents:connect', ['gemini'], where, { run, interactive });
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /cannot be started: unsafe/);
});

test('a program is told the folder it is started in, not the one ACP was started from', async () => {
  // OpenCode works in the folder PWD names: with ACP's own, it edited the project instead of the worktree.
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pwd-')));
  const before = process.env.PWD;
  process.env.PWD = os.homedir();
  try {
    const print = ['-e', 'console.log(process.env.PWD)'];
    assert.equal((await runCommand(process.execPath, print, { cwd: folder })).stdout.trim(), folder);
    assert.equal((await runCommand(process.execPath, print)).stdout.trim(), os.homedir(), 'without a folder of its own nothing changes');
    let said = '';
    await openProgram(process.execPath, print, { cwd: folder, onStdout: chunk => { said += chunk; } }).exited;
    assert.equal(said.trim(), folder, 'nor one that stays open for a conversation');
  } finally {
    if (before === undefined) delete process.env.PWD; else process.env.PWD = before;
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
