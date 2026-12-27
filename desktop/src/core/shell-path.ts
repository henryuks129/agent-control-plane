// The PATH of the person's login shell.
//
// A program started from the Dock or a desktop launcher gets a short PATH,
// without the folders the shell's startup files add (nvm, Homebrew, ~/.local/bin).
// The shell is asked once, between markers so that anything its startup files
// print is ignored. Windows programs get the full PATH already.

type Env = Record<string, string | undefined>;

const MARK = '__ACP_PATH__';

export function shellPathCommand(platform: NodeJS.Platform, env: Env): { file: string; args: string[] } | undefined {
  if (platform === 'win32') return undefined;
  // Only an absolute path is run, never a command line.
  const shell = env.SHELL && env.SHELL.startsWith('/') && !/\s|;/.test(env.SHELL) ? env.SHELL : '/bin/sh';
  return { file: shell, args: ['-ilc', `printf "${MARK}%s${MARK}" "$PATH"`] };
}

export function parseShellPath(output: string): string | undefined {
  const start = output.indexOf(MARK);
  if (start < 0) return undefined;
  const end = output.indexOf(MARK, start + MARK.length);
  if (end < 0) return undefined;
  const value = output.slice(start + MARK.length, end).trim();
  return value || undefined;
}
