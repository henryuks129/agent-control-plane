// How each kind of install puts the new version in place and starts again.
// Windows and Linux use what their installer formats allow; none of these
// needs a code-signing certificate, since every file is checked against
// the signed update list first.

import type { InstallKind } from './manifest.js';

/** What kind of install this app is, from where it runs; null when it cannot update itself. */
export function installKind(platform: NodeJS.Platform, exePath: string, env: NodeJS.ProcessEnv): InstallKind | null {
  if (platform === 'darwin') return exePath.includes('.app/Contents/MacOS/') ? 'mac-app' : null;
  if (platform === 'win32') return 'nsis';
  if (platform === 'linux') {
    if (env.APPIMAGE) return 'appimage';
    if (exePath === '/opt/acp/acp') return 'deb';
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

export function installPlan(kind: Exclude<InstallKind, 'mac-app'>, downloaded: string, where: { exe: string; appImage?: string }): InstallPlan {
  // The NSIS installer closes the app, installs over it silently and, with --force-run, starts it again.
  if (kind === 'nsis') return { file: downloaded, args: ['/S', '--force-run'], replace: null, relaunch: null };
  // Replacing a running AppImage is safe on Linux: the running one keeps its open file.
  if (kind === 'appimage') return { file: null, args: [], replace: { from: downloaded, to: where.appImage ?? where.exe }, relaunch: where.appImage ?? where.exe };
  // A .deb installs system-wide, so the system asks for the password itself.
  return { file: 'pkexec', args: ['dpkg', '-i', downloaded], replace: null, relaunch: where.exe };
}
