// Keeps a file ACP wrote on this computer out of the person's Git without
// changing anything they commit: `info/exclude` is never committed.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { addIgnoreLine } from './files.js';

// Variables that point Git at another repository. Inherited from whatever
// started ACP, they would make Git ignore `cwd`, so each check here would be
// about the wrong repository.
const LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX'];

export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of LOCATION) delete env[name];
  return env;
}

const git = (root: string, args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The repository's exclude file and where `root` sits in it, or null when
 * Git says `root` is not in a repository. Any other failure is thrown, a
 * missing `git` program included: a Git that cannot answer is not taken to
 * mean there is nothing to keep files out of.
 */
function repositoryOf(root: string): { exclude: string; prefix: string } | null {
  try {
    const [exclude, prefix] = git(root, ['rev-parse', '--git-path', 'info/exclude', '--show-prefix']).split('\n');
    return { exclude: path.resolve(root, exclude.trim()), prefix: (prefix ?? '').trim() };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: unknown };
    if (failure.code !== 'ENOENT' && /not a git repository/i.test(String(failure.stderr ?? ''))) return null;
    throw error;
  }
}

/**
 * Makes sure Git will not include `relative`, a file under `root`, and says
 * why not when it cannot. An exclude rule is added for it, then Git is asked
 * whether the file is really ignored: a tracked file, or a `!` rule in the
 * project's `.gitignore`, would still put it in the next commit.
 */
export function keepOutOfGit(root: string, relative: string): string | undefined {
  let repository: ReturnType<typeof repositoryOf>;
  try {
    repository = repositoryOf(root);
    if (!repository) return undefined;
    if (git(root, ['ls-files', '--', relative]).trim()) {
      return `${relative} is tracked by Git, so what ACP writes there would be committed. Take it out of Git (git rm --cached ${relative}) to keep it on this computer`;
    }
    // The rule is a Git pattern, so a folder called `app[1]` must be written
    // `app\[1\]` to match itself.
    const literal = `${repository.prefix}${relative}`.replace(/[\\*?[\]]/g, '\\$&');
    addIgnoreLine(repository.exclude, `/${literal}`);
    // The file is written beside itself first, under `<name>.<pid>.<random>.tmp`.
    // A process killed between the two steps leaves that copy, whole, so it
    // is kept out of Git too.
    addIgnoreLine(repository.exclude, `/${literal}.*.tmp`);
    // A sample staging name is asked about too, since a `!*.tmp` rule would
    // bring a leftover copy back while leaving the file itself ignored.
    for (const name of [relative, `${relative}.0.${'0'.repeat(32)}.tmp`]) {
      try {
        git(root, ['check-ignore', '-q', '--', name]);
      } catch (error) {
        if ((error as { status?: number }).status !== 1) throw error;
        return `Git would still include ${name === relative ? relative : `the copy of ${relative} that ACP writes first`}: a rule in the project (a ! line in .gitignore, say) brings it back. Remove that rule to keep it on this computer`;
      }
    }
    return undefined;
  } catch (error) {
    const reason = String((error as { stderr?: unknown }).stderr ?? '').trim() || (error instanceof Error ? error.message : String(error));
    return `Git could not say whether ${relative} stays out of it (${reason})`;
  }
}
