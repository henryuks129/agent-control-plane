import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

// ---- The workflow's own steps, run against a stand-in for gh that keeps
// releases in a folder. The real gh is never reached: the stand-in comes
// first on PATH, and the steps get no token. The steps run on Linux only.

const TAG = 'v9.9.9';
const SHA = 'a'.repeat(40);
const posix = { skip: process.platform === 'win32' ? 'the steps are for a Linux runner' : false };

/** The script of a named step. */
function step(name: string): string {
  const lines = repoFile('.github/workflows/release.yml').split('\n');
  const at = lines.findIndex(line => line.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `the step "${name}" exists`);
  const run = lines.findIndex((line, index) => index > at && line.trim() === 'run: |');
  const end = lines.findIndex((line, index) => index > run && line.trim() !== '' && !line.startsWith(' '.repeat(10)));
  return lines.slice(run + 1, end < 0 ? undefined : end).map(line => line.slice(10)).join('\n');
}

const GH = `#!/bin/bash
set -eo pipefail
db="$STATE/releases.json"
filter=.; method=GET; name=; args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do case "\${args[i]}" in
  --jq) filter="\${args[i+1]}";; -X) method="\${args[i+1]}";; name=*) name="\${args[i]#name=}";;
  --title) title="\${args[i+1]}";; --target) target="\${args[i+1]}";; --dir) dir="\${args[i+1]}";; repos/*) path="\${args[i]}";;
esac; done
save() { cat >"$db.new"; mv "$db.new" "$db"; }
case "$1 $2:$method" in
  "release create:"*)
    pre=false; [[ " $* " == *" --prerelease "* ]] && pre=true
    jq --arg t "$3" --arg n "$title" --arg c "$target" --argjson p $pre '. + [{id: 7, tag_name: $t, name: $n, target_commitish: $c, draft: true, prerelease: $p}]' "$db" | save
    for file in "\${@:4}"; do [ -f "$file" ] && [[ "$file" == files/* ]] && cp "$file" "$STATE/assets/"; [ -z "$FAIL_UPLOAD" ] || exit 1; done
    [ -z "$DAMAGE" ] || printf 'XXX' >"$STATE/assets/$DAMAGE"
    [ -z "$PUBLISHED_EARLY" ] || jq 'map(.draft = false)' "$db" | save;;
  "release download:"*) mkdir -p "$dir"; cp "$STATE/assets/"* "$dir/";;
  "api "*:PATCH) jq --arg n "$name" 'map(if .id == 7 then .name = $n | .prerelease = false else . end)' "$db" | save; jq -r ".[] | select(.id == 7) | $filter" "$db";;
  "api "*:DELETE) jq --argjson id "\${path##*/}" 'map(select(.id != $id))' "$db" | save;;
  "api "*) case "$path" in
    */releases) [ -z "$LIST_DOWN" ] || exit 1; jq -r "$filter" "$db";;
    */matching-refs/*) [ -z "$TAGS_DOWN" ] || exit 1; jq -r "$filter" "$STATE/tags.json";;
    */releases/*) jq -r --argjson id "\${path##*/}" ".[] | select(.id == \\$id) | $filter" "$db";;
    */commits/*) printf '%s\\n' "$TAGGED";;
    *) exit 9;; esac;;
  *) exit 9;;
esac
`;

interface Release { id: number; tag_name: string; name: string; target_commitish: string; draft: boolean; prerelease: boolean }

function bench(releases: Release[] = [], tagged = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-release-run-'));
  const at = (...parts: string[]) => path.join(root, ...parts);
  for (const folder of ['bin', 'state/assets', 'work/files']) fs.mkdirSync(at(folder), { recursive: true });
  fs.writeFileSync(at('bin/gh'), GH, { mode: 0o755 });
  fs.writeFileSync(at('state/releases.json'), JSON.stringify(releases));
  fs.writeFileSync(at('state/tags.json'), JSON.stringify(tagged ? [{ ref: `refs/tags/${TAG}` }] : []));
  fs.writeFileSync(at('work/files/a.dmg'), 'abc');
  fs.writeFileSync(at('work/files/SHA256SUMS.txt'), 'sum');
  // As GitHub runs a step that names no shell: with -e, without pipefail.
  const run = (name: string, env: Record<string, string> = {}, cwd = at('work')) => {
    fs.writeFileSync(at('output'), '');
    const result = spawnSync('/bin/bash', ['-e', '-c', step(name)], { cwd, encoding: 'utf8', env: {
      PATH: [at('bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: root, STATE: at('state'), TAGGED: tagged,
      TAG, UNCHECKED: `NOT READY: acp ${TAG}`, GH_REPO: 'o/r', GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: SHA, GITHUB_OUTPUT: at('output'), GITHUB_STEP_SUMMARY: at('summary'), ...env } });
    return { ok: result.status === 0, said: result.stdout + result.stderr, output: fs.readFileSync(at('output'), 'utf8') };
  };
  return { run, at, releases: () => JSON.parse(fs.readFileSync(at('state/releases.json'), 'utf8')) as Release[] };
}

const MAKE = 'Make the draft, marked not ready';
const CHECK = 'Check what GitHub stored, then mark the draft ready';
const CLEAN = 'Remove a draft that did not pass';

test('a draft is marked not ready, and kept from becoming the latest release, until its stored files are checked', posix, () => {
  const { run, releases } = bench();
  const made = run(MAKE);
  assert.ok(made.ok, made.said);
  assert.match(made.output, /made=true/);
  assert.deepEqual(releases().map(({ name, draft, prerelease }) => ({ name, draft, prerelease })), [{ name: `NOT READY: acp ${TAG}`, draft: true, prerelease: true }]);
  const checked = run(CHECK);
  assert.ok(checked.ok, checked.said);
  assert.deepEqual(releases().map(({ name, draft, prerelease, target_commitish }) => ({ name, draft, prerelease, target_commitish })), [{ name: `acp ${TAG}`, draft: true, prerelease: false, target_commitish: SHA }]);
});

test('a stored file that differs, even at the same length, fails the run and its draft is removed', posix, () => {
  const { run, releases } = bench();
  assert.ok(run(MAKE, { DAMAGE: 'a.dmg' }).ok);
  assert.equal(run(CHECK).ok, false);
  assert.match(releases()[0].name, /^NOT READY/);
  assert.ok(run(CLEAN).ok);
  assert.deepEqual(releases(), []);
});

test('an upload that breaks off leaves nothing behind', posix, () => {
  const { run, releases } = bench();
  const made = run(MAKE, { FAIL_UPLOAD: '1' });
  assert.equal(made.ok, false);
  assert.match(made.output, /made=true/, 'so the clean-up step runs');
  assert.ok(run(CLEAN).ok);
  assert.deepEqual(releases(), []);
});

test('a release or draft that was there before is refused and never touched', posix, () => {
  const before: Release = { id: 3, tag_name: TAG, name: `acp ${TAG}`, target_commitish: SHA, draft: true, prerelease: false };
  const { run, releases } = bench([before]);
  const made = run(MAKE);
  assert.equal(made.ok, false);
  assert.match(made.said, /already exists/);
  assert.doesNotMatch(made.output, /made=true/, 'so the clean-up step is skipped');
  assert.ok(run(CLEAN).ok);
  assert.deepEqual(releases(), [before]);
});

test('a draft published before it was checked is reported and not deleted', posix, () => {
  const { run, releases } = bench();
  assert.ok(run(MAKE, { PUBLISHED_EARLY: '1' }).ok);
  assert.equal(run(CHECK).ok, false);
  assert.ok(run(CLEAN).ok);
  assert.equal(releases().length, 1);
  assert.equal(releases()[0].prerelease, true, 'and it is not the latest release');
});

test('a version tag on another commit stops the draft; one on this commit does not', posix, () => {
  const other = bench([], 'b'.repeat(40));
  const made = other.run(MAKE);
  assert.equal(made.ok, false);
  assert.match(made.said, /another commit/);
  assert.deepEqual(other.releases(), []);
  assert.ok(bench([], SHA).run(MAKE).ok);
});

test('a tag lookup that fails stops the draft instead of passing as "no tag"', posix, () => {
  const { run, releases } = bench([], 'b'.repeat(40));
  assert.equal(run(MAKE, { TAGS_DOWN: '1' }).ok, false);
  assert.deepEqual(releases(), []);
});

test('a draft on another commit is never marked ready, and is removed', posix, () => {
  const { run, at, releases } = bench();
  assert.ok(run(MAKE).ok);
  fs.writeFileSync(at('state/releases.json'), JSON.stringify(releases().map(release => ({ ...release, target_commitish: 'main' }))));
  assert.equal(run(CHECK).ok, false);
  assert.match(releases()[0].name, /^NOT READY/);
  assert.ok(run(CLEAN).ok);
  assert.deepEqual(releases(), []);
});

test('a version tag made on another commit while the draft is checked keeps it from being marked ready', posix, () => {
  const { run, at, releases } = bench();
  assert.ok(run(MAKE).ok);
  fs.writeFileSync(at('state/tags.json'), JSON.stringify([{ ref: `refs/tags/${TAG}` }]));
  const checked = run(CHECK, { TAGGED: 'b'.repeat(40) });
  assert.equal(checked.ok, false);
  assert.match(checked.said, /another commit/);
  assert.match(releases()[0].name, /^NOT READY/);
  assert.equal(run(CHECK, { TAGS_DOWN: '1' }).ok, false);
});

test('a clean-up that cannot see the releases says so instead of passing', posix, () => {
  const { run } = bench();
  assert.ok(run(MAKE).ok);
  assert.equal(run(CLEAN, { LIST_DOWN: '1' }).ok, false);
});

test('a Desktop run started by hand cannot cancel the builds of a release', () => {
  // In a called workflow github.workflow is the caller's name, so the two differ.
  assert.match(repoFile('.github/workflows/desktop.yml'), /^  group: \$\{\{ github\.workflow \}\}-builds-\$\{\{ github\.ref \}\}$/m);
});

test('only main itself, or a matching tag on it, is planned for release', posix, () => {
  const { run, at } = bench();
  const repo = at('repo');
  fs.mkdirSync(path.join(repo, 'desktop'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'desktop/package.json'), JSON.stringify({ version: TAG.slice(1) }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'one');
  const old = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'two', '--allow-empty');
  const main = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', main);
  git('commit', '-qm', 'not on main', '--allow-empty');
  const beyond = git('rev-parse', 'HEAD');
  const plan = (sha: string, ref: string) => run('Check the branch, the version and the tag', { GITHUB_SHA: sha, GITHUB_REF: ref, GITHUB_REF_TYPE: ref.startsWith('refs/tags/') ? 'tag' : 'branch', GITHUB_REF_NAME: ref.split('/').pop()! }, repo);

  const good = plan(main, 'refs/heads/main');
  assert.ok(good.ok, good.said);
  assert.match(good.output, /build=true/);
  // An older branch whose commit is on main is still not main.
  assert.match(plan(old, 'refs/heads/old').said, /Run it from main/);
  assert.match(plan(beyond, `refs/tags/${TAG}`).said, /Only what is on main/);
  assert.match(plan(main, 'refs/tags/v1.0.0').said, /package\.json says/);
  git('tag', TAG, old);
  assert.match(plan(main, 'refs/heads/main').said, /another commit/);
  assert.ok(plan(old, `refs/tags/${TAG}`).ok);
});
