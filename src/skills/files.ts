// Which files of a skill folder may reach an agent. Shared by `acp import`
// and by `attachSkills`, so a file import leaves behind is never shown to an
// agent some other way.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Files that hold credentials by convention. They are left behind even when
// their content matches no secret pattern.
export const CREDENTIAL_FILE = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa.*|id_ed25519.*|credentials.*|\.netrc|\.npmrc)$/i;

/**
 * A `cpSync` filter for a skill folder: no credential files, and no links
 * inside it, because a link can point anywhere on the person's computer.
 */
export function skillFileFilter(source: string): (file: string) => boolean {
  return file => {
    if (file === source) return true;
    if (CREDENTIAL_FILE.test(path.basename(file))) return false;
    try { return !fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
  };
}

/** Where `acp import` records what it brought in. */
export const IMPORT_RECORD = '.acp/imported.json';

/** A skill folder's SKILL.md must be a real file: a link could point anywhere. */
export function hasRegularManifest(dir: string): boolean {
  try { return fs.lstatSync(path.join(dir, 'SKILL.md')).isFile(); } catch { return false; }
}

/**
 * Whether a link in `.acp/skills/` was made by `acp import --link` and still
 * points where it did then. Any other link is ignored, so a link placed there
 * some other way can never make ACP copy files from where it points.
 */
export function approvedLink(root: string, name: string): boolean {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(root, IMPORT_RECORD), 'utf8')) as { skills?: Record<string, { mode?: string; linkedTo?: string }> };
    const entry = record.skills && Object.hasOwn(record.skills, name) ? record.skills[name] : undefined;
    return entry?.mode === 'link' && typeof entry.linkedTo === 'string' && fs.realpathSync(path.join(root, '.acp', 'skills', name)) === entry.linkedTo;
  } catch {
    return false;
  }
}

/** Pauses between tries, about 0.6 seconds in all: far longer than a write or a read of a small file takes. */
const RENAME_PAUSES_MS = [10, 20, 40, 80, 160, 320];
/** What Windows answers when another program has the file open. */
const inUse = (error: unknown) => ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * Renames over a file, trying again for a moment while the system refuses:
 * Windows does so while another program, such as Git or a second acp, has it
 * open. The new text was made from what `to` held, `before`, so a file that
 * holds anything else after a pause is left alone: it may be a person's edit.
 */
function renameOver(from: string, to: string, before: Buffer | null) {
  for (let attempt = 0; ; attempt++) {
    try { return fs.renameSync(from, to); } catch (error) {
      if (!inUse(error) || attempt === RENAME_PAUSES_MS.length) throw error;
      // Callers are synchronous, so the pause is too.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_PAUSES_MS[attempt]);
      if (!holds(to, before)) throw error;
    }
  }
}

/** A file's bytes, or null when there is none. */
const bytesOf = (file: string) => { try { return fs.readFileSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };

/** Whether a file is still what it was. One that cannot be read may have changed. */
function holds(file: string, before: Buffer | null): boolean {
  try {
    const now = bytesOf(file);
    return now === null || before === null ? now === before : now.equals(before);
  } catch { return false; }
}

/**
 * Replaces a file as one step: the new text goes to a file beside it, which
 * is then renamed over it, so a failed write (a full disk, say) never leaves
 * it cut short. The file keeps its permission bits. A write that has to wait
 * for another program fails if the file changed meanwhile. With `wait` false
 * it fails at the first refusal.
 */
export function replaceFile(file: string, text: string | Uint8Array, wait = true) {
  // A file that is a link (an ignore list shared with other repositories,
  // say) is never changed: ACP's locks and claims cover one repository, so it
  // cannot know who else depends on the file it points to.
  refuseLink(file);
  let mode: number | undefined;
  try { mode = fs.statSync(file).mode & 0o777; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // A rename would replace a file even when it is read-only. A file the
  // person cannot write is left alone, as a write in place would leave it.
  if (mode !== undefined) fs.accessSync(file, fs.constants.W_OK);
  const before = wait ? bytesOf(file) : null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // From a secure source, so no one can guess the name and plant a file there first.
  const staged = `${file}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(staged, text, { flag: 'wx', mode: mode ?? 0o644 });
    if (mode !== undefined) fs.chmodSync(staged, mode);
    if (wait) renameOver(staged, file, before); else fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

const readLines = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; } };

/**
 * Adds a line to a Git ignore list, such as `info/exclude`. Returns whether
 * this call added it. ACP writes that file from more than one place (imports,
 * attachments); each writes the whole file, so the line is checked again
 * afterwards and written once more if a write elsewhere replaced it.
 *
 * `locked` is false for a caller without the repository lock. A refused write
 * is then not tried again: an import may be adding its own rule, and a retry
 * landing just after it would take that rule out.
 */
export function addIgnoreLine(file: string, line: string, locked = true): boolean {
  // Refused before a rule already there is accepted: one in a list shared
  // through a link may be another repository's, and not this one's to rely on.
  refuseLink(file);
  let added = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = readLines(file);
    if (existing.split(/\r?\n/).includes(line)) return added;
    try {
      replaceFile(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`, locked);
      added = true;
    } catch (error) {
      // Refused while another process wrote the list: read again, since it may
      // hold this line now, and its other lines must not be lost.
      const now = readLines(file);
      if (!inUse(error) || now === existing || (!locked && !now.split(/\r?\n/).includes(line))) throw error;
    }
  }
  if (!readLines(file).split(/\r?\n/).includes(line)) throw new Error(`could not add ${line} to ${file}`);
  return added;
}

/** Takes lines out of a Git ignore list, written as one step. */
export function removeIgnoreLines(file: string, lines: string[]) {
  refuseLink(file);
  const existing = readLines(file);
  if (!existing) return;
  const kept = existing.split('\n').filter(line => !lines.includes(line.replace(/\r$/, '')));
  if (kept.length !== existing.split('\n').length) replaceFile(file, kept.join('\n'));
}

function isLink(file: string) { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } }

function refuseLink(file: string) {
  if (isLink(file)) throw new Error(`${file} is a link, possibly to a file other repositories share, so ACP will not change it`);
}
