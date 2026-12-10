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
}

export function unknownApiModel(model: string): Error {
  return new Error(`"${model}" is not an API-key model. Name it as <service>/<model>, where the service is one of: ${API_PROVIDERS.map(provider => provider.id).join(', ')}. See them with: acp models`);
}

function readFiles(root: string, files: string[]): string {
  const base = fs.realpathSync(root);
  let total = 0;
  const parts: string[] = [];
  for (const file of files) {
    const outside = (target: string) => { const relative = path.relative(base, target); return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative); };
    const full = path.resolve(base, file);
    if (outside(full)) throw new Error(`${file} is outside the project, so it is not sent.`);
    let real: string;
    try { real = fs.realpathSync(full); } catch { throw new Error(`${file} does not exist in the project.`); }
    // Checked again after links are followed, so a link cannot reach out either.
    if (outside(real)) throw new Error(`${file} is outside the project, so it is not sent.`);
    const relative = path.relative(base, real);
    if (!fs.statSync(real).isFile()) throw new Error(`${file} is not a file.`);
    const bytes = fs.readFileSync(real);
    const shown = bytes.subarray(0, Math.max(0, Math.min(FILE_LIMIT, TOTAL_LIMIT - total)));
    total += shown.length;
    const cut = shown.length < bytes.length ? `\n[cut: ${bytes.length - shown.length} more bytes not sent]` : '';
    parts.push(`## ${relative.split(path.sep).join('/')}\n\`\`\`\n${shown.toString('utf8')}${cut}\n\`\`\``);
  }
  return parts.length ? `# Files\n${parts.join('\n\n')}\n` : '';
}

export async function answerQuestion(input: QuestionInput, deps: { store: KeyStore; fetch?: FetchLike; signal?: AbortSignal }): Promise<ChatResult & { provider: string; model: string }> {
  const found = splitApiModel(input.model);
  if (!found) throw unknownApiModel(input.model);
  const files = readFiles(input.root, input.files);
  const memory = renderBundle(resolveMemory({
    project: loadProjectMemory(input.root),
    user: loadUserMemory(input.dataDir),
    files: input.files,
    request: input.request,
  }));
  const system = 'You answer questions about a software project. You cannot run commands or change files; answer from what you are given, and say when it is not enough.';
  const prompt = composePrompt(input.request, [memory, files].filter(Boolean).join('\n'));
  const result = await chat(found.provider, await deps.store.credentials(found.provider), found.model, [
    { role: 'system', content: system },
    { role: 'user', content: prompt },
  ], { fetch: deps.fetch, signal: deps.signal });
  return { ...result, provider: found.provider.id, model: found.model };
}
