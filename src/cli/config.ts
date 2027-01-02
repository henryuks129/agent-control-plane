import fs from 'node:fs';
import path from 'node:path';

/** Where acp keeps its data and worktrees, and where its server listens. */
export interface Settings {
  dataDir: string;
  worktreeDir: string;
  uiHost: string;
  uiPort: number;
}

/** Fills in what `.env` in the project sets; a value already in the environment wins. */
function loadDotEnv(root: string) {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[key]) process.env[key] = value;
  }
}

export function loadSettings(root = process.cwd()): Settings {
  loadDotEnv(root);
  return {
    dataDir: path.resolve(root, process.env.ACP_DATA_DIR ?? '.data'),
    worktreeDir: path.resolve(root, process.env.ACP_WORKTREE_DIR ?? 'worktrees'),
    // This computer only, unless the person chooses otherwise.
    uiHost: process.env.ACP_UI_HOST ?? '127.0.0.1',
    uiPort: Number(process.env.ACP_UI_PORT ?? 4317),
  };
}
