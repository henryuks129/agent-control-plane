import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// `npm test` runs from the repository root, whether from the sources or from dist/.
const release = createRequire(path.join(process.cwd(), 'package.json'))('./.github/scripts/release-files.cjs') as {
  FILES: Array<{ artifact: string; ext: string; name: string }>;
  CHECKSUMS: string;
  collect(from: string, to: string): string[];
};
const repoFile = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8').replace(/\r\n/g, '\n');

/** The artifacts of a full run, named as electron-builder names them, version included. */
function builtArtifacts() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-release-'));
  const from = path.join(root, 'in');
  for (const { artifact, ext } of release.FILES) {
    fs.mkdirSync(path.join(from, artifact), { recursive: true });
    fs.writeFileSync(path.join(from, artifact, `acp-9.9.9-${artifact}${ext}`), `${artifact}${ext}`);
  }
  // The smoke screenshots are uploaded beside the installers and must not be released.
  fs.mkdirSync(path.join(from, 'acp-desktop-smoke-Linux-X64'));
  fs.writeFileSync(path.join(from, 'acp-desktop-smoke-Linux-X64', 'smoke.png'), 'png');
  return { from, to: path.join(root, 'out') };
}

/** One job of a workflow: from its name to the next line at the same indent. */
function job(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `the ${name} job exists`);
  const body = workflow.slice(start + 1);
  const end = body.slice(1).search(/\n {2}[a-z-]+:\n/);
  return end < 0 ? body : body.slice(0, end + 1);
}

test('every installer gets a fixed name without a version, and a checksum that matches', () => {
  const { from, to } = builtArtifacts();
  const names = release.collect(from, to);
  assert.deepEqual([...names].sort(), [
    'acp-linux-arm64.AppImage', 'acp-linux-arm64.deb', 'acp-linux-x64.AppImage', 'acp-linux-x64.deb',
    'acp-mac-apple-silicon.dmg', 'acp-mac-apple-silicon.zip', 'acp-mac-intel.dmg', 'acp-mac-intel.zip',
    'acp-windows-arm64.exe', 'acp-windows-x64.exe',
  ]);
  assert.deepEqual(fs.readdirSync(to).sort(), [...names, release.CHECKSUMS].sort());
  assert.equal(fs.readFileSync(path.join(to, 'acp-mac-intel.dmg'), 'utf8'), 'acp-desktop-macOS-X64.dmg');
  assert.equal(fs.readFileSync(path.join(to, 'acp-mac-apple-silicon.dmg'), 'utf8'), 'acp-desktop-macOS-ARM64.dmg');
  const lines = fs.readFileSync(path.join(to, release.CHECKSUMS), 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, names.length);
  for (const line of lines) {
    const [, hash, name] = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line) ?? [];
    assert.equal(hash, createHash('sha256').update(fs.readFileSync(path.join(to, name))).digest('hex'), name);
  }
});

test('a missing or doubled installer stops the release', () => {
  const missing = builtArtifacts();
  fs.rmSync(path.join(missing.from, 'acp-desktop-Windows-ARM64'), { recursive: true });
  assert.throws(() => release.collect(missing.from, missing.to), /acp-windows-arm64\.exe.*found 0/);
  const doubled = builtArtifacts();
  fs.writeFileSync(path.join(doubled.from, 'acp-desktop-macOS-X64', 'other.dmg'), 'x');
  assert.throws(() => release.collect(doubled.from, doubled.to), /acp-mac-intel\.dmg.*found 2/);
});

test('the release shares the desktop builds, and only its last job may write', () => {
  const workflow = repoFile('.github/workflows/release.yml');
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.equal(workflow.match(/: write\b/g)?.length, 1, 'one write permission in the whole workflow');
  assert.match(job(workflow, 'draft'), /permissions:\n {6}contents: write/);
  assert.match(job(workflow, 'build'), /uses: \.\/\.github\/workflows\/desktop\.yml/);
  assert.match(job(workflow, 'draft'), /needs: \[plan, build\]/);
  assert.doesNotMatch(workflow, /always\(\)|continue-on-error|secrets: inherit/);
  // The job that can write runs nothing from the repository.
  assert.doesNotMatch(job(workflow, 'draft'), /actions\/checkout|npm|node /);
});

test('the release is started by a version tag or by hand, never by a pull request, and stays a draft', () => {
  const workflow = repoFile('.github/workflows/release.yml');
  const triggers = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:\n'));
  assert.match(triggers, /tags: \['v\*'\]/);
  assert.match(triggers, /workflow_dispatch:/);
  assert.doesNotMatch(triggers, /pull_request|schedule|branches/);
  const create = /gh release create[^\n]*(?:\\\n[^\n]*)*/.exec(workflow)?.[0] ?? '';
  assert.match(create, /--draft/);
  assert.doesNotMatch(workflow, /--draft=false|gh release (?:edit|delete)/);
  // A draft that lost a file on the way must fail the run, not wait to be published.
  assert.match(job(workflow, 'draft'), /gh release view "\$TAG" --json assets/);
});

test('every action in the desktop and release workflows is pinned to a commit', () => {
  for (const file of ['desktop.yml', 'release.yml']) {
    const uses = [...repoFile(`.github/workflows/${file}`).matchAll(/uses: (\S+)/g)].map(match => match[1]);
    assert.ok(uses.length);
    for (const action of uses) if (!action.startsWith('./')) assert.match(action, /@[0-9a-f]{40}$/, action);
  }
});

test('pull requests gather the release files too, after every build passed, with read access only', () => {
  const workflow = repoFile('.github/workflows/desktop.yml');
  assert.match(workflow, /\n {2}workflow_call:/);
  assert.doesNotMatch(workflow, /: write\b/);
  assert.match(job(workflow, 'release-files'), /needs: build\n/);
  // A Mac app whose signature is broken is called "damaged" once downloaded, with no way to open it.
  assert.match(job(workflow, 'build'), /codesign --verify --deep --strict/);
});

test('the guide names every released file, and its first-open steps never switch off protection for the whole computer', () => {
  const guide = repoFile('docs/guides/desktop.md').replace(/\s+/g, ' ');
  for (const { name } of release.FILES) if (!name.endsWith('.zip')) assert.ok(guide.includes(name), name);
  assert.ok(guide.includes(release.CHECKSUMS));
  for (const words of [/not signed/, /Privacy & Security/, /Open Anyway/, /Run anyway/, /Smart App Control/, /US\$99 a year/]) assert.match(guide, words);
  assert.doesNotMatch(guide, /spctl|master-disable|--no-sandbox|apparmor_restrict|xattr|right-click|Control-click and/i);
});
