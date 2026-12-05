import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchFor } from '../src/core/launch.js';
import { runCommand } from '../src/providers/detect.js';
import { runCommand as runEvidence } from '../src/reviews/evidence.js';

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

test('review evidence runs npm on Windows, and a quoted path with spaces stays one program', windowsOnly, async () => {
  const npm = await runEvidence('npm --version', process.cwd());
  assert.equal(npm.ok, true, npm.stderr);
  const node = await runEvidence(`"${process.execPath}" -e "process.exit(0)"`, process.cwd());
  assert.equal(node.ok, true, node.stderr);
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
  assert.deepEqual(await interactiveRunner(refuse)('claude', ['auth', 'login']), { code: null, missing: false });
});

test('one agent that cannot be started does not stop the others from being listed', async () => {
  const refuse = () => { throw new Error('unsafe'); };
  const agents = await listAgents(commandRunner(refuse));
  assert.ok(agents.length > 1);
  assert.ok(agents.every(agent => agent.installed), 'a refused start is not "not installed"');
});
