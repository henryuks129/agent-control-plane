// An approval's files are written by a Git child of the server. These tests
// kill real processes at each point of that write and check that recovery
// never settles the record while that child can still write, and settles it
// correctly once the child is gone.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { holdsResult, stateOf, type Expected } from '../src/app/changes.js';
import { withDecisions } from '../src/app/decisions.js';
import { processStarted } from '../src/process/identity.js';
import { withProjectLock } from '../src/app/project-lock.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const changesModule = pathToFileURL(path.join(here, '../src/app/changes.js')).href;
const decisionsModule = pathToFileURL(path.join(here, '../src/app/decisions.js')).href;
const lockModule = pathToFileURL(path.join(here, '../src/app/project-lock.js')).href;

interface Fixture { root: string; dataDir: string; patch: string; before: Expected[]; result: Expected[]; shim: string; harness: string; go: string }

function fixture(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-writer-'));
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
  const patch = path.join(dir, 'change.patch');
  fs.writeFileSync(patch, execFileSync('git', ['diff', '--binary'], { cwd: root }));
  const go = path.join(dir, 'go');
  // Stands in for Git: takes the whole patch first, as Git does, then
  // writes it only once the test allows it, so a write can be caught in flight.
  const shim = path.join(dir, 'slow-git.mjs');
  fs.writeFileSync(shim, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
// Tells the test the whole patch arrived, so a server killed after this has handed Git its write.
fs.writeFileSync(${JSON.stringify(go)} + '.received', String(Buffer.concat(chunks).length));
while (!fs.existsSync(${JSON.stringify(go)})) await new Promise(resolve => setTimeout(resolve, 20));
const run = spawnSync('git', process.argv.slice(2), { input: Buffer.concat(chunks), stdio: ['pipe', 'ignore', 'pipe'] });
// Kept for the test to show, should Git fail.
fs.writeFileSync(${JSON.stringify(go)} + '.log', 'status ' + run.status + ' signal ' + run.signal + ' input ' + Buffer.concat(chunks).length + '\\n' + run.stderr);
process.exit(run.status ?? 1);
`);
  // Stands in for the server: records the approval and has the slow Git write it.
  const harness = path.join(dir, 'server.mjs');
  fs.writeFileSync(harness, `
import fs from 'node:fs';
import children from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
// Notes each time the system is asked when a process started, and how long it
// took: on Windows each one starts PowerShell, which can take seconds.
const ask = children.spawnSync;
children.spawnSync = (...args) => {
  const from = Date.now();
  try { return ask(...args); } finally { fs.appendFileSync(${JSON.stringify(go)} + '.asked', JSON.stringify({ pid: /ProcessId=(\\d+)|^(\\d+)$/.exec(args[1].at(-1))?.slice(1).find(Boolean), ms: Date.now() - from, at: Math.round(performance.now()) }) + '\\n'); }
};
syncBuiltinESMExports();
const { applyToProject } = await import(${JSON.stringify(changesModule)});
const { DecisionStore } = await import(${JSON.stringify(decisionsModule)});
const { withProjectLock } = await import(${JSON.stringify(lockModule)});
const [root, dataDir, patchFile, before, result, shim, stopBeforeRecord] = process.argv.slice(2);
const store = new DecisionStore(dataDir);
const generation = store.begin('thread', { revision: 'r', note: null, applied: ['a.txt'], result: JSON.parse(result), before: JSON.parse(before) });
await withProjectLock(root, lock => applyToProject(root, fs.readFileSync(patchFile), {
  command: [process.execPath, shim],
  onStarted: pid => {
    if (stopBeforeRecord === 'yes') { console.log('spawned ' + pid); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); }
    lock.setWriter(pid);
    store.recordWriter('thread', generation, pid);
    console.log('recorded ' + pid);
  },
}));
console.log('applied');
setInterval(() => {}, 1000);
`);
  return { root, dataDir: path.join(dir, 'data'), patch, before: [], result: [], shim, harness, go };
}

async function prepared(): Promise<Fixture> {
  const f = fixture();
  f.result = await stateOf(f.root, ['a.txt']);
  execFileSync('git', ['checkout', '-q', '--', 'a.txt'], { cwd: f.root });
  f.before = await stateOf(f.root, ['a.txt']);
  return f;
}

function startServer(f: Fixture, stopBeforeRecord = false): ChildProcess {
  return spawn(process.execPath, [f.harness, f.root, f.dataDir, f.patch, JSON.stringify(f.before), JSON.stringify(f.result), f.shim, stopBeforeRecord ? 'yes' : 'no'], { stdio: ['ignore', 'pipe', 'inherit'] });
}

function line(child: ChildProcess, prefix: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const late = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`no "${prefix}" from the server`)); }, 30_000);
    let text = '';
    child.stdout!.on('data', chunk => {
      text += chunk;
      const found = text.split('\n').find(item => item.startsWith(prefix));
      if (found) { clearTimeout(late); resolve(found.slice(prefix.length).trim()); }
    });
    child.once('exit', code => { clearTimeout(late); reject(new Error(`the server exited with ${code} before "${prefix}"`)); });
  });
}

async function kill(child: ChildProcess) {
  // A child that has exited already (its Git was killed first, say) sends no more 'exit'.
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

async function until(check: () => boolean, what: string, ms = 20_000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const gone = (pid: number) => processStarted(pid) === null;
const store = <T>(f: Fixture, work: (s: import('../src/app/decisions.js').DecisionStore) => T) => withDecisions(f.dataDir, work);

test('a server killed while Git writes leaves the approval to Git until Git exits (on Windows, Git ends with it)', async () => {
  const f = await prepared();
  const began = Date.now();
  const server = startServer(f);
  const git = Number(await line(server, 'recorded ').finally(() => console.log('TIMING-RECORDED', Date.now() - began, fs.existsSync(f.go + '.asked') ? fs.readFileSync(f.go + '.asked', 'utf8').trim().split('\n').join(' ') : 'nothing asked')));
  // Killed once Git holds the whole patch: killed before that, Git gets nothing to write (the next tests).
  await until(() => fs.existsSync(f.go + '.received'), 'Git has the patch');
  await kill(server);
  if (process.platform === 'win32') {
    // On Windows a child that was not started detached runs in its parent's
    // job, which ends with it: Git does not outlive a killed server. What it
    // left is settled from the files like any interrupted write.
    await until(() => gone(git), 'Git has ended with its server');
    assert.equal(await holdsResult(f.root, f.before), true);
    assert.equal(store(f, s => s.beingWritten('thread')), false);
    assert.equal(store(f, s => s.settle('thread', s.pendingKey('thread'), 'drop')), true);
    assert.equal(await withProjectLock(f.root, async () => 'taken', { waitMs: 2_000 }), 'taken');
    return;
  }
  // The server is gone, the files are still as they were, but Git can still write them.
  assert.equal(await holdsResult(f.root, f.before), true);
  assert.equal(store(f, s => s.beingWritten('thread')), true);
  const generation = store(f, s => s.pendingKey('thread'));
  assert.equal(store(f, s => s.settle('thread', generation, 'drop')), false, 'never dropped under a live writer');
  assert.ok(store(f, s => s.pending('thread')));
  // No other approval may start writing this project while that Git runs.
  await assert.rejects(withProjectLock(f.root, async () => {}, { waitMs: 300 }), /Another approval is being written/);
  fs.writeFileSync(f.go, '');
  await until(() => gone(git), 'Git has exited');
  await until(() => fs.existsSync(f.go + '.log'), 'Git has reported');
  assert.equal(await holdsResult(f.root, f.result), true, fs.readFileSync(f.go + '.log', 'utf8'));
  assert.equal(store(f, s => s.beingWritten('thread')), false);
  assert.equal(store(f, s => s.settle('thread', generation, 'finish')), true);
  assert.equal(store(f, s => s.get('thread'))?.verdict, 'approved');
  // Git is gone, so its killed server's lock is given up.
  assert.equal(await withProjectLock(f.root, async () => 'taken', { waitMs: 2_000 }), 'taken');
});

test('an approval asks the system once for each process it records, not once for each record', async () => {
  const f = await prepared();
  const server = startServer(f);
  const git = await line(server, 'recorded ');
  await kill(server);
  const asked = fs.readFileSync(f.go + '.asked', 'utf8').trim().split('\n').map(item => JSON.parse(item) as { pid: string; ms: number; at: number });
  console.log('TIMING', JSON.stringify(asked));
  assert.deepEqual(asked.map(item => item.pid), [String(server.pid), git]);
});

test('a server and its Git both killed before writing: the approval is dropped and nothing changed', async () => {
  const f = await prepared();
  const server = startServer(f);
  const git = Number(await line(server, 'recorded '));
  process.kill(git, 'SIGKILL');
  await until(() => gone(git), 'Git has exited');
  await kill(server);
  assert.equal(store(f, s => s.beingWritten('thread')), false);
  assert.equal(await holdsResult(f.root, f.before), true);
  assert.equal(store(f, s => s.settle('thread', s.pendingKey('thread'), 'drop')), true);
  assert.equal(store(f, s => s.get('thread')), null);
});

test('a server killed after starting Git but before recording it: Git never gets the patch', async () => {
  const f = await prepared();
  const server = startServer(f, true);
  const git = Number(await line(server, 'spawned '));
  await kill(server);
  // Git only reads its patch once it is recorded; with the server gone it reads nothing.
  fs.writeFileSync(f.go, '');
  await until(() => gone(git), 'Git has exited');
  assert.equal(await holdsResult(f.root, f.before), true, 'nothing was written');
  assert.equal(await withProjectLock(f.root, async () => 'taken', { waitMs: 2_000 }), 'taken', 'a dead server with no recorded writer holds nothing');
  assert.equal(store(f, s => s.beingWritten('thread')), false);
  assert.equal(store(f, s => s.settle('thread', s.pendingKey('thread'), 'drop')), true);
});

test('a writer whose process number now belongs to another process is not live', async () => {
  const f = await prepared();
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await until(() => processStarted(other.pid!) !== null, 'the other process is listed');
    const exited = spawn(process.execPath, ['-e', '']);
    await new Promise(resolve => exited.once('exit', resolve));
    const generation = store(f, s => s.begin('thread', { revision: 'r', note: null, applied: ['a.txt'], result: f.result, before: f.before, owner: exited.pid! }));
    // The same number, another start: a reused number, not the writer.
    store(f, s => s.recordWriter('thread', generation, other.pid!, 'Mon Jan  1 00:00:00 2001'));
    assert.equal(store(f, s => s.beingWritten('thread')), false);
    store(f, s => s.recordWriter('thread', generation, other.pid!));
    assert.equal(store(f, s => s.beingWritten('thread')), true, 'the same number and start is the writer');
    // A recorded owner whose number was reused is not live either.
    const reused = store(f, s => { s.drop('thread'); return s.begin('thread', { revision: 'r', note: null, applied: ['a.txt'], result: f.result, before: f.before, owner: other.pid!, ownerStarted: 'Mon Jan  1 00:00:00 2001' }); });
    assert.ok(reused);
    assert.equal(store(f, s => s.beingWritten('thread')), false);
  } finally { other.kill('SIGKILL'); }
});

test('two servers recovering one approval at once settle it exactly once, and again changes nothing', async () => {
  const f = await prepared();
  const exited = spawn(process.execPath, ['-e', '']);
  await new Promise(resolve => exited.once('exit', resolve));
  const generation = store(f, s => s.begin('thread', { revision: 'r', note: null, applied: ['a.txt'], result: f.result, before: f.before, owner: exited.pid! }));
  const script = `const { withDecisions } = await import(${JSON.stringify(decisionsModule)}); console.log(withDecisions(process.argv[1], s => s.settle('thread', process.argv[2], 'finish')));`;
  const run = () => new Promise<string>(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.dataDir, generation], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.once('exit', () => resolve(out.trim()));
  });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.sort(), ['false', 'true']);
  assert.equal(store(f, s => s.get('thread'))?.verdict, 'approved');
  // Recovery run again: already settled, nothing changes.
  assert.equal(await run(), 'false');
  assert.equal(store(f, s => s.get('thread'))?.verdict, 'approved');
  assert.equal(store(f, s => s.pending('thread')), null);
});

test('a server that cannot read its own start takes no lock, so it never holds one under a name that later looks dead', async () => {
  const f = fixture();
  let worked = false;
  await assert.rejects(withProjectLock(f.root, async () => { worked = true; }, { waitMs: 300, started: () => undefined }), /could not tell which process/i);
  assert.equal(worked, false);
  // Nothing was left behind: the next approval takes the lock at once.
  assert.equal(await withProjectLock(f.root, async () => 'taken', { waitMs: 300 }), 'taken');
});

test('a holder whose lock was taken over cannot record a writer under it', async () => {
  const f = fixture();
  const { DatabaseSync } = await import('node:sqlite');
  await assert.rejects(withProjectLock(f.root, async lock => {
    const db = new DatabaseSync(path.join(f.root, '.git', 'acp-approval.sqlite'));
    db.prepare("UPDATE approval_lock SET token = 'someone-else' WHERE id = 1").run();
    db.close();
    lock.setWriter(process.pid);
  }), /no longer holds/);
});

test('cleaning up a harness that has already exited finishes at once', async () => {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise(resolve => child.once('exit', resolve));
  const done = await Promise.race([kill(child).then(() => 'done'), new Promise(resolve => setTimeout(() => resolve('stuck'), 2_000))]);
  assert.equal(done, 'done');
});
