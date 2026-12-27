// The few steps the app cannot do itself: an agent's own installer and its
// own sign-in run in a terminal, because they are interactive programs of
// that agent. In the desktop app a button opens a terminal window with the
// command already running, so the person never types one. Commands come
// only from acp's agent table (providers/registry.ts), never from a request.

import { execFile, spawn } from 'node:child_process';

export interface SystemDeps {
  /** Opens a terminal window running `command`; false when none could be opened. */
  openTerminal(command: string): Promise<boolean>;
  /** Starts the system's own Git installer; false where there is none to start. */
  installGit(): Promise<boolean>;
}

/** How each system opens a terminal window that runs one command, in the order to try. */
export function terminalLaunches(command: string, platform: NodeJS.Platform): Array<{ file: string; args: string[] }> {
  if (platform === 'darwin') {
    const quoted = `"${command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    return [{ file: 'osascript', args: ['-e', `tell application "Terminal" to do script ${quoted}`, '-e', 'tell application "Terminal" to activate'] }];
  }
  // `start` opens a new console window; /k keeps it open so the person can read the result.
  if (platform === 'win32') return [{ file: 'cmd.exe', args: ['/d', '/c', 'start', '""', 'cmd.exe', '/k', command] }];
  // The window stays open on the person's shell once the command ends.
  const script = `${command}; exec "\${SHELL:-sh}"`;
  return [['x-terminal-emulator', '-e'], ['gnome-terminal', '--'], ['konsole', '-e'], ['xfce4-terminal', '-x'], ['xterm', '-e']]
    .map(([file, flag]) => ({ file, args: [flag, 'sh', '-c', script] }));
}

/** How each system starts installing Git, or null where acp cannot start it. */
export function gitInstall(platform: NodeJS.Platform): { file: string; args: string[] } | null {
  // Apple's own dialog installs the command line tools, Git among them.
  if (platform === 'darwin') return { file: 'xcode-select', args: ['--install'] };
  // Git for Windows' download page; there is no installer to start without one.
  if (platform === 'win32') return { file: 'cmd.exe', args: ['/d', '/c', 'start', '""', 'https://git-scm.com/download/win'] };
  return null;
}

function started(file: string, args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    // osascript and xcode-select end once the window or dialog is up; the others are left running.
    if (file === 'osascript' || file === 'xcode-select') return void execFile(file, args, { timeout: 15_000 }, error => resolve(!error || (file === 'xcode-select' && /already installed/i.test(String((error as { stderr?: string }).stderr ?? '')))));
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', () => resolve(false));
    child.once('spawn', () => { child.unref(); resolve(true); });
  });
}

export function realSystem(platform: NodeJS.Platform = process.platform): SystemDeps {
  return {
    async openTerminal(command) {
      for (const launch of terminalLaunches(command, platform)) if (await started(launch.file, launch.args)) return true;
      return false;
    },
    async installGit() {
      const launch = gitInstall(platform);
      return launch ? started(launch.file, launch.args) : false;
    },
  };
}
