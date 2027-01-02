import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunMode } from '../src/providers/registry.js';
import { approvalRequest, decideByMode, insideWorktree } from '../src/sessions/protocol/permission.js';

function worktree() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-permission-')));
  const root = path.join(base, 'work');
  const outside = path.join(base, 'elsewhere');
  for (const dir of [root, outside, path.join(root, 'src'), path.join(root, '.husky')]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  fs.writeFileSync(path.join(root, 'README.md'), 'x');
  // As in a real worktree, where .git is a file that points at the project's data.
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: elsewhere');
  return { root, outside };
}
const decide = (root: string, call: Record<string, unknown>, mode: RunMode = 'edit') => decideByMode(approvalRequest(mode, root, call));
const edit = (...paths: string[]) => ({ kind: 'edit', locations: paths.map(name => ({ path: name })) });

test('a change is judged by where its real path is', () => {
  const { root, outside } = worktree();
  for (const name of ['src/new.ts', path.join(root, 'README.md'), 'src/../README.md', 'src/deep/er/new.ts']) assert.equal(decide(root, edit(name)).allow, true, name);
  for (const name of ['../elsewhere/x', path.join(outside, 'x'), 'src/../../x', `${root}-other/x`, '~/x', 'file:///etc/hosts']) {
    assert.deepEqual(decide(root, edit(name)), { allow: false, reason: 'it reaches outside this thread\'s worktree' }, name);
  }
  assert.equal(decide(root, edit('README.md', '../x')).allow, false, 'one bad path is enough');
});

test('links are followed, whether or not what they point at exists yet', { skip: process.platform === 'win32' }, () => {
  const { root, outside } = worktree();
  fs.symlinkSync(outside, path.join(root, 'folder'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'file'));
  // Writing through a link to nothing creates the file it names.
  fs.symlinkSync(path.join(outside, 'not-there-yet'), path.join(root, 'dangling'));
  fs.symlinkSync('dangling', path.join(root, 'twice'));
  fs.symlinkSync('loop', path.join(root, 'loop'));
  fs.symlinkSync('.husky', path.join(root, 'innocent'));
  fs.symlinkSync('README.md', path.join(root, 'fine'));
  for (const name of ['folder/x', 'folder/new/x', 'file', 'dangling', 'twice', 'loop', 'innocent/pre-commit']) assert.equal(decide(root, edit(name)).allow, false, name);
  assert.equal(decide(root, edit('fine')).allow, true);
  assert.equal(insideWorktree(root, 'fine'), 'README.md');
});

test('a `..` after a link is judged both ways an agent could read it', { skip: process.platform === 'win32' }, () => {
  const { root, outside } = worktree();
  fs.mkdirSync(path.join(outside, 'nested'));
  fs.symlinkSync(path.join(outside, 'nested'), path.join(root, 'link'));
  // The system follows the link first, so this is elsewhere/x.txt. An agent that tidies the path first writes work/x.txt.
  for (const name of ['link/../x.txt', `${root}/link/../x.txt`, './src/../link/../x.txt']) {
    assert.deepEqual(decide(root, edit(name)), { allow: false, reason: 'it reaches outside this thread\'s worktree' }, name);
    assert.equal(insideWorktree(root, name), undefined, name);
  }
  // The other way round: inside once the link is followed, outside once tidied.
  fs.mkdirSync(path.join(root, 'src/deep/er'), { recursive: true });
  fs.symlinkSync('src/deep/er', path.join(root, 'down'));
  assert.equal(decide(root, edit('down/../../x.txt')).allow, false);
  fs.mkdirSync(path.join(root, '.husky/inner'));
  fs.symlinkSync('.husky/inner', path.join(root, 'plain'));
  assert.match(decide(root, edit('plain/../pre-commit')).reason!, /can decide what runs/);
  for (const name of ['src/../README.md', 'down/../new.ts', 'new/../new.ts']) assert.equal(decide(root, edit(name)).allow, true, name);
});

test('Git data, hooks and agent settings are never changed on an approval', () => {
  const { root } = worktree();
  for (const name of ['.git', '.git/hooks/pre-commit', '.GIT/config', 'vendor/lib/.git/config']) assert.match(decide(root, edit(name)).reason!, /Git's own data/, name);
  for (const name of ['.husky/pre-commit', '.githooks/x', '.claude/settings.json', '.codex/config.toml', 'opencode.json', 'pkg/.opencode/x', '.mcp.json', '.envrc', '.pre-commit-config.yaml']) {
    assert.match(decide(root, edit(name)).reason!, /can decide what runs on this computer/, name);
  }
  assert.equal(decide(root, { ...edit('.husky/pre-commit'), kind: 'read' }).allow, true, 'reading a hook changes nothing');
  assert.equal(decide(root, { ...edit('.git/config'), kind: 'read' }).allow, false);
});

test('files that hold secrets are not read on an approval', () => {
  const { root } = worktree();
  for (const name of ['.env', 'app/.env.production']) assert.match(decide(root, { ...edit(name), kind: 'read' }).reason!, /secrets/, name);
  assert.equal(decide(root, { ...edit('.env.example'), kind: 'read' }).allow, true);
});

test('a worktree under a folder with a protected name, reached by another name, is not refused for it', { skip: process.platform === 'win32' }, () => {
  const { root } = worktree();
  const inner = path.join(root, '.claude', 'tree');
  fs.mkdirSync(inner, { recursive: true });
  const alias = path.join(path.dirname(root), 'alias');
  fs.symlinkSync(inner, alias);
  assert.equal(decide(alias, edit(path.join(inner, 'a.ts'))).allow, true);
  assert.equal(decide(alias, edit(path.join(inner, '.husky/x'))).allow, false);
});

test('a request that names no path is refused', () => {
  const { root } = worktree();
  for (const call of [{ kind: 'edit' }, { kind: 'read', locations: [] }, { kind: 'edit', locations: [{ path: 7 }] }, { kind: 'delete', title: 'README.md' }]) {
    assert.deepEqual(decide(root, call), { allow: false, reason: 'it did not say which file' }, JSON.stringify(call));
  }
});

test('a request is judged by what it would do, not by what it calls itself', () => {
  const { root, outside } = worktree();
  const here = [{ path: 'README.md' }];
  // Called an edit or a read, but it runs a command.
  for (const kind of ['read', 'edit', 'other', undefined]) {
    const request = approvalRequest('edit', root, { kind, locations: here, rawInput: { command: 'npm test --token=SECRET' } });
    assert.equal(request.action, 'command');
    assert.equal(request.program, '$ npm …');
    assert.equal(decideByMode(request).allow, false);
  }
  assert.equal(approvalRequest('edit', root, { kind: 'edit', rawInput: { command: ['rm', '-rf', '/'] } }).action, 'command');
  // Called a read, but it carries a change.
  assert.equal(decide(root, { kind: 'read', locations: here, content: [{ type: 'diff', path: 'README.md' }] }, 'ask').allow, false);
  // Names one file, and its arguments name another.
  for (const rawInput of [{ filePath: path.join(outside, 'x') }, { file_path: '../x' }, { changes: [{ path: '../x' }] }, { directories: [outside] }]) {
    assert.equal(decide(root, { kind: 'edit', locations: here, rawInput }).allow, false, JSON.stringify(rawInput));
  }
  // A kind acp does not know.
  assert.match(decide(root, { kind: 'other', locations: here }).reason!, /does not know what it would do/);
  assert.equal(decide(root, { kind: 'fetch', locations: here }).allow, false);
});

test('a read-only thread refuses every change', () => {
  const { root } = worktree();
  assert.match(decide(root, edit('README.md'), 'ask').reason!, /read-only/);
  assert.equal(decide(root, { ...edit('README.md'), kind: 'read' }, 'ask').allow, true);
});
