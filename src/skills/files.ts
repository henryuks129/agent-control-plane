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
 * open. Stops at once when `changed` says the new text is out of date.
 */
function renameOver(from: string, to: string, changed: () => boolean) {
  for (let attempt = 0; ; attempt++) {
    try { return fs.renameSync(from, to); } catch (error) {
      if (!inUse(error) || attempt === RENAME_PAUSES_MS.length) throw error;
      // Callers are synchronous, so the pause is too.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_PAUSES_MS[attempt]);
      if (changed()) throw error;
    }
  }
}

/**
 * Replaces a file as one step: the new text goes to a file beside it, which
 * is then renamed over it, so a failed write (a full disk, say) never leaves
 * it cut short. The file keeps its permission bits. `changed` tells a write
 * that has to wait whether the file is no longer what `text` was made from.
 */
export function replaceFile(file: string, text: string | Uint8Array, changed = () => false) {
  // A file that is a link (an ignore list shared with other repositories,
  // say) is never changed: ACP's locks and claims cover one repository, so it
  // cannot know who else depends on the file it points to.
  refuseLink(file);
  let mode: number | undefined;
  try { mode = fs.statSync(file).mode & 0o777; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // A rename would replace a file even when it is read-only. A file the
  // person cannot write is left alone, as a write in place would leave it.
  if (mode !== undefined) fs.accessSync(file, fs.constants.W_OK);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // From a secure source, so no one can guess the name and plant a file there first.
  const staged = `${file}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(staged, text, { flag: 'wx', mode: mode ?? 0o644 });
    if (mode !== undefined) fs.chmodSync(staged, mode);
    renameOver(staged, file, changed);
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
 */
export function addIgnoreLine(file: string, line: string): boolean {
  // Refused before a rule already there is accepted: one in a list shared
  // through a link may be another repository's, and not this one's to rely on.
  refuseLink(file);
  let added = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = readLines(file);
    if (existing.split(/\r?\n/).includes(line)) return added;
    const changed = () => readLines(file) !== existing;
    try {
      replaceFile(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`, changed);
      added = true;
    } catch (error) {
      // Refused while another process wrote the list: read again, since it may
      // hold this line now, and its other lines must not be lost.
      if (!inUse(error) || !changed()) throw error;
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
  if (kept.length !== existing.split('\n').length) replaceFile(file, kept.join('\n'), () => readLines(file) !== existing);
}

function isLink(file: string) { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } }

function refuseLink(file: string) {
  if (isLink(file)) throw new Error(`${file} is a link, possibly to a file other repositories share, so ACP will not change it`);
}
