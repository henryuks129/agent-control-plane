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
