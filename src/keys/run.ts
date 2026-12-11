// acp's own runner for a question to an API-key model.
//
// A question changes nothing, so it needs no agent, no tools and no
// worktree: one chat request with acp's memory for the named files, the
// files themselves, and the request. Work that changes files goes through
// OpenCode instead (./opencode.ts), which has the tools for it.

import fs from 'node:fs';
import path from 'node:path';
import { renderBundle, resolveMemory } from '../memory/resolve.js';
import { loadProjectMemory, loadUserMemory } from '../memory/store.js';
import { composePrompt } from '../providers/run.js';
import { chat, type ChatResult, type FetchLike } from './client.js';
import { splitApiModel, API_PROVIDERS } from './providers.js';
import type { KeyStore } from './store.js';

// The model sees only what it is sent, so the named files go with the
// question. Limits keep one large file from filling the model's context
// (AGENTS.md rule 1: never the whole repository).
const FILE_LIMIT = 100 * 1024;
const TOTAL_LIMIT = 400 * 1024;

export interface QuestionInput {
  root: string;
  dataDir: string;
  /** `service/model`, as `acp models` lists it. */
  model: string;
  request: string;
  /** Files the question is about, relative to `root`. */
  files: string[];
  /** How long to wait for the answer. Without it: the client's own limit. */
  timeoutMs?: number;
}

export function unknownApiModel(model: string): Error {
  return new Error(`"${model}" is not an API-key model. Name it as <service>/<model>, where the service is one of: ${API_PROVIDERS.map(provider => provider.id).join(', ')}. See them with: acp models`);
}

// Files that hold keys never go into a prompt, even when named: acp keeps
// keys in `.env`, and its data folder holds the server's access token
// (AGENTS.md rule 11). `.env.example` is meant to be shared.
const CREDENTIAL_FILE = /^\.env(?!\.example$)(\..*)?$/i;

// Opened without waiting (a named pipe with no writer would otherwise hold
// the open forever) and without following a link at the last step.
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * Opens a project file that may go to a model, refusing anything outside
 * the project, any key file and acp's data folder, under any name. The
 * checks are made on the path, then again on what was opened: if the path
 * was changed in between, the file opened is not the one checked.
 */
function openSendable(base: string, data: string, file: string): { fd: number; stat: fs.Stats; relative: string } {
  const outside = (target: string, folder = base) => { const relative = path.relative(folder, target); return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative); };
  const full = path.resolve(base, file);
  if (outside(full)) throw new Error(`${file} is outside the project, so it is not sent.`);
  let real: string;
  try { real = fs.realpathSync(full); } catch { throw new Error(`${file} does not exist in the project.`); }
  // Checked again after links are followed, so a link cannot reach out,
  // or reach a key file under another name.
  if (outside(real)) throw new Error(`${file} is outside the project, so it is not sent.`);
  const keyFile = () => new Error(`${file} holds keys or acp's own data, so it is never sent to a model.`);
  if ([full, real].some(target => CREDENTIAL_FILE.test(path.basename(target)) || !outside(target, data))) throw keyFile();
  const fd = fs.openSync(real, OPEN_FLAGS);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${file} is not a file.`);
    // A hard link is the same file under another name, and nothing tells
    // which name is the key file's, so a file with more than one is refused.
    if (stat.nlink > 1) throw new Error(`${file} has more than one name (a hard link), so acp cannot be sure it holds no keys; it is never sent to a model.`);
    let now: fs.Stats;
    try { now = fs.statSync(fs.realpathSync(full)); } catch { throw new Error(`${file} changed while acp was reading it; nothing was sent.`); }
    if (now.ino !== stat.ino || now.dev !== stat.dev) throw new Error(`${file} changed while acp was reading it; nothing was sent.`);
    return { fd, stat, relative: path.relative(base, real).split(path.sep).join('/') };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

const realOr = (folder: string) => { try { return fs.realpathSync(folder); } catch { return path.resolve(folder); } };

/**
 * Project memory goes into the prompt too, so its files get the same checks
 * as named files: `.acp/knowledge.md` linked to `.env` would send the key.
 */
function checkMemoryFiles(root: string, dataDir: string): void {
  const base = fs.realpathSync(root);
  const data = realOr(dataDir);
  const rulesDir = path.join(base, '.acp', 'rules');
  let rules: string[] = [];
  try { rules = fs.readdirSync(rulesDir).filter(file => file.toLowerCase().endsWith('.md')); } catch { /* no rules */ }
  for (const file of ['.acp/knowledge.md', ...rules.map(rule => `.acp/rules/${rule}`)]) {
    try { fs.lstatSync(path.join(base, file)); } catch { continue; } // not there: nothing is read
    fs.closeSync(openSendable(base, data, file).fd);
  }
}

/** The named files, read within the limits, with their project-relative names. */
function readFiles(root: string, dataDir: string, files: string[]): { text: string; names: string[] } {
  const base = fs.realpathSync(root);
  const data = realOr(dataDir);
  let total = 0;
  const parts: string[] = [];
  const names: string[] = [];
  for (const file of files) {
    const { fd, stat, relative } = openSendable(base, data, file);
    try {
      // Only the part that is sent is read, so a large file costs no more than its limit.
      const wanted = Math.max(0, Math.min(FILE_LIMIT, TOTAL_LIMIT - total, stat.size));
      const buffer = Buffer.alloc(wanted);
      let got = 0;
      while (got < wanted) {
        const read = fs.readSync(fd, buffer, got, wanted - got, got);
        if (read === 0) break;
        got += read;
      }
      total += got;
      const cut = got < stat.size ? `\n[cut: ${stat.size - got} more bytes not sent]` : '';
      parts.push(`## ${relative}\n\`\`\`\n${buffer.subarray(0, got).toString('utf8')}${cut}\n\`\`\``);
      names.push(relative);
    } finally {
      fs.closeSync(fd);
    }
  }
  return { text: parts.length ? `# Files\n${parts.join('\n\n')}\n` : '', names };
}

export async function answerQuestion(input: QuestionInput, deps: { store: KeyStore; fetch?: FetchLike; signal?: AbortSignal }): Promise<ChatResult & { provider: string; model: string }> {
  const found = splitApiModel(input.model);
  if (!found) throw unknownApiModel(input.model);
  const files = readFiles(input.root, input.dataDir, input.files);
  checkMemoryFiles(input.root, input.dataDir);
  const memory = renderBundle(resolveMemory({
    project: loadProjectMemory(input.root),
    user: loadUserMemory(input.dataDir),
    // The names as resolved, so `docs/../src/a.ts` gets the rules for `src/a.ts`.
    files: files.names,
    request: input.request,
  }));
  const system = 'You answer questions about a software project. You cannot run commands or change files; answer from what you are given, and say when it is not enough.';
  const prompt = composePrompt(input.request, [memory, files.text].filter(Boolean).join('\n'));
  const result = await chat(found.provider, await deps.store.credentials(found.provider), found.model, [
    { role: 'system', content: system },
    { role: 'user', content: prompt },
  ], { fetch: deps.fetch, signal: deps.signal, timeoutMs: input.timeoutMs });
  return { ...result, provider: found.provider.id, model: found.model };
}
