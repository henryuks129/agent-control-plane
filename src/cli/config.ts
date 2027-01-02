import fs from 'node:fs';
import path from 'node:path';
import { API_PROVIDERS } from '../keys/providers.js';
import { copiedFromDotEnv, parseDotEnvLine } from '../process/dotenv.js';

/** Where acp keeps its data and worktrees, and where its server listens. */
export interface Settings {
  dataDir: string;
  worktreeDir: string;
  uiHost: string;
  uiPort: number;
}

/**
 * The only names a project's `.env` may set. The folder acp starts in may be
 * a repository someone else wrote, so its `.env` must not decide who can
 * reach acp (ACP_UI_HOST, ACP_ALLOWED_HOSTS, ACP_PUBLIC_BASE_URL), acp's token,
 * where it keeps data, which program runs (GIT_EXTERNAL_DIFF, NODE_OPTIONS,
 * PATH), or whose account an agent uses (an API key). Those come from the
 * shell or, in Docker, from compose.yaml. A key saved with `acp keys add` is
 * read from `.env` by the key store itself, not from here.
 */
const FROM_PROJECT = new Set([
  'ACP_UI_PORT',
  'ACP_SESSION_LIMIT',
  // A saved key goes to an address from a project .env only when it is this
  // computer (see baseUrlOf), so these cannot send one elsewhere.
  'ACP_OLLAMA_URL',
  'ACP_LMSTUDIO_URL',
]);

// Names someone may have set in .env on purpose, so ignoring them is said
// out loud: acp's own settings, anything that picks a program, and anything
// shaped like a credential. Other names belong to the project's own app.
const WORTH_SAYING = /^(ACP_|GIT_|NODE_|LD_|DYLD_)|^(PATH|SHELL|EDITOR|VISUAL|PAGER|BROWSER)$|_(KEY|TOKEN|SECRET|PASSWORD|COMMAND|EDITOR|PAGER|BINARY)$/i;

// The key store reads a key saved with `acp keys add` from .env itself, so
// that name is still used and not worth a warning.
const READ_BY_KEY_STORE = new Set(API_PROVIDERS.flatMap(provider => [provider.keyEnv, ...(provider.extra ?? []).map(setting => setting.env)]));

const warned = new Set<string>();

/** Fills in the few settings a project's `.env` may set; a value already in the environment wins. */
function loadDotEnv(root: string, warn: (line: string) => void) {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return;
  const ignored: string[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    // Read the way the key store reads, and each copy remembered as the
    // file's: a key removed from .env is then not still used as the shell's.
    const entry = parseDotEnvLine(line);
    if (!entry) continue;
    if (!FROM_PROJECT.has(entry.name)) { if (WORTH_SAYING.test(entry.name) && !READ_BY_KEY_STORE.has(entry.name)) ignored.push(entry.name); continue; }
    if (!process.env[entry.name]) { process.env[entry.name] = entry.value; copiedFromDotEnv.add(entry.name); }
  }
  // Once per file in a process, and names only: never a value.
  if (ignored.length && !warned.has(file)) {
    warned.add(file);
    warn(`acp ignored ${[...new Set(ignored)].join(', ')} in ${file}: a project's .env may set only ${[...FROM_PROJECT].join(', ')}. Set the others in your shell before starting acp.`);
  }
}

export function loadSettings(root = process.cwd(), options: { warn?: (line: string) => void } = {}): Settings {
  loadDotEnv(root, options.warn ?? (line => process.stderr.write(`${line}\n`)));
  return {
    dataDir: path.resolve(root, process.env.ACP_DATA_DIR ?? '.data'),
    worktreeDir: path.resolve(root, process.env.ACP_WORKTREE_DIR ?? 'worktrees'),
    // This computer only, unless the person chooses otherwise.
    uiHost: process.env.ACP_UI_HOST ?? '127.0.0.1',
    uiPort: Number(process.env.ACP_UI_PORT ?? 4317),
  };
}
