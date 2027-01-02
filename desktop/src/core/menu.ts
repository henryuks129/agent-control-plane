// The native menu for each OS, as plain data. The main process turns each
// `action` into a function; `role` items are Electron's built-in commands.

export type Action = 'open-project' | 'open-recent' | 'reload-server' | 'open-docs' | 'report-issue' | 'show-logs' | 'check-updates';

export interface MenuItem {
  label?: string;
  role?: string;
  type?: 'separator';
  accelerator?: string;
  action?: Action;
  /** For `open-recent`: the folder to open. */
  project?: string;
  enabled?: boolean;
  submenu?: MenuItem[];
}

const separator: MenuItem = { type: 'separator' };

/** `update` is the version found, once there is one to install. */
export function menuTemplate(platform: NodeJS.Platform, { appName, dev, recent = [], update, waiting = false }: { appName: string; dev: boolean; recent?: string[]; update?: string; waiting?: boolean }): MenuItem[] {
  const mac = platform === 'darwin';
  // Waiting: downloaded and ready, it installs once no agent works; the item offers the choice again.
  const updates: MenuItem = { label: update ? (waiting ? `Update ${update} Installs When Your Agents Finish…` : `Install Update ${update}…`) : 'Check for Updates…', action: 'check-updates' };
  const file: MenuItem = {
    label: 'File',
    submenu: [
      { label: 'Open Project…', accelerator: 'CmdOrCtrl+O', action: 'open-project' },
      { label: 'Open Recent', enabled: recent.length > 0, submenu: recent.map(project => ({ label: project, action: 'open-recent' as const, project })) },
      separator,
      { label: 'Restart acp Server', action: 'reload-server' },
      separator,
      mac ? { role: 'close' } : { role: 'quit' },
    ],
  };
  const edit: MenuItem = {
    label: 'Edit',
    submenu: [{ role: 'undo' }, { role: 'redo' }, separator, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, ...(mac ? [{ role: 'pasteAndMatchStyle' }] : []), { role: 'delete' }, separator, { role: 'selectAll' }],
  };
  const view: MenuItem = {
    label: 'View',
    submenu: [
      { role: 'reload' },
      ...(dev ? [{ role: 'toggleDevTools' }] : []),
      separator,
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      separator,
      { role: 'togglefullscreen' },
    ],
  };
  const help: MenuItem = {
    ...(mac ? { role: 'help' } : {}),
    label: 'Help',
    submenu: [
      { label: 'acp Documentation', action: 'open-docs' },
      { label: 'Report a Problem', action: 'report-issue' },
      { label: 'Show Logs', action: 'show-logs' },
      ...(mac ? [] : [separator, updates, { role: 'about' }]),
    ],
  };
  if (!mac) return [file, edit, view, help];
  const app: MenuItem = {
    label: appName,
    submenu: [{ role: 'about' }, updates, separator, { role: 'services' }, separator, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, separator, { role: 'quit' }],
  };
  const window: MenuItem = { role: 'windowMenu', label: 'Window' };
  return [app, file, edit, view, window, help];
}
