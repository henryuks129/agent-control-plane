import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { protectAcpFolders } from '../src/cli/protect.js';

// Real repositories throughout: what matters is what Git itself does.

function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-protect-')));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const exclude = (root: string) => path.resolve(root, git(root, 'rev-parse', '--git-path', 'info/exclude').trim());

/** What acp writes: a token and an agent's log, and a file in a session's worktree. */
function writeAcpFiles(dataDir: string, worktreeDir: string) {
  fs.mkdirSync(path.join(dataDir, 'sessions', 's-1'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'api-token'), 'secret-token-for-the-test\n');
  fs.writeFileSync(path.join(dataDir, 'sessions', 's-1', 'output.log'), 'agent output\n');
  fs.mkdirSync(path.join(worktreeDir, 'session-s-1'), { recursive: true });
  fs.writeFileSync(path.join(worktreeDir, 'session-s-1', 'work.txt'), 'work\n');
}

const staged = (root: string) => { git(root, 'add', '-A'); return git(root, 'diff', '--cached', '--name-only').split('\n').filter(Boolean); };

test('Git neither stages nor cleans away acp\'s data and worktree folders', async () => {
  const root = repo();
  const folders = { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') };
  assert.deepEqual(await protectAcpFolders(root, folders), []);
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  fs.writeFileSync(path.join(root, 'mine.txt'), 'the person\'s own file\n');
  assert.deepEqual(staged(root), ['mine.txt']);
  git(root, 'reset', '-q');
  git(root, 'clean', '-fd');
  assert.ok(fs.existsSync(path.join(folders.dataDir, 'api-token')));
  assert.ok(fs.existsSync(path.join(folders.worktreeDir, 'session-s-1', 'work.txt')));
  // The person's own ignore file is not touched.
  assert.ok(!fs.existsSync(path.join(root, '.gitignore')));
});

test('lines already in the exclude file are kept, and no line is added twice', async () => {
  const root = repo();
  fs.writeFileSync(exclude(root), '# mine\n*.local');
  const folders = { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') };
  await protectAcpFolders(root, folders);
  await protectAcpFolders(root, folders);
  const lines = fs.readFileSync(exclude(root), 'utf8').split('\n');
  assert.deepEqual(lines.slice(0, 2), ['# mine', '*.local']);
  assert.equal(lines.filter(line => line === '/.data/').length, 1);
  assert.equal(lines.filter(line => line === '/worktrees/').length, 1);
});

test('two acp processes starting at once both leave their folders excluded', async () => {
  const root = repo();
  const module = new URL('../src/cli/protect.js', import.meta.url).href;
  const start = (data: string) => new Promise<number | null>(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { protectAcpFolders } from ${JSON.stringify(module)}; await protectAcpFolders(${JSON.stringify(root)}, { dataDir: ${JSON.stringify(path.join(root, data))}, worktreeDir: ${JSON.stringify(path.join(root, 'worktrees'))} });`], { stdio: 'ignore' });
    child.on('close', resolve);
  });
  assert.deepEqual(await Promise.all([start('one'), start('two')]), [0, 0]);
  const lines = fs.readFileSync(exclude(root), 'utf8').split('\n');
  for (const line of ['/one/', '/two/', '/worktrees/']) assert.equal(lines.filter(candidate => candidate === line).length, 1, line);
});

test('a project opened from a linked worktree is protected in that worktree', async () => {
  const main = repo();
  const linked = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-linked-'))), 'checkout');
  git(main, 'worktree', 'add', '-q', '-b', 'other', linked);
  const folders = { dataDir: path.join(linked, '.data'), worktreeDir: path.join(linked, 'worktrees') };
  await protectAcpFolders(linked, folders);
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  assert.deepEqual(staged(linked), []);
});

test('a project in a subfolder of the repository excludes the folders where they are', async () => {
  const root = repo();
  const project = path.join(root, 'apps', 'web');
  fs.mkdirSync(project, { recursive: true });
  const folders = { dataDir: path.join(project, '.data'), worktreeDir: path.join(project, 'worktrees') };
  await protectAcpFolders(project, folders);
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  assert.deepEqual(staged(root), []);
  assert.ok(fs.readFileSync(exclude(root), 'utf8').split('\n').includes('/apps/web/.data/'));
});

test('custom folders inside the project are excluded; folders outside it are left out of the list', async () => {
  const root = repo();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-outside-')));
  const folders = { dataDir: path.join(root, 'state', 'acp'), worktreeDir: path.join(outside, 'worktrees') };
  await protectAcpFolders(root, folders);
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  assert.deepEqual(staged(root), []);
  const lines = fs.readFileSync(exclude(root), 'utf8').split('\n');
  assert.ok(lines.includes('/state/acp/'));
  assert.ok(!lines.some(line => line.includes('acp-outside-')));
});

test('a folder whose name has spaces or pattern characters is excluded by its exact name only', async () => {
  const root = repo();
  const folders = { dataDir: path.join(root, 'my [acp] *data?'), worktreeDir: path.join(root, '#work !trees ') };
  await protectAcpFolders(root, folders);
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  // A neighbour the pattern would match if its characters were read as wildcards.
  fs.mkdirSync(path.join(root, 'my a xdatax'));
  fs.writeFileSync(path.join(root, 'my a xdatax', 'keep.txt'), 'mine\n');
  assert.deepEqual(staged(root), ['my a xdatax/keep.txt']);
});

test('outside a Git repository there is nothing to protect and nothing is written', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-plain-')));
  assert.deepEqual(await protectAcpFolders(root, { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') }), []);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('a missing exclude file is created', async () => {
  const root = repo();
  fs.rmSync(path.dirname(exclude(root)), { recursive: true, force: true });
  await protectAcpFolders(root, { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') });
  assert.ok(fs.readFileSync(exclude(root), 'utf8').split('\n').includes('/.data/'));
});

test('an exclude file acp cannot write stops acp with a way out, instead of leaving the token visible to Git', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
  const root = repo();
  fs.chmodSync(exclude(root), 0o444);
  fs.chmodSync(path.dirname(exclude(root)), 0o555);
  try {
    await assert.rejects(protectAcpFolders(root, { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') }), (error: Error) => {
      assert.match(error.message, /info.exclude/);
      assert.match(error.message, /\/\.data\//);
      assert.match(error.message, /ACP_DATA_DIR/);
      return true;
    });
  } finally {
    fs.chmodSync(path.dirname(exclude(root)), 0o755);
    fs.chmodSync(exclude(root), 0o644);
  }
});

test('a token Git already tracks is reported with what to do, without showing it or changing the index', async () => {
  const root = repo();
  const folders = { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') };
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  // A worktree acp made has a .git file; without one the folder would not be acp's.
  fs.writeFileSync(path.join(folders.worktreeDir, 'session-s-1', '.git'), 'gitdir: elsewhere\n');
  git(root, 'add', '.data/api-token');
  git(root, 'commit', '-q', '-m', 'oops');
  const warnings = (await protectAcpFolders(root, folders)).join('\n');
  assert.match(warnings, /api-token/);
  assert.match(warnings, /git rm --cached/);
  assert.match(warnings, /new token/i);
  assert.match(warnings, /exposed/i);
  assert.doesNotMatch(warnings, /secret-token-for-the-test/);
  assert.deepEqual(git(root, 'ls-files', '.data').split('\n').filter(Boolean), ['.data/api-token'], 'the index is left as it was');
});

test("a project .gitignore that brings acp's folders or files back does not expose them, and is left as it was", async () => {
  // Git reads the project's .gitignore before info/exclude, so these undo an exclude line alone.
  // The last ones ignore everything and bring back folders and some file types: a probe file
  // stays ignored there while acp's own files do not, so a probe alone cannot be trusted.
  for (const rules of ['*.log\n!/.*\n', '*\n!.*\n!.*/**\n', '!.data/\n!worktrees/\n', '',
    '*\n!*/\n!*.txt\n', '*\n!*/\n!*.log\n', '*\n!*/\n!api-token\n']) {
    const root = repo();
    fs.writeFileSync(path.join(root, '.gitignore'), rules);
    // -f: a list starting with * ignores the .gitignore itself.
    git(root, 'add', '-f', '.gitignore');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'rules');
    const folders = { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') };
    await protectAcpFolders(root, folders);
    writeAcpFiles(folders.dataDir, folders.worktreeDir);
    fs.writeFileSync(path.join(root, 'mine.txt'), 'the person\'s own file\n');
    const added = staged(root).filter(name => name !== 'mine.txt');
    assert.deepEqual(added, [], JSON.stringify(rules));
    assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), rules);
    git(root, 'reset', '-q');
    git(root, 'clean', '-fd');
    assert.ok(fs.existsSync(path.join(folders.dataDir, 'api-token')), JSON.stringify(rules));
    assert.ok(fs.existsSync(path.join(folders.dataDir, 'sessions', 's-1', 'output.log')), JSON.stringify(rules));
  }
});

test("a setting that names the repository's top folder stops acp, and nothing is written", async () => {
  for (const setting of ['dataDir', 'worktreeDir'] as const) {
    const root = repo();
    const folders = { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees'), [setting]: root };
    const name = setting === 'dataDir' ? 'ACP_DATA_DIR' : 'ACP_WORKTREE_DIR';
    await assert.rejects(protectAcpFolders(root, folders), (error: Error) => error.message.includes(name) && /top folder/.test(error.message));
    assert.equal(exclude(root).includes('/.data/') || exclude(root).includes('/worktrees/'), false);
    assert.equal(fs.existsSync(path.join(root, '.gitignore')), false);
  }
});

test('a setting that names a folder holding the person\'s own files stops acp, and their new files stay visible to Git', async () => {
  // Tracked files, and files Git does not track yet: either way the folder is theirs.
  for (const track of [true, false]) {
    const root = repo();
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs', 'guide.md'), 'theirs\n');
    if (track) { git(root, 'add', 'docs'); git(root, 'commit', '-q', '-m', 'docs'); }
    for (const setting of ['dataDir', 'worktreeDir'] as const) {
      const folders = { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees'), [setting]: path.join(root, 'docs') };
      const name = setting === 'dataDir' ? 'ACP_DATA_DIR' : 'ACP_WORKTREE_DIR';
      await assert.rejects(protectAcpFolders(root, folders), (error: Error) => error.message.includes(name) && error.message.includes('docs/') && error.message.includes('guide.md'));
      assert.equal(fs.existsSync(path.join(root, 'docs', '.gitignore')), false);
      assert.equal(exclude(root).includes('/docs/'), false);
    }
    fs.writeFileSync(path.join(root, 'docs', 'new.md'), 'theirs too\n');
    assert.ok(staged(root).includes('docs/new.md'));
  }
});

test('folders acp used before it marked them as its own are still taken as its own', async () => {
  const root = repo();
  const folders = { dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') };
  fs.mkdirSync(path.join(folders.dataDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(folders.dataDir, 'acp.sqlite'), '');
  fs.mkdirSync(path.join(folders.worktreeDir, 'session-s-1'), { recursive: true });
  fs.writeFileSync(path.join(folders.worktreeDir, 'session-s-1', '.git'), 'gitdir: elsewhere\n');
  await protectAcpFolders(root, folders);
  assert.ok(fs.existsSync(path.join(folders.dataDir, '.gitignore')));
  assert.ok(fs.existsSync(path.join(folders.worktreeDir, '.gitignore')));
  // Marked once, a folder stays acp's whatever is added to it later.
  fs.writeFileSync(path.join(folders.dataDir, 'something-new'), '');
  await protectAcpFolders(root, folders);
});
