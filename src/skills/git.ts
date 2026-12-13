// Keeps a file ACP wrote out of the person's Git without changing anything
// they commit: `info/exclude` is never committed.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const git = (root: string, args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * Adds `line`, a path from `root` such as `/.acp/local/plugins.json`, to the
 * exclude list. The list is read from the top of the repository, so when
 * `root` is a folder inside it the rule is given that folder's path too.
 */
export function excludeFromGit(root: string, line: string) {
  let file: string;
  let prefix: string;
  try {
    file = path.resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']).trim());
    prefix = git(root, ['rev-parse', '--show-prefix']).trim();
  } catch {
    return; // Not a Git repository: there is nothing to keep it out of.
  }
  const rule = `/${prefix}${line.replace(/^\//, '')}`;
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (existing.split('\n').includes(rule)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${rule}\n`);
}

/**
 * Whether Git already tracks a file. An exclude rule does not hide a tracked
 * file, so writing local-only text into one would put it in the next commit.
 */
export function trackedByGit(root: string, relative: string): boolean {
  try {
    git(root, ['ls-files', '--error-unmatch', '--', relative]);
    return true;
  } catch {
    return false;
  }
}
