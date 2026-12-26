// The last model list each service gave, kept in acp's data folder so the
// commands and the app do not ask every service on every call. It holds
// model names only, never a key.

import fs from 'node:fs';
import path from 'node:path';
import { withFileLock } from './store.js';

// Services add models every few weeks, not every hour; a day keeps lists
// current without asking on each view. `acp models --refresh` asks now.
export const MODELS_FRESH_MS = 24 * 60 * 60_000;

// `tag` names the credentials that fetched the list (a one-way hash, never
// the key), so a list fetched for one key or account is not shown for another.
interface Entry { models: string[]; at: string; tag?: string }

const fileOf = (dataDir: string) => path.join(dataDir, 'api-models.json');

function readAll(dataDir: string): Record<string, Entry> {
  try {
    const value = JSON.parse(fs.readFileSync(fileOf(dataDir), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// Every change reads the whole file and writes it back, so changes from two
// acps are made one at a time: otherwise one could write back an old copy
// and bring back a list another had just removed with its key.
function change(dataDir: string, edit: (all: Record<string, Entry>) => boolean): void {
  fs.mkdirSync(dataDir, { recursive: true });
  withFileLock(fileOf(dataDir), () => {
    const all = readAll(dataDir);
    if (edit(all)) saveAll(dataDir, all);
  });
}

export function saveModels(dataDir: string, provider: string, models: string[], now: Date = new Date(), tag?: string): void {
  change(dataDir, all => { all[provider] = { models, at: now.toISOString(), ...(tag ? { tag } : {}) }; return true; });
}

/** Drops a service's list. With nothing to drop it takes no lock, so a read-only data folder is no failure. */
export function forgetModels(dataDir: string, provider: string): void {
  if (!(provider in readAll(dataDir))) return;
  change(dataDir, all => (provider in all ? (delete all[provider], true) : false));
}

/** `forgetModels`, for after a key is removed: the removal stands whatever happens here, so a failure is a note, not an error. */
export function forgetModelsAfterRemoval(dataDir: string, provider: string): string | undefined {
  try { forgetModels(dataDir, provider); return undefined; }
  catch (error) { return `The saved model list could not be cleared: ${error instanceof Error ? error.message : String(error)}`; }
}

function saveAll(dataDir: string, all: Record<string, Entry>): void {
  fs.mkdirSync(dataDir, { recursive: true });
  // Written whole and then moved, so a reader never sees half a file.
  const temp = `${fileOf(dataDir)}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(all, null, 2));
  fs.renameSync(temp, fileOf(dataDir));
}

/** The cached list while it is fresh, or undefined. `maxAgeMs` Infinity: any list ever fetched. With `tag`, only a list fetched with those credentials. */
export function cachedModels(dataDir: string, provider: string, now: Date = new Date(), maxAgeMs: number = MODELS_FRESH_MS, tag?: string): { models: string[]; at: Date } | undefined {
  const entry = readAll(dataDir)[provider];
  if (!entry || !Array.isArray(entry.models)) return undefined;
  if (tag !== undefined && entry.tag !== tag) return undefined;
  const at = new Date(entry.at);
  if (Number.isNaN(at.getTime()) || now.getTime() - at.getTime() > maxAgeMs) return undefined;
  return { models: entry.models.filter((model): model is string => typeof model === 'string'), at };
}
