// Which files of a skill folder may reach an agent. Shared by `acp import`
// and by `attachSkills`, so a file import leaves behind is never shown to an
// agent some other way.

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
