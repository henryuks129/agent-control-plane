// How to start another program so it works on Windows as well as macOS and
// Linux.
//
// npm installs every command-line tool on Windows, npm itself included, as a
// `.cmd` file (`claude.cmd`, `codex.cmd`, `npm.cmd`). Node starts a program
// without a shell, and without a shell Windows cannot run a `.cmd` file: the
// start fails with ENOENT, so an installed tool looks missing. Only cmd.exe
// can run one.
//
// Going through cmd.exe brings back the risk that starting programs without a
// shell avoids: cmd.exe reads `&`, `|` and `%NAME%` in the command line. Every
// argument is therefore wrapped in double quotes, which keeps `&`, `|`, `<`,
// `>`, spaces and brackets literal, and an argument holding one of the few
// characters quotes cannot protect is refused instead of run. Requests never
// pass through here: agents receive them on standard input.

import { execFile, type ExecFileOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

export interface Launch {
  file: string;
  args: string[];
  /** Set when the command line is already quoted for cmd.exe and must reach it unchanged. */
  windowsVerbatimArguments?: true;
}

/** The computer to plan for. Tests describe a Windows computer on any system. */
export interface LaunchHost {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
}

// `"` would end the quoting, `%` and `!` expand variables even inside quotes,
// `^` is cmd.exe's escape character, and a line break ends the command.
const UNSAFE_FOR_CMD = /["%!^\r\n]/;

/** Windows reads environment names in any case; a plain object does not. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Finds the file Windows would run for `binary`, searching PATH in order. */
function resolveOnWindows(binary: string, env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | undefined {
  const extensions = (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExtension = extensions.some(extension => binary.toUpperCase().endsWith(extension.toUpperCase()));
  const names = hasExtension ? [binary] : extensions.map(extension => binary + extension.toLowerCase());
  const folders = /[\\/]/.test(binary)
    ? ['']
    : (envValue(env, 'PATH') ?? '').split(';').map(folder => folder.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const folder of folders) {
    for (const name of names) {
      const candidate = folder ? path.win32.join(folder, name) : name;
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

function quoteForCmd(arg: string, isProgram = false): string {
  if (UNSAFE_FOR_CMD.test(arg)) {
    // The program path comes from PATH, often from the user's own folder
    // name, so the fix is different from an argument's.
    throw new Error(isProgram
      ? `The program path ${JSON.stringify(arg)} cannot be started safely through cmd.exe: it holds " % ! ^ or a line break. Install the tool in a folder without them.`
      : `The argument ${JSON.stringify(arg)} cannot be passed safely to a Windows .cmd program. Remove " % ! ^ and line breaks from it.`);
  }
  // A backslash before the closing quote would escape it, so trailing
  // backslashes are doubled; the program still receives one of each.
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`;
}

/** What to start, with which arguments, so that `binary` runs with `args`. */
export function launchFor(binary: string, args: string[], host: LaunchHost = {}): Launch {
  const { platform = process.platform, env = process.env, exists = fs.existsSync } = host;
  if (platform !== 'win32') return { file: binary, args };

  const resolved = resolveOnWindows(binary, env, exists);
  // A real program (.exe, .com) starts directly. A missing one is also left
  // as it is, so the start fails with ENOENT and is reported as not installed.
  if (!resolved || !/\.(cmd|bat)$/i.test(resolved)) return { file: binary, args };

  // /d skips AutoRun commands; /s with /c strips only the outer quotes and
  // runs the rest exactly as written.
  const line = [quoteForCmd(resolved, true), ...args.map(arg => quoteForCmd(arg))].join(' ');
  return { file: envValue(env, 'COMSPEC') ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

const execFileAsync = promisify(execFile);

/** `execFile` that also runs Windows .cmd tools such as npm. */
export function execCommand(binary: string, args: string[], options: ExecFileOptions = {}) {
  const launch = launchFor(binary, args);
  return execFileAsync(launch.file, launch.args, { ...options, windowsVerbatimArguments: launch.windowsVerbatimArguments });
}
