// Brings what the person picked into the project:
//
//   skills and commands  ->  .acp/skills/<name>/      (copied, or linked)
//   MCP servers          ->  .acp/mcp.json            (names only, no secret values)
//   a plugin's MCP servers, subagents and hooks -> this computer only (see plugins.ts)
//   a record of both     ->  .acp/imported.json and a block in .acp/knowledge.md
//
// The project, not a per-user folder, is the destination because that is
// where ACP's memory already lives and is reviewed: `.acp/skills/` is read by
// `loadProjectSkills`, attached to every task's worktree, and committed to
// Git like the rest of `.acp/`, so every agent and every person on the
// project sees the same skills.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findSecrets } from '../memory/agents-file.js';
import { serverForImport, type CleanServer } from './mcp.js';
import { importPluginPart, loadPluginRecord, readPluginRecord, savePluginRecord } from './plugins.js';
import { frontMatter, type FoundItem, type Scan } from './scan.js';
import { addIgnoreLine, CREDENTIAL_FILE, IMPORT_RECORD, removeIgnoreLines } from './files.js';

export type Mode = 'copy' | 'link';

export interface ImportReport {
  imported: string[];
  /** Items not imported, each with the reason. */
  refused: string[];
  /** What the person should know about what was imported. */
  notes: string[];
}

interface Record {
  /** `linkedTo` is the real path a `--link` import points at; a link that no longer matches it is not used. */
  /** `excluded` is the line ACP itself added to Git's ignore list for a link, so it removes only that line. */
  skills: { [name: string]: { id: string; from: string; summary: string; mode: Mode; licence: string; linkedTo?: string; excluded?: string } };
}

const RECORD = IMPORT_RECORD;
const MCP_FILE = '.acp/mcp.json';
const BLOCK_START = '<!-- acp:imported -->';
const BLOCK_END = '<!-- /acp:imported -->';

const SKIPPED_FOLDER = new Set(['.git', 'node_modules']);
const SCRIPT = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|ps1|bat|cmd|exe)$/i;
const LICENCE = /^(?:licen[cs]e|copying)(?:\.[a-z]+)?$/i;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Turns what the person typed into the items they mean. */
export function planImport(scan: Scan, picks: string[]): { picked: FoundItem[]; problems: string[] } {
  const picked: FoundItem[] = [];
  const problems: string[] = [];
  for (const pick of picks) {
    const exact = scan.items.find(item => item.id === pick);
    const named = exact ? [exact] : scan.items.filter(item => item.name === pick);
    if (named.length === 0) problems.push(`Nothing called "${pick}" was found. Run acp import to see what there is.`);
    else if (named.length > 1) problems.push(`"${pick}" is in more than one place. Pick one: ${named.map(item => item.id).join(', ')}`);
    else if (!picked.includes(named[0])) picked.push(named[0]);
  }
  return { picked, problems };
}

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function loadRecord(root: string): Record {
  const record = readJson<Partial<Record>>(path.join(root, RECORD), {});
  return { skills: record.skills ?? {} };
}

export function loadMcp(root: string): { [name: string]: CleanServer } {
  return readJson<{ servers?: { [name: string]: CleanServer } }>(path.join(root, MCP_FILE), {}).servers ?? {};
}

/**
 * Every MCP server the project can use on this computer: the shared ones in
 * `.acp/mcp.json`, and those imported from plugins installed here.
 */
export function loadAllMcp(root: string): { [name: string]: CleanServer } {
  return { ...loadPluginRecord(root).servers, ...loadMcp(root) };
}

// `skipped` and `links` collect what a copy leaves out, so link mode, which
// cannot leave anything out, can refuse when either is not empty.
function filesIn(dir: string, links: string[], skipped: string[], base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    // Only the plain file the Mac Finder writes is harmless. A folder or link
    // with that name goes through the same checks as anything else.
    if (entry.name === '.DS_Store' && entry.isFile()) return [];
    if (SKIPPED_FOLDER.has(entry.name)) { skipped.push(path.relative(base, full)); return []; }
    if (entry.isSymbolicLink()) { links.push(path.relative(base, full)); return []; }
    if (entry.isDirectory()) return filesIn(full, links, skipped, base);
    return entry.isFile() ? [path.relative(base, full)] : [];
  });
}

function looksLikeText(buffer: Buffer): boolean {
  return !buffer.subarray(0, 8000).includes(0);
}

// Skills are instructions and small helpers. The checked bytes are held in
// memory until they are written, so a folder far past this is refused.
const MAX_SKILL_BYTES = 32 * 1024 * 1024;

/** A kept file: the bytes that were checked, and its permission bits. */
export interface SkillFile { bytes: Buffer; mode: number }

/**
 * Reads a file, but never more than `budget` bytes: undefined when it holds
 * more. The limit is checked against what is read, so a file that grows
 * after it was listed cannot get past it. The mode comes from the same open
 * file.
 */
export function readWithin(file: string, budget: number): SkillFile | undefined {
  const fd = fs.openSync(file, 'r');
  try {
    const mode = fs.fstatSync(fd).mode & 0o777;
    // Read in chunks, so a small file costs little; one byte past the budget
    // shows the file is over it.
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, budget + 1 - size));
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      chunks.push(chunk.subarray(0, read));
      size += read;
      if (size > budget) return undefined;
    }
    return { bytes: Buffer.concat(chunks, size), mode };
  } finally { fs.closeSync(fd); }
}

/** What a skill folder holds, and whether it can come in. */
function inspectSkill(dir: string): { keep: string[]; left: string[]; links: string[]; skipped: string[]; scripts: string[]; contents: Map<string, SkillFile>; secret?: string } {
  const keep: string[] = [];
  const contents = new Map<string, SkillFile>();
  let total = 0;
  const left: string[] = [];
  const links: string[] = [];
  const skipped: string[] = [];
  const scripts: string[] = [];
  for (const file of filesIn(dir, links, skipped)) {
    if (CREDENTIAL_FILE.test(path.basename(file))) { left.push(file); continue; }
    // A size is checked before anything is held, then the read itself is bounded.
    if (total + fs.statSync(path.join(dir, file)).size > MAX_SKILL_BYTES) return { keep, left, links, skipped, scripts, contents, secret: 'the skill is larger than 32 MB' };
    const read = readWithin(path.join(dir, file), MAX_SKILL_BYTES - total);
    if (!read) return { keep, left, links, skipped, scripts, contents, secret: 'the skill is larger than 32 MB' };
    total += read.bytes.length;
    const buffer = read.bytes;
    if (looksLikeText(buffer)) {
      const kinds = findSecrets(buffer.toString('utf8'));
      if (kinds.length) return { keep, left, links, skipped, scripts, contents, secret: `${file} looks like it contains a secret (${kinds.join(', ')})` };
    }
    if (SCRIPT.test(file) || file.split(path.sep)[0] === 'scripts') scripts.push(file);
    keep.push(file);
    contents.set(file, read);
  }
  return { keep, left, links, skipped, scripts, contents };
}

/**
 * The files of a linked skill that may reach a worktree, the same ones a
 * copy-mode import keeps, with the bytes that were checked: the copy is made
 * from these, so a change to the source after the check cannot slip in.
 * Undefined when a file now looks like a secret.
 */
export function readLinkedSkill(dir: string): Map<string, SkillFile> | undefined {
  return checkSkill(dir).files;
}

/** As `readLinkedSkill`, with the reason when the skill cannot be copied. */
export function checkSkill(dir: string): { files?: Map<string, SkillFile>; problem?: string } {
  const check = inspectSkill(dir);
  return check.secret ? { problem: check.secret } : { files: check.contents };
}

/** Writes a checked file with its own permission bits, so scripts still run. */
export function writeSkillFile(target: string, file: SkillFile) {
  fs.writeFileSync(target, file.bytes);
  // The mode given on creation is narrowed by the umask; chmod sets it as it was.
  fs.chmodSync(target, file.mode);
}

function licenceOf(dir: string, files: string[], licenceDir?: string): { name: string; copyFrom?: string } {
  const own = files.find(file => LICENCE.test(path.basename(file)) && !file.includes(path.sep));
  if (own) return { name: own };
  if (licenceDir) {
    const plugin = fs.readdirSync(licenceDir).find(file => LICENCE.test(file));
    if (plugin) return { name: `${plugin} (from the plugin)`, copyFrom: path.join(licenceDir, plugin) };
  }
  const declared = frontMatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).field('license');
  return { name: declared ? `${declared} (stated in SKILL.md)` : '' };
}

interface GitDirs { own: string; common: string; exclude: string }

/**
 * Where this checkout keeps Git's data, or null outside Git, where there is
 * nothing to keep a link out of. Any other Git failure is thrown, so a link is
 * never published believing it is ignored when it is not.
 */
function gitDirs(root: string): GitDirs | null {
  let out: string;
  try {
    out = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: unknown };
    if (failure.code === 'ENOENT' || /not a git repository/i.test(String(failure.stderr ?? ''))) return null;
    throw error;
  }
  const [own, common] = out.trim().split(/\r?\n/).map(line => path.resolve(root, line));
  // `info/exclude` is Git's ignore list that is never committed. Linked
  // worktrees share it, which is why each line records who needs it.
  return { own, common, exclude: path.join(common, 'info', 'exclude') };
}

/** Adds a line to Git's own ignore list. Returns whether it was added (so a failure can take it back). */
function excludeFromGit(git: GitDirs, line: string): boolean {
  return addIgnoreLine(git.exclude, line);
}

function unexclude(git: GitDirs, lines: string[]) {
  removeIgnoreLines(git.exclude, lines);
}

// Each worktree records, in its own Git folder, the ignore lines its links
// need. A line is taken out only when no worktree records it any more.
const ownershipFile = (gitDir: string) => path.join(gitDir, 'acp-import-exclusions.json');
// A claim file that is missing means no claims. One that cannot be read or
// parsed is an error: treating it as empty could remove a rule another
// checkout's link still needs.
function ownedLines(gitDir: string): { [name: string]: string } {
  let text: string;
  try { text = fs.readFileSync(ownershipFile(gitDir), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error(`${ownershipFile(gitDir)} is not valid JSON, so ACP cannot tell which links still need their Git rules`); }
  if (typeof data !== 'object' || data === null || Array.isArray(data) || Object.values(data).some(value => typeof value !== 'string')) throw new Error(`${ownershipFile(gitDir)} does not hold ACP's claims`);
  return data as { [name: string]: string };
}

function setOwned(git: GitDirs, name: string, line?: string) {
  const lines = ownedLines(git.own);
  if (line) lines[name] = line; else delete lines[name];
  const file = ownershipFile(git.own);
  const staged = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(staged, JSON.stringify(lines), { flag: 'wx' }); fs.renameSync(staged, file); } finally { fs.rmSync(staged, { force: true }); }
}

/** The other checkouts whose links still need `line`, by their folders. */
function claimants(git: GitDirs, name: string, line: string): string[] {
  const dirs = [git.common];
  // No `worktrees` folder means no linked worktrees; any other failure to
  // list them is thrown, so no checkout's claim goes unseen.
  try { for (const entry of fs.readdirSync(path.join(git.common, 'worktrees'))) dirs.push(path.join(git.common, 'worktrees', entry)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return dirs.filter(dir => dir !== git.own)
    .filter(dir => { const lines = ownedLines(dir); return Object.hasOwn(lines, name) && lines[name] === line; })
    .map(dir => {
      // A linked worktree's Git folder names its checkout in `gitdir`; the
      // main checkout is the folder that holds the common Git folder.
      if (dir === git.common) return path.dirname(dir);
      try { return path.dirname(fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').trim()); } catch { return dir; }
    });
}

function ownedElsewhere(git: GitDirs, name: string, line: string): boolean {
  return claimants(git, name, line).length > 0;
}

/**
 * Whether Git, with every rule it reads, ignores `file`. Plain `check-ignore`
 * (not `-v`) is asked, because `-v` also reports a `!` rule that makes the
 * file visible. Any answer other than yes or no is thrown.
 */
function gitIgnores(root: string, file: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', file], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

// One Git lookup for a whole import, made when it takes the repository lock.
// Every step that changes Git's ignore list uses it, so none runs without the
// lock; a lookup that failed refuses those steps.
let importGit: { git: GitDirs | null } | { error: unknown } | undefined;

function gitForImport(root: string): GitDirs | null {
  if (!importGit) return gitDirs(root);
  if ('error' in importGit) throw importGit.error;
  return importGit.git;
}

function removeOwnedLink(root: string, name: string) {
  const git = gitForImport(root);
  if (!git) return;
  const line = '/.acp/skills/' + name;
  const lines = ownedLines(git.own);
  if (!Object.hasOwn(lines, name) || lines[name] !== line) return;
  // Another worktree's link still needs the line, so only this claim goes.
  const shared = ownedElsewhere(git, name, line);
  if (!shared) unexclude(git, [line]);
  try { setOwned(git, name); } catch (error) { if (!shared) excludeFromGit(git, line); throw error; }
}

/**
 * One import at a time in a project. It covers everything an import changes
 * together: the skill folders, Git's ignore list, `.acp/imported.json`,
 * `.acp/mcp.json` and `.acp/knowledge.md`, so one import can never undo or
 * overwrite another's.
 *
 * The lock is created whole: the process id is written to a file of this
 * import's own, which is then hard-linked to the lock's name. Linking fails if
 * the name exists, so no import ever sees a lock without its id. A lock left
 * behind is never taken over automatically: two imports could both judge it
 * stale and both proceed. The person removes it after stopping every import.
 * Release removes the lock only while it is still this import's own file.
 */
function lockImports(root: string): () => void {
  const dir = path.join(root, '.acp');
  fs.mkdirSync(dir, { recursive: true });
  return takeLock(path.join(dir, '.import.lock'), '.acp/.import.lock');
}

/**
 * Linked worktrees share Git's ignore list and see each other's claims on its
 * lines, so imports in any checkout of one repository also take this lock, in
 * the Git folder they all share. Every change to a shared line, its claims and
 * any rollback of them happens while it is held.
 */
function lockRepository(git: GitDirs): () => void {
  const file = path.join(git.common, 'acp-import.lock');
  return takeLock(file, file);
}

/** Another import holds a lock ACP needs. */
export class LockBusy extends Error {}

/**
 * The repository lock, for any other writer of Git's ignore list (a turn's
 * attachments), so it never replaces the list while an import is changing
 * it. Null outside Git. Throws `LockBusy` while an import holds it.
 */
export function lockGitRepository(root: string): (() => void) | null {
  const git = gitDirs(root);
  return git ? lockRepository(git) : null;
}

/**
 * Runs `run` holding the same locks an import takes, for anything else that
 * changes what an import writes: turning a plugin hook on or off. Throws
 * `LockBusy` while another import or hook change holds them.
 */
export function withImportLocks<T>(root: string, run: () => T): T {
  const releases: Array<() => void> = [];
  try {
    releases.push(lockImports(root));
    const git = gitDirs(root);
    if (git) releases.push(lockRepository(git));
    return run();
  } finally {
    for (const release of releases.reverse()) release();
  }
}

function takeLock(file: string, shown: string): () => void {
  const mine = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(mine, `${process.pid}\n`);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.linkSync(mine, file);
        const ino = fs.statSync(mine).ino;
        return () => {
          try { if (fs.statSync(file).ino === ino) fs.rmSync(file, { force: true }); } catch { /* already gone */ }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw error;
        throw new LockBusy(`another import may be running: a lock already exists. After stopping all ACP import processes, remove ${shown} explicitly and retry.`);
      }
    }
  } finally {
    // Once the lock is taken its release must reach the caller, so a scratch
    // file that cannot be removed is left behind rather than lose the lock.
    try { fs.rmSync(mine, { force: true }); } catch { /* a stray scratch file only */ }
  }
}

function saveRecord(root: string, record: Record) {
  fs.mkdirSync(path.join(root, '.acp'), { recursive: true });
  const file=path.join(root,RECORD);const staged=file+'.'+process.pid+'.'+Math.random().toString(36).slice(2)+'.tmp';
  try{fs.writeFileSync(staged,`${JSON.stringify(record,null,2)}\n`,{flag:'wx'});fs.renameSync(staged,file)}finally{fs.rmSync(staged,{force:true})}
}

/**
 * Puts a new skill folder in place as one step that either happens whole or
 * not at all:
 *   1. the new folder is built in a staging folder of this import's own;
 *   2. the record naming it is saved, so a folder in place is never one ACP
 *      does not know it owns, even if the process is stopped;
 *   3. the earlier folder is moved aside and the new one moved in;
 *   4. `commit` makes any other change that belongs with it (Git's ignore list).
 * If any step fails, the earlier folder and the earlier record are put back.
 */
function install(root: string, name: string, notes: string[], record: Record, entry: Record['skills'][string], build: (staged: string) => void, commit: () => void = () => {}) {
  const parent = path.join(root, '.acp/skills');
  const dest = path.join(parent, name);
  fs.mkdirSync(parent, { recursive: true });
  // A unique folder per import, so cleanup only ever removes this import's own files.
  const work = fs.mkdtempSync(path.join(parent, `.${name}.importing-`));
  // Hidden from Git before anything is staged in it, a link included.
  fs.writeFileSync(path.join(work, '.gitignore'), '*\n');
  const earlier = Object.hasOwn(record.skills, name) ? record.skills[name] : undefined;
  let keepWork = false;
  let published = false;
  try {
    const staged = path.join(work, 'new');
    build(staged);
    record.skills[name] = entry;
    saveRecord(root, record);
    published = true;
    const previous = path.join(work, 'previous');
    let moved = false;
    let placed = false;
    try {
      try { fs.lstatSync(dest); fs.renameSync(dest, previous); moved = true; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      fs.renameSync(staged, dest);
      placed = true;
      commit();
    } catch (error) {
      try {
        if (placed) fs.renameSync(dest, path.join(work, 'failed'));
        if (moved) fs.renameSync(previous, dest);
      } catch {
        // Keep the earlier folder rather than lose it, and say where it is.
        keepWork = true;
        throw new Error(`${error instanceof Error ? error.message : error}; the earlier copy is kept in ${work}`);
      }
      throw error;
    }
    try{fs.rmSync(work,{recursive:true,force:true})}catch(error){notes.push(`${name}: installed successfully; staging cleanup remains at ${work}: ${error instanceof Error?error.message:error}`)}
  } catch (error) {
    if (earlier) record.skills[name] = earlier; else delete record.skills[name];
    let recordProblem = '';
    if (published) {
      try { saveRecord(root, record); } catch (undo) {
        recordProblem = `; also ${RECORD} could not be put back (${undo instanceof Error ? undo.message : undo}), so it may not match .acp/skills/${name}: import ${name} again to repair it`;
      }
    }
    if (!keepWork) fs.rmSync(work, { recursive: true, force: true });
    if (recordProblem) throw new Error(`${error instanceof Error ? error.message : error}${recordProblem}`);
    throw error;
  }
}

function importSkill(item: FoundItem, root: string, mode: Mode, record: Record, report: ImportReport) {
  const source = item.path!;
  const check = inspectSkill(source);
  if (check.secret) {
    report.refused.push(`${item.id}: ${check.secret}. Not imported; remove it from the skill and try again.`);
    return;
  }
  // Without a real SKILL.md the folder is not a skill, in either mode: a copy
  // would leave the link behind, and a link would point anywhere.
  if (!check.keep.includes('SKILL.md')) {
    report.refused.push(`${item.id}: ${check.links.includes('SKILL.md') ? 'SKILL.md is a link' : 'there is no SKILL.md file'}, so it is not a skill ACP can import. Make SKILL.md a regular file in the skill folder and try again.`);
    return;
  }
  // A link shows the whole folder, so it cannot leave anything behind. A
  // skill with files a copy would skip has to be copied instead.
  const hidden = [...check.left, ...check.links, ...check.skipped];
  if (mode === 'link' && hidden.length) {
    report.refused.push(`${item.id}: holds ${hidden.join(', ')}, which a link would show to agents. Not linked; import it without --link to copy it and leave those behind.`);
    return;
  }
  const licence = licenceOf(source, check.keep, item.licenceDir);
  const earlier = Object.hasOwn(record.skills, item.name) ? record.skills[item.name] : undefined;
  const entry: Record['skills'][string] = { id: item.id, from: item.from, summary: item.summary, mode, licence: licence.name || 'none found' };

  if (mode === 'link') {
    entry.linkedTo = fs.realpathSync(source);
    // Git must ignore a link before it exists, so it can never be committed.
    // No trailing slash: Git sees a link as a file, and `name/` matches
    // folders only. ACP records the line only when it added it, so it never
    // later removes a line someone else keeps there.
    const line = `/.acp/skills/${item.name}`;
    const git = gitForImport(root);
    // Every claim is read before Git's list changes, so a claim file that
    // cannot be read stops the import with nothing to take back.
    const mine = git ? ownedLines(git.own)[item.name] === line : false;
    const elsewhere = git && !mine ? ownedElsewhere(git, item.name, line) : false;
    const added = git ? excludeFromGit(git, line) : false;
    // A line another worktree's link already needs is shared: this worktree
    // records it too, so neither removes it while the other still needs it.
    const claim = git ? added || (!mine && elsewhere) : false;
    if (added || mine || claim) entry.excluded = line;
    let claimed = false;
    try {
      if (git && claim) { setOwned(git, item.name, line); claimed = true; }
      install(root, item.name, report.notes, record, entry, staged => {
        // `junction` lets Windows link a folder without administrator rights; other systems ignore it.
        fs.symlinkSync(source, staged, 'junction');
      }, () => {
        // A rule in the repository (a `!` line in .gitignore, say) outranks
        // Git's own list. What counts is whether Git ignores the link now.
        if (git && !gitIgnores(root, `.acp/skills/${item.name}`)) {
          throw new Error(`Git would still list .acp/skills/${item.name}: a rule in the repository includes it again, so the link was taken back`);
        }
      });
    } catch (error) {
      // The earlier folder is back in place; it must not be newly hidden from
      // Git. Each step is undone on its own, so one failing never keeps the
      // other, and the first error is the one reported.
      const problems: string[] = [];
      if (git && claimed) { try { setOwned(git, item.name); } catch (undo) { problems.push(`its claim could not be taken back (${undo instanceof Error ? undo.message : undo})`); } }
      if (git && added) { try { unexclude(git, [line]); } catch (undo) { problems.push(`${line} could not be taken out of ${git.exclude} (${undo instanceof Error ? undo.message : undo})`); } }
      if (problems.length) throw new Error(`${error instanceof Error ? error.message : error}; also ${problems.join('; ')}`);
      throw error;
    }
    report.notes.push(`${item.name}: linked to ${source}. It works on this computer only and is kept out of Git.`);
  } else {
    install(root, item.name, report.notes, record, entry, staged => {
      for (const file of check.keep) {
        fs.mkdirSync(path.dirname(path.join(staged, file)), { recursive: true });
        writeSkillFile(path.join(staged,file),check.contents.get(file)!);
      }
      if (licence.copyFrom) fs.copyFileSync(licence.copyFrom, path.join(staged, path.basename(licence.copyFrom)));
    }, () => {
      // A copy replacing a link belongs in Git again, but only the line ACP
      // added for that link is taken out. If that fails, the link comes back.
      if (earlier?.mode === 'link') removeOwnedLink(root,item.name);
    });
  }
  if (check.left.length) report.notes.push(`${item.name}: left behind ${check.left.join(', ')}, because files like these hold credentials.`);
  if (check.skipped.length) report.notes.push(`${item.name}: left behind ${check.skipped.join(', ')}.`);
  if (check.links.length) report.notes.push(`${item.name}: left behind the links ${check.links.join(', ')}, because a link can point anywhere on this computer.`);
  if (check.scripts.length) report.notes.push(`${item.name}: includes scripts (${check.scripts.join(', ')}). An agent that follows this skill may run them, so read them before committing.`);
  if (!licence.name) report.notes.push(`${item.name}: no licence found. Check you may share it before committing .acp/skills/${item.name}.`);
  if (mode === 'copy') noteIgnoredCopy(root, item.name, report.notes);
  report.imported.push(item.id);
}

/**
 * A copy is meant to be committed. If Git still ignores it, the person is
 * told why. A rule another checkout's link still needs is ACP's own, and ACP
 * removes it once no checkout links the skill. Any other rule ACP cannot show
 * it added (an older build's line, or the person's own) is named, never
 * removed. The copy is already in place, so a failed check only says so.
 */
function noteIgnoredCopy(root: string, name: string, notes: string[]) {
  const file = `.acp/skills/${name}/SKILL.md`;
  try {
    const git = gitForImport(root);
    if (!git || !gitIgnores(root, file)) return;
    const line = `/.acp/skills/${name}`;
    const others = claimants(git, name, line);
    const match = /^(.*):(\d+):(.*)\t/.exec(execFileSync('git', ['check-ignore', '-v', file], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    if (match?.[3] === line && others.length) {
      notes.push(`${name}: Git still ignores it because the checkout at ${others.join(', ')} still links this skill, and Git's ignore list is shared by every checkout. ACP removes that rule once no checkout links ${name}: import it there without --link too.`);
      return;
    }
    if (!match) return;
    notes.push(`${name}: Git still ignores it because of \`${match[3]}\` in ${match[1]} (line ${match[2]}). ACP did not add that rule, so it was left in place; remove it to commit this skill.`);
  } catch (error) {
    notes.push(`${name}: ACP could not check whether Git ignores it (${error instanceof Error ? error.message.split('\n')[0] : error}). Run git check-ignore -v ${file} to see.`);
  }
}

function importCommand(item: FoundItem, root: string, record: Record, report: ImportReport) {
  const text = fs.readFileSync(item.path!, 'utf8');
  const kinds = findSecrets(text);
  if (kinds.length) {
    report.refused.push(`${item.id}: looks like it contains a secret (${kinds.join(', ')}). Not imported.`);
    return;
  }
  const meta = frontMatter(text);
  // Only the name and description carry over. The other fields (allowed
  // tools, model, agent) mean something to one agent only.
  const description = (meta.field('description') || item.summary || `The ${item.name} command.`).replace(/\n/g, ' ');
  const earlier = Object.hasOwn(record.skills, item.name) ? record.skills[item.name] : undefined;
  install(root, item.name, report.notes, record, { id: item.id, from: item.from, summary: description, mode: 'copy', licence: 'your own command' }, staged => {
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, 'SKILL.md'), `---\nname: ${item.name}\ndescription: ${description}\n---\n\n${meta.body.replace(/^\s+/, '')}`);
  }, () => {
    if (earlier?.mode === 'link') removeOwnedLink(root,item.name);
  });
  if (/\$(?:ARGUMENTS|\d)/.test(meta.body)) report.notes.push(`${item.name}: uses $ARGUMENTS or $1-style placeholders. An agent that does not fill them in reads them as text.`);
  noteIgnoredCopy(root, item.name, report.notes);
  report.imported.push(item.id);
}

function importServer(item: FoundItem, servers: { [name: string]: CleanServer }, fromPlugins: { [name: string]: CleanServer }, report: ImportReport) {
  // These names would change the object that holds the servers, not add one.
  if (['__proto__', 'constructor', 'prototype'].includes(item.name)) {
    report.refused.push(`${item.id}: ${item.name} cannot be used as a server name.`);
    return;
  }
  // One name means one server: a plugin's server with this name was imported on this computer.
  if (Object.hasOwn(fromPlugins, item.name)) {
    report.refused.push(`${item.id}: a server called ${item.name} was already imported from a plugin (${fromPlugins[item.name].from}).`);
    return;
  }
  const existing = Object.hasOwn(servers, item.name) ? servers[item.name] : undefined;
  if (existing && existing.from !== item.from) {
    report.refused.push(`${item.id}: .acp/mcp.json already has a server called ${item.name} (from ${existing.from}). Remove it there first to replace it.`);
    return;
  }
  const { server, refused, notes } = serverForImport(item.server!, item.from, item.name);
  if (!server) { report.refused.push(`${item.id}: ${refused}`); return; }
  servers[item.name] = server;
  report.notes.push(...notes);
  report.imported.push(item.id);
}

/** The text of the knowledge.md block, from what is on disk now. */
function knowledgeBlock(record: Record, servers: { [name: string]: CleanServer }): string {
  const skills = Object.entries(record.skills).sort(([a], [b]) => a.localeCompare(b));
  const mcp = Object.entries(servers).sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    '## Imported skills and MCP servers',
    '',
    BLOCK_START,
    'Brought in with `acp import`. Skills are folders in `.acp/skills/` with a SKILL.md; read one before work it applies to. MCP servers are in `.acp/mcp.json` with secret values removed.',
    '',
  ];
  if (skills.length) lines.push('Skills:', ...skills.map(([name, skill]) => `- ${name}: ${skill.summary} (from ${skill.from.replace(/ \(.*\)$/, '')})`), '');
  if (mcp.length) {
    lines.push('MCP servers:', ...mcp.map(([name, server]) => {
      const how = server.url ?? [server.command, ...(server.args ?? [])].join(' ');
      const needs = [...(server.env ?? []), ...(server.tokenEnv ? [server.tokenEnv] : [])];
      return `- ${name}: ${server.transport} \`${how}\`${needs.length ? `; needs ${needs.join(', ')}` : ''} (from ${server.from.replace(/ \(.*\)$/, '')})`;
    }), '');
  }
  lines.push(BLOCK_END);
  return lines.join('\n');
}

function writeKnowledge(root: string, block: string, report: ImportReport) {
  const kinds = findSecrets(block);
  if (kinds.length) {
    report.refused.push(`.acp/knowledge.md was not updated: the record looks like it contains a secret (${kinds.join(', ')}).`);
    return;
  }
  const file = path.join(root, '.acp/knowledge.md');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# Project knowledge\n';
  const start = existing.indexOf(BLOCK_START);
  const end = existing.indexOf(BLOCK_END);
  let text: string;
  if (start >= 0 && end > start) {
    // Replace from the heading just before the block, so it is not repeated.
    const heading = existing.lastIndexOf('## Imported skills and MCP servers', start);
    const from = heading >= 0 ? heading : start;
    text = existing.slice(0, from) + block + existing.slice(end + BLOCK_END.length);
  } else {
    text = `${existing}${existing.endsWith('\n') ? '' : '\n'}\n${block}\n`;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Imports the picked items. Call only after the person has confirmed. */
export function importItems(scan: Scan, picks: string[], options: { root: string; mode: Mode }): ImportReport {
  const report: ImportReport = { imported: [], refused: [], notes: [] };
  const { picked, problems } = planImport(scan, picks);
  report.refused.push(...problems);
  const root = options.root;
  if (picked.length === 0) return report;
  const releases: Array<() => void> = [];
  try {
    releases.push(lockImports(root));
    // A Git lookup that fails here fails again at every step that would change
    // Git's ignore list, and that step refuses; a copy needs neither.
    try { importGit = { git: gitDirs(root) }; } catch (error) { importGit = { error }; }
    if ('git' in importGit && importGit.git) releases.push(lockRepository(importGit.git));
  } catch (error) {
    importGit = undefined;
    for (const release of releases.reverse()) release();
    report.refused.push(`Nothing was imported: ${error instanceof Error ? error.message : error}`);
    return report;
  }
  try {
    importLocked(picked, root, options.mode, report);
  } finally {
    importGit = undefined;
    for (const release of releases.reverse()) release();
  }
  return report;
}

function importLocked(picked: FoundItem[], root: string, mode: Mode, report: ImportReport) {
  // Read inside the lock, so this import starts from what the last one saved.
  const record = loadRecord(root);
  const servers = loadMcp(root);
  // Plugin parts are recorded apart, on this computer only, so importing one
  // leaves what the project commits unchanged.
  const pluginRead = readPluginRecord(root);
  const plugins = pluginRead.record ?? loadPluginRecord(root);
  const pluginIds: string[] = [];

  for (const item of picked) {
    if (item.kind === 'mcp' && !item.plugin) { importServer(item, servers, plugins.servers, report); continue; }
    if (item.kind !== 'mcp' && !SAFE_NAME.test(item.name)) {
      report.refused.push(`${item.id}: the name cannot be used as a folder name.`);
      continue;
    }
    if (item.plugin) {
      if (pluginRead.problem) { report.refused.push(`${item.id}: ${pluginRead.problem}.`); continue; }
      try {
        if (importPluginPart(item, root, plugins, servers, report)) pluginIds.push(item.id);
      } catch (error) {
        report.refused.push(`${item.id}: could not be imported (${error instanceof Error ? error.message : error}).`);
      }
      continue;
    }
    const dest = path.join(root, '.acp/skills', item.name);
    // A skill the project already keeps under this name is the project's own;
    // only a copy ACP made earlier may be replaced.
    if (fs.existsSync(dest) && !record.skills[item.name]) {
      report.refused.push(`${item.id}: .acp/skills/${item.name} already exists and was not imported by ACP. It was left as it is.`);
      continue;
    }
    // One unreadable file must not stop the rest, and must not leave half a skill.
    try {
      if (item.kind === 'skill') importSkill(item, root, mode, record, report);
      else importCommand(item, root, record, report);
    } catch (error) {
      report.refused.push(`${item.id}: could not be imported (${error instanceof Error ? error.message : error}).`);
    }
  }

  if (pluginIds.length) {
    try {
      savePluginRecord(root, plugins);
    } catch (error) {
      // Without the record nothing of these is kept, so none counts as imported.
      report.imported = report.imported.filter(id => !pluginIds.includes(id));
      for (const id of pluginIds) report.refused.push(`${id}: the plugin record could not be saved (${error instanceof Error ? error.message : error}).`);
    }
  }
  if (report.imported.some(id => !pluginIds.includes(id))) {
    // The record is already saved with each skill; MCP servers and the
    // knowledge block are written once, from the record as it is now.
    if (Object.keys(servers).length) {
      fs.writeFileSync(path.join(root, MCP_FILE), `${JSON.stringify({
        about: 'MCP servers brought in with acp import. Secret values were removed: env and headers list names only. Set the values where the agent that runs the server can read them.',
        servers,
      }, null, 2)}\n`);
    }
    writeKnowledge(root, knowledgeBlock(record, servers), report);
  }
}
