// The folders coding agents are usually installed in, added to PATH when
// they are missing.
//
// A program started from the Dock, the Start menu, a desktop launcher or a
// service manager does not get the terminal's PATH (on macOS it gets only
// /usr/bin:/bin:/usr/sbin:/sbin). Claude Code in /opt/homebrew/bin or Codex
// in ~/.local/bin would then look "not installed". The folders are added
// after the person's own entries, so their order always wins, and only when
// they exist, so PATH never names folders that are not there.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Env = Record<string, string | undefined>;

interface Host {
  platform: NodeJS.Platform;
  home: string;
  env: Env;
  list?: (folder: string) => string[];
}

/** Usual install folders for command-line tools, most likely first. */
export function agentFolders({ platform, home, env, list = folder => { try { return fs.readdirSync(folder); } catch { return []; } } }: Host): string[] {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const folders: string[] = [];
  const npmPrefix = env.npm_config_prefix;
  if (platform === 'win32') {
    // npm puts global commands straight in the prefix folder on Windows.
    if (npmPrefix) folders.push(npmPrefix);
    if (env.APPDATA) folders.push(join(env.APPDATA, 'npm'));
    if (env.PNPM_HOME) folders.push(env.PNPM_HOME);
    if (env.LOCALAPPDATA) folders.push(join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
    folders.push(join(home, 'scoop', 'shims'), join(home, '.local', 'bin'), join(home, '.bun', 'bin'), join(home, '.volta', 'bin'));
    return folders;
  }
  if (npmPrefix) folders.push(join(npmPrefix, 'bin'));
  if (env.PNPM_HOME) folders.push(env.PNPM_HOME);
  folders.push(join(home, '.local', 'bin'));
  // Apple silicon Homebrew first: on an Apple silicon Mac /usr/local/bin can
  // still hold an old Intel copy run under Rosetta.
  if (platform === 'darwin') folders.push('/opt/homebrew/bin', '/opt/homebrew/sbin');
  folders.push('/usr/local/bin');
  if (platform === 'linux') folders.push('/home/linuxbrew/.linuxbrew/bin', join(home, '.linuxbrew', 'bin'), '/snap/bin');
  const versions = (folder: string) => list(folder).filter(name => /^v?\d+\.\d+\.\d+$/.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const nvm = join(env.NVM_DIR ?? join(home, '.nvm'), 'versions', 'node');
  folders.push(...versions(nvm).map(version => join(nvm, version, 'bin')));
  const fnm = platform === 'darwin' ? join(home, 'Library', 'Application Support', 'fnm', 'node-versions') : join(home, '.local', 'share', 'fnm', 'node-versions');
  folders.push(...versions(fnm).map(version => join(fnm, version, 'installation', 'bin')));
  folders.push(join(home, '.asdf', 'shims'), join(home, '.local', 'share', 'mise', 'shims'));
  folders.push(join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), join(home, '.volta', 'bin'), join(home, '.cargo', 'bin'));
  return folders;
}

/** The name the PATH variable has in `env` (Windows keeps `Path`). */
function pathKey(env: Env, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path';
}

/** PATH with every usual install folder that exists and is missing added at the end. */
export function widenPath(env: Env, host: { platform: NodeJS.Platform; home: string; exists?: (folder: string) => boolean; list?: (folder: string) => string[] }): string {
  const { platform, home, exists = fs.existsSync } = host;
  const separator = platform === 'win32' ? ';' : ':';
  // An unset PATH means the system's default search path, as it does for Node itself.
  const raw = env[pathKey(env, platform)];
  const given = raw ?? (platform === 'win32' ? '' : '/usr/bin:/bin');
  // Empty components stay: they mean the current folder, and order matters.
  const current = given.split(separator).filter(Boolean);
  const same = (folder: string) => {
    const trimmed = folder.replace(/[\\/]+$/, '');
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  };
  const seen = new Set(current.map(same));
  const added: string[] = [];
  for (const folder of agentFolders({ platform, home, env, list: host.list })) {
    if (seen.has(same(folder)) || !exists(folder)) continue;
    seen.add(same(folder));
    added.push(folder);
  }
  if (!added.length) return given;
  // On Windows an empty Path adds no entry; elsewhere its one empty entry is
  // the current folder, kept first as the person set it.
  return given || platform !== 'win32' ? `${given}${separator}${added.join(separator)}` : added.join(separator);
}

/**
 * Run once when acp starts. Only an explicit desktop launch widens PATH.
 * Removes the flag the desktop
 * app uses to run its own binary as Node: its job is done once acp runs,
 * and an agent that is itself an Electron app must not inherit it.
 */
export function prepareEnvironment(env: Env = process.env, host: { platform?: NodeJS.Platform; home?: string; exists?: (folder: string) => boolean; list?: (folder: string) => string[] } = {}) {
  const platform = host.platform ?? process.platform;
  delete env.ELECTRON_RUN_AS_NODE;
  if (env.ACP_DESKTOP_DISCOVERY === '1') env[pathKey(env, platform)] = widenPath(env, { platform, home: host.home ?? os.homedir(), exists: host.exists, list: host.list });
  delete env.ACP_DESKTOP_DISCOVERY;
}
