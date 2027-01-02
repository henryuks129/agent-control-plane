// The `keys` and `models` commands. Like the other commands they return text
// and an exit code, so tests and the app can call them.
//
// A key is typed at a hidden prompt or piped in, never given as an
// argument: arguments stay in the shell's history and show in the process
// list.

import { allowRouting, denyRouting } from './allow.js';
import { forgetModelsAfterRemoval, saveModels } from './cache.js';
import { testProvider, type FetchLike } from './client.js';
import { providerModels } from './models.js';
import { API_PROVIDERS, apiProviderById, type ApiProvider } from './providers.js';
import { credentialTag, type KeyStore } from './store.js';

export const KEYS_USAGE = `Key commands:
  acp keys                      each service: whether a key is saved, and where
  acp keys add <service>        save a key (asked for at a hidden prompt) and test it
  acp keys remove <service>     forget the key
  acp keys test [<service>]     check each saved key with its service
  acp keys allow                let this folder's .acp/routing.json choose API-key models
  acp keys deny                 take that back
  acp models [<service>] [--refresh]
                                each service's models, as service/model (kept for a day; --refresh asks now)
Services: ${API_PROVIDERS.map(provider => provider.id).join(', ')}
Use a model with: acp run api --model <service/model> "<question>"  (add --edit to let it change files through OpenCode)`;

export interface KeysDeps {
  store: KeyStore;
  fetch?: FetchLike;
  /** Asks for a value without showing it. */
  readSecret: (prompt: string) => Promise<string>;
  now?: () => Date;
  /** The folder `acp keys allow` and `deny` act on. Defaults to where acp started. */
  root?: string;
  /** Where the permission is kept. Defaults to ~/.acp. */
  stateDir?: string;
}

type Result = { output: string; exitCode: number };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function unknown(id: string | undefined): Result {
  return { output: `${id ? `No service called "${id}". ` : ''}Use one of: ${API_PROVIDERS.map(provider => provider.id).join(', ')}`, exitCode: 1 };
}

async function list(store: KeyStore): Promise<Result> {
  const entries = await store.describe();
  const rows = entries.map(entry => {
    const where = entry.source ? `saved (${entry.source}) ${entry.masked}`.trim()
      : entry.provider.keyRequired ? 'no key' : 'no key needed';
    const missing = entry.extra.filter(setting => !setting.set).map(setting => setting.env);
    return [entry.provider.id, entry.provider.name, where + (entry.source && missing.length ? `; missing ${missing.join(', ')}` : '')];
  });
  const widths = [0, 1].map(column => Math.max(...rows.map(row => row[column].length)));
  return { output: [...rows.map(row => `${row[0].padEnd(widths[0] + 2)}${row[1].padEnd(widths[1] + 2)}${row[2]}`), '', 'Add one with: acp keys add <service>'].join('\n'), exitCode: 0 };
}

async function add(provider: ApiProvider, dataDir: string, deps: KeysDeps): Promise<Result> {
  const key = (await deps.readSecret(`${provider.name} API key${provider.keyRequired ? '' : ' (optional; press Enter to skip)'}: `)).trim();
  const extra: Record<string, string> = {};
  for (const setting of provider.extra ?? []) {
    const value = (await deps.readSecret(`${setting.label} (${setting.env}): `)).trim();
    if (!value) return { output: `No ${setting.label} was given, so nothing was saved.`, exitCode: 1 };
    extra[setting.env] = value;
  }
  const lines: string[] = [];
  if (key) {
    try {
      const where = await deps.store.save(provider, key, extra);
      lines.push(`Saved the ${provider.name} key in the ${where === 'keychain' ? 'system keychain' : `${where} file`}.`);
    } catch (error) {
      return { output: error instanceof Error ? error.message : String(error), exitCode: 1 };
    }
  } else if (provider.keyRequired) {
    return { output: 'No key was given, so nothing was saved.', exitCode: 1 };
  } else {
    lines.push(`${provider.name} needs no key.`);
  }
  // Tested at once, so a mistyped key is found now and not in the middle of a run.
  // The key just given is the one tested, not whatever is saved by the
  // time the test runs; its list is kept only while it is still the saved one.
  const given = key ? { key, extra } : await deps.store.credentials(provider);
  const tested = await testProvider(provider, given, deps.fetch);
  if (!tested.ok) {
    lines.push(`Test failed: ${tested.error}`);
    return { output: lines.join('\n'), exitCode: 1 };
  }
  const at = (deps.now ?? (() => new Date()))();
  await deps.store.whileSaved(provider, given, () => saveModels(dataDir, provider.id, tested.models, at, credentialTag(given)));
  lines.push(tested.unchecked ?? `Test passed: ${plural(tested.models.length, 'model')}. See them with: acp models ${provider.id}`);
  return { output: lines.join('\n'), exitCode: 0 };
}

async function test(only: ApiProvider[] | undefined, deps: KeysDeps): Promise<Result> {
  const chosen = only ?? (await Promise.all(API_PROVIDERS.map(async provider => (await deps.store.read(provider.keyEnv) ? provider : undefined)))).filter((provider): provider is ApiProvider => Boolean(provider));
  if (chosen.length === 0) return { output: 'No keys are saved. Add one with: acp keys add <service>', exitCode: 0 };
  const results = await Promise.all(chosen.map(async provider => ({ provider, result: await testProvider(provider, await deps.store.credentials(provider), deps.fetch) })));
  const lines = results.map(({ provider, result }) => result.ok
    ? `${provider.id}: ok, ${plural(result.models.length, 'model')}${result.unchecked ? ` (${result.unchecked})` : ''}`
    : `${provider.id}: failed: ${result.error}`);
  return { output: lines.join('\n'), exitCode: results.every(({ result }) => result.ok) ? 0 : 1 };
}

async function models(args: string[], dataDir: string, deps: KeysDeps): Promise<Result> {
  const named = args.filter(arg => !arg.startsWith('--'));
  for (const id of named) if (!apiProviderById(id)) return unknown(id);
  const found = await providerModels({ dataDir, store: deps.store, fetch: deps.fetch, now: deps.now, refresh: args.includes('--refresh'), only: named.length ? named : undefined });
  if (found.length === 0) return { output: 'No keys are saved, so there are no models to list. Add one with: acp keys add <service>', exitCode: 0 };
  const lines: string[] = [];
  for (const entry of found) {
    if (entry.error) { lines.push(`${entry.provider.id}: could not list models: ${entry.error}`); continue; }
    lines.push(`${entry.provider.name} (${plural(entry.models.length, 'model')})`);
    for (const model of entry.models) lines.push(`  ${entry.provider.id}/${model}`);
  }
  return { output: lines.join('\n'), exitCode: found.some(entry => entry.error) ? 1 : 0 };
}

export async function runKeysCommand(command: string, args: string[], where: { dataDir: string }, deps: KeysDeps): Promise<Result> {
  const named = args.find(arg => !arg.startsWith('--'));
  if (command === 'keys:list') return list(deps.store);
  if (command === 'keys:add') {
    const provider = named ? apiProviderById(named) : undefined;
    return provider ? add(provider, where.dataDir, deps) : unknown(named);
  }
  if (command === 'keys:remove') {
    const provider = named ? apiProviderById(named) : undefined;
    if (!provider) return unknown(named);
    let cacheNote: string | undefined;
    const result = await deps.store.remove(provider, () => { cacheNote = forgetModelsAfterRemoval(where.dataDir, provider.id); });
    const where_ = (source: string) => (source === 'keychain' ? 'the system keychain' : `the ${source} file`);
    const lines: string[] = [];
    if (result.removed.length) lines.push(`Removed the ${provider.name} key from ${result.removed.map(where_).join(' and ')}.`);
    for (const failure of result.failed) lines.push(`Could not remove it from ${where_(failure.source)}: ${failure.error}`);
    // A key in the shell's own environment is not acp's to remove.
    if (result.environment) lines.push(`${provider.keyEnv} is still set in your shell, so acp will keep using it until you unset it.`);
    if (!lines.length) lines.push(`No ${provider.name} key was saved.`);
    if (cacheNote) lines.push(cacheNote);
    return { output: lines.join('\n'), exitCode: result.failed.length ? 1 : 0 };
  }
  if (command === 'keys:test') {
    if (!named) return test(undefined, deps);
    const provider = apiProviderById(named);
    return provider ? test([provider], deps) : unknown(named);
  }
  if (command === 'keys:allow') {
    try {
      const real = allowRouting(deps.root ?? process.cwd(), deps.stateDir);
      return { output: `${real}/.acp/routing.json may now choose API-key models, which use your saved keys and are paid per request. Take it back with: acp keys deny`, exitCode: 0 };
    } catch (error) { return { output: `Could not allow it: ${error instanceof Error ? error.message : String(error)}`, exitCode: 1 }; }
  }
  if (command === 'keys:deny') {
    try {
      const real = denyRouting(deps.root ?? process.cwd(), deps.stateDir);
      return { output: `${real}/.acp/routing.json can no longer choose API-key models. A model you name with --model still runs.`, exitCode: 0 };
    } catch (error) { return { output: `Could not take it back: ${error instanceof Error ? error.message : String(error)}`, exitCode: 1 }; }
  }
  if (command === 'models:list') return models(args, where.dataDir, deps);
  return { output: KEYS_USAGE, exitCode: 1 };
}
