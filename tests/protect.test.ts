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
const excluded = (root: string) => { try { return fs.readFileSync(exclude(root), 'utf8'); } catch { return ''; } };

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
  const start = (data: string) => new Promise<string>(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { protectAcpFolders } from ${JSON.stringify(module)}; await protectAcpFolders(${JSON.stringify(root)}, { dataDir: ${JSON.stringify(path.join(root, data))}, worktreeDir: ${JSON.stringify(path.join(root, 'worktrees'))} });`], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.setEncoding('utf8').on('data', text => { said += text; });
    // What it said, not only that it failed: this has failed on Windows alone, where no one was watching.
    child.on('close', code => resolve(code === 0 ? 'started' : `exit ${code}: ${said}`));
  });
  assert.deepEqual(await Promise.all([start('one'), start('two')]), ['started', 'started']);
  const lines = fs.readFileSync(exclude(root), 'utf8').split('\n');
  for (const line of ['/one/', '/two/', '/worktrees/']) assert.equal(lines.filter(candidate => candidate === line).length, 1, line);
});

/**
 * Windows refuses to rename over a file another program has open. Forced here,
 * so every system tests it: `refuse` says which error a rename gets, if any.
 */
function refuseRenames(t: { mock: { method: Function } }, refuse: (to: string) => string | undefined) {
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const code = refuse(String(to));
    if (code) throw Object.assign(new Error(`${code}: refused, rename`), { code });
    rename(from, to);
  });
}

const leftovers = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).filter(name => name.endsWith('.tmp'));
const inside = (root: string) => ({ dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') });

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`a list another program has open for a moment is written once it is free (${code})`, async t => {
    const root = repo();
    const tries = new Map<string, number>();
    refuseRenames(t, to => { tries.set(to, (tries.get(to) ?? 0) + 1); return tries.get(to)! <= 2 ? code : undefined; });
    await protectAcpFolders(root, inside(root));
    assert.ok(excluded(root).split('\n').includes('/worktrees/'));
    assert.equal(fs.readFileSync(path.join(root, 'worktrees', '.gitignore'), 'utf8'), '*\n');
    assert.deepEqual(leftovers(root), []);
  });
}

test('a list that stays refused stops acp soon, with the way out and no temporary file', async t => {
  const root = repo();
  const before = excluded(root);
  refuseRenames(t, () => 'EPERM');
  const started = Date.now();
  await assert.rejects(protectAcpFolders(root, inside(root)), /could not add its folders to Git's ignore list[\s\S]*Make that file writable/);
  assert.ok(Date.now() - started < 5000, `it took ${Date.now() - started} ms`);
  assert.equal(excluded(root), before);
  assert.deepEqual(leftovers(root), []);
});

test('a refused write is fine when the other process wrote the same line', async t => {
  const root = repo();
  refuseRenames(t, to => {
    if (path.basename(to) !== '.gitignore') return undefined;
    fs.writeFileSync(to, '*\n');
    return 'EPERM';
  });
  await protectAcpFolders(root, inside(root));
  assert.equal(fs.readFileSync(path.join(root, 'worktrees', '.gitignore'), 'utf8'), '*\n');
  assert.deepEqual(leftovers(root), []);
});

test('a line another process adds while a write is refused is kept', async t => {
  const root = repo();
  let refused = false;
  refuseRenames(t, to => {
    if (refused || path.basename(to) !== 'exclude') return undefined;
    refused = true;
    fs.appendFileSync(to, '/theirs/\n');
    return 'EPERM';
  });
  await protectAcpFolders(root, inside(root));
  const lines = excluded(root).split('\n');
  for (const line of ['/theirs/', '/.data/', '/worktrees/']) assert.equal(lines.filter(candidate => candidate === line).length, 1, line);
});

test('a write that fails for another reason, such as a full disk, is not tried again', async t => {
  const root = repo();
  let tries = 0;
  refuseRenames(t, () => { tries++; return 'ENOSPC'; });
  await assert.rejects(protectAcpFolders(root, inside(root)), /ENOSPC/);
  assert.equal(tries, 1);
});

// Temporary: compares the code before and after the fix on Windows. Removed before review.
const tally = (said: Map<string, number>, line: string) => said.set(line, (said.get(line) ?? 0) + 1);
const child = (code: string) => new Promise<string>(resolve => {
  const run = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const stream of [run.stdout, run.stderr]) stream.setEncoding('utf8').on('data', chunk => { text += chunk; });
  run.on('close', exit => resolve(`${exit}\n${text}`));
});
for (const version of ['-old', '']) {
  test(`diagnosis${version}: two starts, a little apart`, async () => {
    const module = new URL(`../src/cli/protect${version}.js`, import.meta.url).href;
    const said = new Map<string, number>();
    for (let round = 0; round < 40; round++) {
      const root = repo();
      const at = Date.now() + 600;
      const results = await Promise.all(['one', 'two'].map((data, index) => child(`import { protectAcpFolders } from ${JSON.stringify(module)}; while (Date.now() < ${at + index * round * 4}); await protectAcpFolders(${JSON.stringify(root)}, { dataDir: ${JSON.stringify(path.join(root, data))}, worktreeDir: ${JSON.stringify(path.join(root, 'worktrees'))} });`)));
      for (const result of results) tally(said, result.startsWith('0\n') ? 'ok' : result.split('\n').filter(line => /Error:|^\s+at /.test(line)).slice(0, 5).join(' | ').replaceAll(root, '<root>').replace(/\d+\.[0-9a-f]{32}/g, '<id>'));
    }
    console.log(`DIAGNOSIS${version} starts`, JSON.stringify([...said]));
  });
  test(`diagnosis${version}: two processes adding one line to one file`, async () => {
    const module = new URL(`../src/skills/files${version}.js`, import.meta.url).href;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-contest-'));
    const at = Date.now() + 1500;
    const code = `import fs from 'node:fs'; import path from 'node:path'; import { addIgnoreLine } from ${JSON.stringify(module)};
      for (let i = 0; i < 600; i++) { while (Date.now() < ${at} + i * 25); const file = path.join(${JSON.stringify(dir)}, String(i), '.gitignore');
        try { fs.mkdirSync(path.dirname(file), { recursive: true }); addIgnoreLine(file, '*'); console.log('ok'); } catch (error) { console.log(error.code + ' ' + error.syscall); } }`;
    const said = new Map<string, number>();
    for (const result of await Promise.all([child(code), child(code)])) for (const line of result.trim().split('\n').slice(1)) tally(said, line);
    const wrong = fs.readdirSync(dir).filter(name => { const files = fs.readdirSync(path.join(dir, name)); return files.length !== 1 || fs.readFileSync(path.join(dir, name, '.gitignore'), 'utf8') !== '*\n'; });
    console.log(`DIAGNOSIS${version} contest`, JSON.stringify([...said]), 'wrong files:', wrong.length);
  });
}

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
  // Windows allows no * or ? in a name, and no trailing space; [ ] # ! still read as pattern characters there.
  const windows = process.platform === 'win32';
  const folders = { dataDir: path.join(root, windows ? 'my [acp] data' : 'my [acp] *data?'), worktreeDir: path.join(root, windows ? '#work !trees' : '#work !trees ') };
  await protectAcpFolders(root, folders);
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  // A neighbour the pattern would match if its characters were read as wildcards.
  const neighbour = windows ? 'my a data' : 'my a xdatax';
  fs.mkdirSync(path.join(root, neighbour));
  fs.writeFileSync(path.join(root, neighbour, 'keep.txt'), 'mine\n');
  assert.deepEqual(staged(root), [`${neighbour}/keep.txt`]);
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
    assert.equal(excluded(root).includes('/.data/') || excluded(root).includes('/worktrees/'), false);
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
      assert.equal(excluded(root).includes('/docs/'), false);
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

/** A real Git worktree of `root` at `target`, as acp makes them. */
function worktreeAt(root: string, target: string) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(root, 'worktree', 'add', '-q', '-b', `acp/${path.basename(target)}-${Math.random().toString(36).slice(2, 8)}`, target, 'HEAD');
}

const defaults = (root: string) => ({ dataDir: path.join(root, '.data'), worktreeDir: path.join(root, 'worktrees') });

test("folders holding only acp's own entries, or nothing that matters, are taken as acp's", async () => {
  const cases: Array<[string, (root: string, f: ReturnType<typeof defaults>) => void]> = [
    ['memory/user.md only, as the memory guide says', (_r, f) => { fs.mkdirSync(path.join(f.dataDir, 'memory'), { recursive: true }); fs.writeFileSync(path.join(f.dataDir, 'memory', 'user.md'), 'me\n'); }],
    ['.DS_Store only', (_r, f) => { fs.mkdirSync(f.dataDir); fs.writeFileSync(path.join(f.dataDir, '.DS_Store'), ''); }],
    ['.gitkeep only', (_r, f) => { fs.mkdirSync(f.dataDir); fs.writeFileSync(path.join(f.dataDir, '.gitkeep'), ''); }],
    ['sessions and attachments after the database was deleted', (_r, f) => { for (const d of ['sessions/s-1', 'attachments/a-1']) { fs.mkdirSync(path.join(f.dataDir, d), { recursive: true }); fs.writeFileSync(path.join(f.dataDir, d, 'x'), ''); } }],
    ['database side files and the token lock', (_r, f) => { fs.mkdirSync(f.dataDir); for (const n of ['acp.sqlite-wal', 'acp.sqlite-shm', 'api-token.lock']) fs.writeFileSync(path.join(f.dataDir, n), ''); }],
    ['an empty folder in the data folder', (_r, f) => { fs.mkdirSync(path.join(f.dataDir, 'empty'), { recursive: true }); }],
    ['worktrees plus a leftover session folder and an empty folder', (r, f) => { worktreeAt(r, path.join(f.worktreeDir, 'session-s-1')); fs.mkdirSync(path.join(f.worktreeDir, 'session-s-2')); fs.writeFileSync(path.join(f.worktreeDir, 'session-s-2', 'left.txt'), ''); fs.mkdirSync(path.join(f.worktreeDir, 'empty')); }],
    ['.gitkeep only in the worktree folder', (_r, f) => { fs.mkdirSync(f.worktreeDir); fs.writeFileSync(path.join(f.worktreeDir, '.gitkeep'), ''); }],
  ];
  for (const [name, arrange] of cases) {
    const root = repo();
    const folders = defaults(root);
    arrange(root, folders);
    await assert.doesNotReject(protectAcpFolders(root, folders), name);
  }
});

test('one folder for both settings, or one inside the other, already in use is taken as acp\'s', async () => {
  {
    const root = repo();
    const shared = path.join(root, '.acp-data');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'acp.sqlite'), '');
    worktreeAt(root, path.join(shared, 'session-s-1'));
    await assert.doesNotReject(protectAcpFolders(root, { dataDir: shared, worktreeDir: shared }));
  }
  {
    const root = repo();
    const dataDir = path.join(root, '.data');
    const worktreeDir = path.join(dataDir, 'worktrees');
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, 'acp.sqlite'), '');
    worktreeAt(root, path.join(worktreeDir, 'session-s-1'));
    await assert.doesNotReject(protectAcpFolders(root, { dataDir, worktreeDir }));
  }
});

test("a folder that only looks like acp's is still the person's", async () => {
  const cases: Array<[string, 'dataDir' | 'worktreeDir', (dir: string, root: string) => void]> = [
    ['its own list ignores everything but brings files back', 'dataDir', dir => { fs.writeFileSync(path.join(dir, '.gitignore'), '*\n!*.md\n'); fs.writeFileSync(path.join(dir, 'notes.md'), ''); }],
    ['their files beside a file called acp.sqlite', 'dataDir', dir => { fs.writeFileSync(path.join(dir, 'acp.sqlite'), ''); fs.writeFileSync(path.join(dir, 'guide.md'), ''); }],
    ['a .DS_Store beside their file', 'dataDir', dir => { fs.writeFileSync(path.join(dir, '.DS_Store'), ''); fs.writeFileSync(path.join(dir, 'guide.md'), ''); }],
    ['only submodules, as the worktree folder', 'worktreeDir', (dir, root) => {
      const sub = repo();
      git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, path.relative(root, path.join(dir, 'lib')));
    }],
  ];
  for (const [name, setting, arrange] of cases) {
    const root = repo();
    const dir = path.join(root, 'theirs');
    fs.mkdirSync(dir);
    arrange(dir, root);
    const folders = { ...defaults(root), [setting]: dir };
    await assert.rejects(protectAcpFolders(root, folders), (error: Error) => /theirs\//.test(error.message) && /move/i.test(error.message), name);
  }
});

test('a folder inside the project whose name starts with two dots is protected', async () => {
  const root = repo();
  const folders = { dataDir: path.join(root, '..acp'), worktreeDir: path.join(root, '..acp-worktrees') };
  await protectAcpFolders(root, folders);
  writeAcpFiles(folders.dataDir, folders.worktreeDir);
  assert.deepEqual(staged(root), []);
});

test("a folder acp cannot list is not taken as acp's", { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
  const root = repo();
  const folders = defaults(root);
  fs.mkdirSync(folders.dataDir);
  fs.writeFileSync(path.join(folders.dataDir, 'guide.md'), 'theirs\n');
  // Writable but not readable: a marker could be written, yet nothing shows whose the folder is.
  fs.chmodSync(folders.dataDir, 0o300);
  try {
    await assert.rejects(protectAcpFolders(root, folders), (error: Error) => /could not read/.test(error.message) && error.message.includes('ACP_DATA_DIR'));
  } finally { fs.chmodSync(folders.dataDir, 0o755); }
  assert.equal(fs.existsSync(path.join(folders.dataDir, '.gitignore')), false);
});

test('a start that stopped part-way through is taken up again', async () => {
  {
    // The exclude lines went in, then acp stopped: Git already hides these folders, so a list in them hides nothing more.
    const root = repo();
    const folders = defaults(root);
    fs.mkdirSync(path.dirname(exclude(root)), { recursive: true });
    fs.appendFileSync(exclude(root), '/.data/\n/worktrees/\n');
    fs.mkdirSync(folders.dataDir);
    fs.writeFileSync(path.join(folders.dataDir, 'something-acp-wrote-later'), '');
    await assert.doesNotReject(protectAcpFolders(root, folders));
  }
  {
    // Stopped while writing its own list: the temporary file is acp's.
    const root = repo();
    const folders = defaults(root);
    fs.mkdirSync(folders.worktreeDir);
    fs.writeFileSync(path.join(folders.worktreeDir, '.gitignore.4242.k3j9x.tmp'), '*\n');
    await assert.doesNotReject(protectAcpFolders(root, folders));
  }
});

test('a token Git tracks is reported even when acp refuses a folder', async () => {
  const root = repo();
  const folders = { ...defaults(root), worktreeDir: path.join(root, 'docs') };
  writeAcpFiles(folders.dataDir, path.join(root, 'unused'));
  git(root, 'add', '.data/api-token');
  git(root, 'commit', '-q', '-m', 'oops');
  fs.mkdirSync(folders.worktreeDir);
  fs.writeFileSync(path.join(folders.worktreeDir, 'guide.md'), 'theirs\n');
  await assert.rejects(protectAcpFolders(root, folders), (error: Error) =>
    error.message.includes('ACP_WORKTREE_DIR') && /Git tracks acp's API token/.test(error.message) && !error.message.includes('secret-token-for-the-test'));
});
