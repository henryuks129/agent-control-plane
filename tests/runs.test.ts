import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { GitManager } from '../src/git/worktrees.js';
import { RUN_MARK, cleanRuns, listRuns, markRunLive, processStarted } from '../src/providers/runs.js';
import { runAgent } from '../src/providers/run.js';
import type { CommandResult, CommandRunner } from '../src/providers/detect.js';
import { OPENCODE_MODELS_NO_KEY } from './fixtures/agent-output.js';
import { runRunsCommand } from '../src/providers/runs-cli.js';

function tempRepo(): { root: string; worktreeDir: string; git: (...args: string[]) => string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-runs-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, worktreeDir: path.join(root, 'worktrees'), git };
}

/** Leaves the mark a run that acp ran to its end leaves. */
async function finished(worktree: string): Promise<string> {
  await (await markRunLive(worktree)).end();
  return worktree;
}

/** Three runs: one that changed nothing, one with an unsaved file, one with a commit. */
async function threeRuns() {
  const repo = tempRepo();
  const manager = new GitManager(repo.root, repo.worktreeDir);
  await finished(await manager.ensureWorktree('run-empty'));
  const edited = await finished(await manager.ensureWorktree('run-edited'));
  fs.writeFileSync(path.join(edited, 'notes.txt'), 'work\n');
  const committed = await finished(await manager.ensureWorktree('run-committed'));
  fs.writeFileSync(path.join(committed, 'done.txt'), 'work\n');
  execFileSync('git', ['add', '-A'], { cwd: committed });
  execFileSync('git', ['commit', '-q', '-m', 'work'], { cwd: committed });
  return repo;
}

test('runs are listed with what each one holds', async () => {
  const repo = await threeRuns();
  const runs = await listRuns(repo.root);
  assert.deepEqual(runs.map(run => [run.id, run.uncommitted, run.commits, Boolean(run.worktree)]), [
    ['run-committed', 0, 1, true],
    ['run-edited', 1, 0, true],
    ['run-empty', 0, 0, true],
  ]);
});

test('worktrees ACP did not make for a run are never listed', async () => {
  const repo = await threeRuns();
  await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('TASK-0001');
  repo.git('branch', 'feature/mine');
  assert.equal((await listRuns(repo.root)).some(run => !run.id.startsWith('run-')), false);
});

test('clean removes only runs with nothing in them: worktree and branch both', async () => {
  const repo = await threeRuns();
  const report = await cleanRuns(repo.root);
  assert.deepEqual(report.removed, ['run-empty']);
  assert.deepEqual(report.kept.map(run => run.id), ['run-committed', 'run-edited']);
  assert.equal(fs.existsSync(path.join(repo.worktreeDir, 'run-empty')), false);
  assert.doesNotMatch(repo.git('branch', '--list'), /run-empty/);
  assert.ok(fs.existsSync(path.join(repo.worktreeDir, 'run-edited/notes.txt')), 'unsaved work is kept');
  assert.match(repo.git('branch', '--list'), /acp\/run-committed/);
});

test('a run whose folder was already deleted by hand is still cleaned up', async () => {
  const repo = await threeRuns();
  fs.rmSync(path.join(repo.worktreeDir, 'run-empty'), { recursive: true });
  const report = await cleanRuns(repo.root);
  assert.deepEqual(report.removed, ['run-empty']);
  assert.doesNotMatch(repo.git('branch', '--list'), /run-empty/);
});

test('runs:list shows each run and what to do with it', async () => {
  const repo = await threeRuns();
  const result = await runRunsCommand('runs:list', [], repo);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /run-committed\s+1 commit\s+to review/);
  assert.match(result.output, /run-edited\s+1 changed file, not committed\s+to review/);
  assert.match(result.output, /run-empty\s+no changes\s+safe to remove/);
});

test('runs:list on a project with no runs says so', async () => {
  const result = await runRunsCommand('runs:list', [], tempRepo());
  assert.equal(result.output, 'No runs.');
});

test('runs:clean reports what it removed and what it left for review', async () => {
  const repo = await threeRuns();
  const result = await runRunsCommand('runs:clean', [], repo);
  assert.match(result.output, /Removed 1 run with no changes: run-empty/);
  assert.match(result.output, /Kept 2 runs that hold work: run-committed, run-edited/);
});

test('runs:remove refuses to delete work unless told to', async () => {
  const repo = await threeRuns();
  const refused = await runRunsCommand('runs:remove', ['run-edited'], repo);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.output, /run-edited holds work \(1 changed file, not committed\)\. Add --force to delete it\./);
  assert.ok(fs.existsSync(path.join(repo.worktreeDir, 'run-edited')));

  const forced = await runRunsCommand('runs:remove', ['run-edited', '--force'], repo);
  assert.equal(forced.exitCode, 0);
  assert.equal(fs.existsSync(path.join(repo.worktreeDir, 'run-edited')), false);
});

test('runs:remove of an unknown run names the runs that exist', async () => {
  const repo = await threeRuns();
  const result = await runRunsCommand('runs:remove', ['run-nope'], repo);
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /No run called "run-nope"\. Runs: run-committed, run-edited, run-empty/);
});

// A run that is still working, or whose end ACP cannot vouch for, must never
// be cleaned away. These use real processes: the mark records a process by
// its number and its start time.

const gitDirOf = (worktree: string) => execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: worktree, encoding: 'utf8' }).trim();
const writeMark = (worktree: string, pid: number, started: string) => fs.writeFileSync(path.join(gitDirOf(worktree), RUN_MARK), JSON.stringify({ pid, started }));
const stateOf = async (root: string, id: string) => (await listRuns(root)).find(run => run.id === id)?.state;

/** A process that lives until it is killed. */
async function sleeper(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  return child;
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '', missing: false });
const missing: CommandResult = { code: null, stdout: '', stderr: '', missing: true };

test('clean keeps a run while acp is running it, and removes it once it has finished', async () => {
  const repo = tempRepo();
  let during: Awaited<ReturnType<typeof cleanRuns>> | undefined;
  const tools: CommandRunner = async (binary, args) => {
    if (binary !== 'opencode') return missing;
    if (args[0] === '--version') return ok('1.19.6\n');
    if (args[0] === 'auth') return ok('└  0 credentials\n');
    if (args[0] === 'models') return ok(OPENCODE_MODELS_NO_KEY);
    // The agent is at work: the user cleans up in another terminal.
    during = await cleanRuns(repo.root);
    return ok('hi\n');
  };
  await runAgent({ root: repo.root, worktreeDir: repo.worktreeDir, dataDir: repo.root, agentId: 'opencode', request: 'Say hi', mode: 'ask', files: [], runId: 'run-live', model: 'opencode/big-pickle' }, { run: tools });
  assert.deepEqual(during?.removed, [], 'a working run was removed');
  assert.deepEqual(during?.kept.map(run => [run.id, run.state]), [['run-live', 'working']]);
  assert.deepEqual((await cleanRuns(repo.root)).removed, ['run-live']);
});

test('a run marked by another acp process is recognised as working, and not once that process is gone', async () => {
  // A second process stands in for the acp that started the run: the one
  // that cleans is a different one, as after a restart of the app.
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-other');
  const runs = new URL('../src/providers/runs.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { markRunLive } = await import(${JSON.stringify(runs)}); await markRunLive(${JSON.stringify(worktree)}); console.log('marked'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await once(child.stdout!, 'data');
    assert.equal(await stateOf(repo.root, 'run-other'), 'working');
    assert.deepEqual((await cleanRuns(repo.root)).removed, []);
  } finally {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
  // Killed before it could clear its mark: the agent it started may still be
  // at work, so ACP cannot say the run finished. It is kept, with the reason.
  const [run] = await listRuns(repo.root);
  assert.equal(run.state, 'unknown');
  assert.match(run.why ?? '', /stopped before the run finished/);
  assert.deepEqual((await cleanRuns(repo.root)).removed, []);
  assert.ok(fs.existsSync(worktree));
});

test('a reused process number counts neither as working nor as finished', async () => {
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-reused');
  const other = await sleeper();
  try {
    // The number now belongs to a process that started at another time.
    writeMark(worktree, other.pid!, 'Thu Jan  1 00:00:00 1970');
    assert.notEqual(processStarted(other.pid!), 'Thu Jan  1 00:00:00 1970');
    assert.equal(await stateOf(repo.root, 'run-reused'), 'unknown');
    assert.deepEqual((await cleanRuns(repo.root)).removed, []);
    // The same process with its real start time does count as the run.
    writeMark(worktree, other.pid!, processStarted(other.pid!)!);
    assert.equal(await stateOf(repo.root, 'run-reused'), 'working');
  } finally {
    other.kill('SIGKILL');
  }
});

test('clean keeps a finished run whose only output is in ignored files', async () => {
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo.root, '.gitignore'), 'node_modules/\n*.log\n.DS_Store\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'ignore');
  const manager = new GitManager(repo.root, repo.worktreeDir);
  const output = await finished(await manager.ensureWorktree('run-output'));
  fs.writeFileSync(path.join(output, 'report.log'), 'the only result\n');
  const deps = await finished(await manager.ensureWorktree('run-deps'));
  // Folders a package manager rebuilds, ACP's own skill copy and system
  // clutter are not work.
  fs.mkdirSync(path.join(deps, 'node_modules', 'left-pad'), { recursive: true });
  fs.writeFileSync(path.join(deps, 'node_modules', 'left-pad', 'index.js'), '\n');
  fs.mkdirSync(path.join(deps, '.claude', 'skills', 'polish'), { recursive: true });
  for (const [file, text] of [['.gitignore', '*\n'], ['.acp-attached', '{}\n'], ['SKILL.md', '# polish\n']]) fs.writeFileSync(path.join(deps, '.claude', 'skills', 'polish', file), text);
  fs.writeFileSync(path.join(deps, '.DS_Store'), '');

  const runs = await listRuns(repo.root);
  assert.deepEqual(runs.map(run => [run.id, run.ignored]), [['run-deps', 0], ['run-output', 1]]);
  const report = await cleanRuns(repo.root);
  assert.deepEqual(report.removed, ['run-deps']);
  assert.ok(fs.existsSync(path.join(output, 'report.log')), 'the ignored output was deleted');
  assert.match((await runRunsCommand('runs:list', [], repo)).output, /run-output\s+1 ignored file\s+to review/);
});

test('runs:remove refuses a working run even with --force, and warns before removing an unknown one', async () => {
  const repo = tempRepo();
  const manager = new GitManager(repo.root, repo.worktreeDir);
  const working = await manager.ensureWorktree('run-working');
  const live = await markRunLive(working);
  try {
    const forced = await runRunsCommand('runs:remove', ['run-working', '--force'], repo);
    assert.equal(forced.exitCode, 1);
    assert.match(forced.output, /run-working is still working/);
    assert.ok(fs.existsSync(working));
  } finally {
    await live.end();
  }

  const unknown = await manager.ensureWorktree('run-unknown');
  const gone = await sleeper();
  const started = processStarted(gone.pid!)!;
  gone.kill('SIGKILL');
  await once(gone, 'exit');
  writeMark(unknown, gone.pid!, started);
  const refused = await runRunsCommand('runs:remove', ['run-unknown'], repo);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.output, /may still be working.*Add --force/s);
  const removed = await runRunsCommand('runs:remove', ['run-unknown', '--force'], repo);
  assert.equal(removed.exitCode, 0);
  assert.match(removed.output, /may still be working/);
  assert.equal(fs.existsSync(unknown), false);
});

test('a run with no mark is kept while it is new: it may have been created a moment ago, or by an older acp that is still running it', async () => {
  const repo = tempRepo();
  await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-new');
  const [run] = await listRuns(repo.root);
  assert.equal(run.state, 'unknown');
  assert.match(run.why ?? '', /no running mark/);
  assert.deepEqual((await cleanRuns(repo.root)).removed, []);
});

test('a run with no mark that has been idle for more than a day and holds nothing is removed', async () => {
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-old');
  const days = new Date(Date.now() - 2 * 86_400_000);
  const gitDir = gitDirOf(worktree);
  for (const file of [...fs.readdirSync(gitDir), path.join('logs', 'HEAD')]) if (fs.existsSync(path.join(gitDir, file))) fs.utimesSync(path.join(gitDir, file), days, days);
  assert.equal(await stateOf(repo.root, 'run-old'), 'finished');
  assert.deepEqual((await cleanRuns(repo.root)).removed, ['run-old']);
});

test('runs:clean says why it kept a run that may still be working', async () => {
  const repo = tempRepo();
  await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-fresh');
  assert.match((await runRunsCommand('runs:clean', [], repo)).output, /Kept run-fresh: may still be working \(it has no running mark/);
});

test('a mark that is valid JSON but not an object leaves the run unknown, and the list still works', async () => {
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-null');
  fs.writeFileSync(path.join(gitDirOf(worktree), RUN_MARK), 'null');
  const [run] = await listRuns(repo.root);
  assert.equal(run.state, 'unknown');
  assert.deepEqual((await cleanRuns(repo.root)).removed, []);
});

test('a working run is still working when it is listed under another time zone', { skip: process.platform === 'win32' && 'ps time zones are a Unix matter' }, async () => {
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-zone');
  const runs = new URL('../src/providers/runs.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { markRunLive } = await import(${JSON.stringify(runs)}); await markRunLive(${JSON.stringify(worktree)}); console.log('marked'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, TZ: 'EST5' } });
  const saved = process.env.TZ;
  try {
    await once(child.stdout!, 'data');
    process.env.TZ = 'UTC0';
    assert.equal(await stateOf(repo.root, 'run-zone'), 'working');
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
});

test('a second acp cannot take over a worktree another acp has marked', async () => {
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-shared');
  const first = await markRunLive(worktree);
  try {
    await assert.rejects(markRunLive(worktree), /already/);
    assert.equal(await stateOf(repo.root, 'run-shared'), 'working');
  } finally {
    await first.end();
  }
});

test('a run stopped for taking too long is not marked finished: its agent may not have exited', async () => {
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-timeout');
  await (await markRunLive(worktree)).end({ stopped: true });
  const [run] = await listRuns(repo.root);
  assert.equal(run.state, 'unknown');
  assert.match(run.why ?? '', /stopped/);
  assert.deepEqual((await cleanRuns(repo.root)).removed, []);
});

test('acp exiting before the run ends leaves the run unknown, not finished', async () => {
  const repo = tempRepo();
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-crash');
  const runs = new URL('../src/providers/runs.js', import.meta.url).href;
  // Exits with an error while the run is still marked, as a stream error would.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { markRunLive } = await import(${JSON.stringify(runs)}); await markRunLive(${JSON.stringify(worktree)}); throw new Error('boom');`], { stdio: 'ignore' });
  await once(child, 'exit');
  assert.equal(await stateOf(repo.root, 'run-crash'), 'unknown');
});

test('a run that finishes while clean is reading it is judged by what it was when the reading began', { skip: process.platform === 'win32' && 'uses a shell stand-in for git' }, async () => {
  // A stand-in for git that, right after the ignored-file scan, lets the
  // agent write its only report and the run finish, as can happen between
  // the scan and reading the mark.
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo.root, '.gitignore'), '*.log\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'ignore');
  const worktree = await new GitManager(repo.root, repo.worktreeDir).ensureWorktree('run-race');
  const live = await markRunLive(worktree);
  const markPath = path.join(gitDirOf(worktree), RUN_MARK);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-git-'));
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n"${realGit}" "$@"; code=$?\ncase "$*" in *--ignored*) printf 'report\\n' > "${worktree}/report.log"; printf '{"finished":true}' > "${markPath}";; esac\nexit $code\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  let report;
  try {
    report = await cleanRuns(repo.root);
  } finally {
    process.env.PATH = savedPath;
    await live.end();
  }
  assert.deepEqual(report.removed, []);
  assert.ok(fs.existsSync(path.join(worktree, 'report.log')), "the run's only report was deleted");
});
