// How each kind of install puts the new version in place and starts again.
// Windows and Linux use what their installer formats allow; none of these
// needs a code-signing certificate, since every file is checked against
// the signed update list first.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UpdateRefused, type InstallKind } from './manifest.js';

/** What kind of install this app is, from where it runs; null when it cannot update itself. */
export function installKind(platform: NodeJS.Platform, exePath: string, env: NodeJS.ProcessEnv): InstallKind | null {
  if (platform === 'darwin') return exePath.includes('.app/Contents/MacOS/') ? 'mac-app' : null;
  if (platform === 'win32') return 'nsis';
  if (platform === 'linux') {
    // The .deb's place first: APPIMAGE can be inherited from another
    // program's AppImage, and replacing that file with acp would break it.
    if (exePath === '/opt/acp/acp') return 'deb';
    // An AppImage runs from its own mount, APPDIR; only then is APPIMAGE this app.
    if (env.APPIMAGE && env.APPDIR && exePath.startsWith(`${env.APPDIR}/`)) return 'appimage';
  }
  return null;
}

export interface InstallPlan {
  /** A program to run once the app has quit, or null. */
  file: string | null;
  args: string[];
  /** A file to rename over another (an AppImage replaces itself). */
  replace: { from: string; to: string } | null;
  /** What to start afterwards, when the installer does not start the app itself. */
  relaunch: string | null;
}

export function installPlan(kind: Exclude<InstallKind, 'mac-app'>, downloaded: string, where: { exe: string; appImage?: string }, sha256 = ''): InstallPlan {
  // The NSIS installer closes the app, installs over it silently and, with --force-run, starts it again.
  if (kind === 'nsis') return { file: downloaded, args: ['/S', '--force-run'], replace: null, relaunch: null };
  // Replacing a running AppImage is safe on Linux: the running one keeps its open file.
  if (kind === 'appimage') return { file: null, args: [], replace: { from: downloaded, to: where.appImage ?? where.exe }, relaunch: where.appImage ?? where.exe };
  // A .deb installs system-wide, so the system asks for the password itself.
  // While it asks, the downloaded file is still the user's to change, so the
  // root side copies it first, checks the copy, and installs only that.
  return { file: 'pkexec', args: ['/bin/sh', '-c', debInstallScript(), 'acp-install', downloaded, sha256], replace: null, relaunch: where.exe };
}

/**
 * Runs as root: $1 the downloaded .deb, $2 its SHA-256 from the signed list.
 * mktemp -d makes a folder only root can write in; the copy there is what
 * is checked and installed.
 */
export function debInstallScript(): string {
  return [
    'set -eu',
    'dir=$(mktemp -d)',
    'trap \'rm -rf "$dir"\' EXIT',
    'cp -- "$1" "$dir/acp.deb"',
    'printf \'%s  %s\\n\' "$2" "$dir/acp.deb" | sha256sum -c --status -',
    'dpkg -i "$dir/acp.deb"',
  ].join('\n');
}

/**
 * A new folder for one update, inside `base`, where only this user can
 * change what is there. The download is checked against the signed list,
 * and the Mac bundle against its version, in here; were it a folder others
 * could write in, what is started could differ from what was checked.
 */
export function privateDir(base: string): string {
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const stat = fs.lstatSync(base);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new UpdateRefused(`${base} is not a folder of yours, so acp does not keep updates in it`);
    fs.chmodSync(base, 0o700);
  }
  return fs.mkdtempSync(path.join(base, 'u-'));
}

/** Whether people other than this folder's owner can add, replace or remove files in it. */
export const othersCanWrite = (dir: string) => process.platform !== 'win32' && (fs.statSync(dir).mode & 0o022) !== 0;

/**
 * Puts a checked AppImage in place of the running one. The running one
 * keeps its open file, so this is safe while it runs. On one disk it is a
 * rename of the checked file itself. Across disks it is copied beside the
 * target under a new name, checked again, then renamed. A failure leaves the
 * old AppImage as it was.
 */
export function placeAppImage(staged: string, target: string, sha256: string, options: { copy?: boolean } = {}): void {
  fs.chmodSync(staged, 0o755);
  const copy = options.copy ?? fs.statSync(staged).dev !== fs.statSync(path.dirname(target)).dev;
  if (!copy) return void fs.renameSync(staged, target);
  const beside = path.join(path.dirname(target), `.acp-update-${randomBytes(6).toString('hex')}.AppImage`);
  try {
    fs.copyFileSync(staged, beside, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(beside, 0o755);
    if (createHash('sha256').update(fs.readFileSync(beside)).digest('hex') !== sha256) throw new UpdateRefused('The AppImage changed while it was put in place');
    fs.renameSync(beside, target);
    fs.rmSync(staged, { force: true });
  } finally {
    fs.rmSync(beside, { force: true });
  }
}

/** Starts a program that outlives the app; resolves once it has started, and fails if it could not. */
export function startDetached(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
