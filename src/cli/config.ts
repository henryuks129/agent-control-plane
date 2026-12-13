import fs from 'node:fs';
import path from 'node:path';
import { copiedFromDotEnv, parseDotEnvLine } from '../process/dotenv.js';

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
    // Read the way the key store reads, and each copy remembered as the
    // file's: a key removed from .env is then not still used as the shell's.
    const entry = parseDotEnvLine(line);
    if (!entry) continue;
    if (!process.env[entry.name]) { process.env[entry.name] = entry.value; copiedFromDotEnv.add(entry.name); }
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
