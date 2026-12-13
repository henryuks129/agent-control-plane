// Keeps a file ACP wrote out of the person's Git without changing anything
// they commit: `info/exclude` is never committed.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function excludeFromGit(root: string, line: string) {
  let file: string;
  try {
    file = path.resolve(root, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return; // Not a Git repository: there is nothing to keep it out of.
  }
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (existing.split('\n').includes(line)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`);
}
