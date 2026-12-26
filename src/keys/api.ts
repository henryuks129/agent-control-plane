// The Settings page's API for keys and models, under `/api/app`:
//
//   GET  /keys                    each service: where its key is kept, masked
//   POST /keys/:id                save a key ({ key, extra }), then test it
//   POST /keys/:id/test           test the saved key
//   POST /keys/:id/remove         forget the key
//   GET  /models[?refresh=1]      every saved service's models
//
// The server behind it already checks the access token and the host, and
// the caller checks that a write is JSON from acp's own pages. A key comes
// in and is never sent back out: answers carry where it is kept and at
// most its last four characters.

import { cachedModels, forgetModelsAfterRemoval, saveModels } from './cache.js';
import { testProvider, type FetchLike } from './client.js';
import { providerModels } from './models.js';
import { opencodeModel } from './opencode.js';
import { apiProviderById, type ApiProvider } from './providers.js';
import { redact } from './redact.js';
import { credentialTag, type KeyEntry, type KeyStore } from './store.js';
import type { ApiModelsResponse, KeyInfo, KeysResponse, KeyTestResponse } from '../app/contracts.js';

export interface KeysApiDeps {
  store: KeyStore;
  fetch?: FetchLike;
}

export class KeysApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function info(entry: KeyEntry, dataDir: string): KeyInfo {
  const { provider } = entry;
  // Only a list fetched with the credentials saved now: another account's list and check time are not this key's.
  const cached = cachedModels(dataDir, provider.id, new Date(), Infinity, entry.tag);
  return {
    id: provider.id,
    name: provider.name,
    local: provider.local,
    keyRequired: provider.keyRequired,
    source: entry.source,
    masked: entry.masked,
    extra: entry.extra,
    capabilities: provider.capabilities,
    docs: provider.docs,
    notInDocs: provider.notInDocs ?? [],
    models: cached ? cached.models.length : null,
    checkedAt: cached ? cached.at.toISOString() : null,
  };
}

async function one(provider: ApiProvider, dataDir: string, deps: KeysApiDeps): Promise<KeyInfo> {
  const entry = (await deps.store.describe()).find(candidate => candidate.provider.id === provider.id)!;
  return info(entry, dataDir);
}

async function test(provider: ApiProvider, dataDir: string, deps: KeysApiDeps, given?: { key: string; extra: Record<string, string> }): Promise<KeyTestResponse> {
  // A key just saved is the one tested, not whatever is saved by the time
  // the test runs; its list is kept only while it is still the saved one.
  const credentials = given ?? await deps.store.credentials(provider);
  const result = await testProvider(provider, credentials, deps.fetch);
  if (result.ok) await deps.store.whileSaved(provider, credentials, () => saveModels(dataDir, provider.id, result.models, new Date(), credentialTag(credentials)));
  return {
    provider: await one(provider, dataDir, deps),
    ok: result.ok,
    models: result.ok ? result.models : [],
    error: result.ok ? null : result.error,
    note: result.ok ? result.unchecked ?? null : null,
  };
}

function stringField(value: unknown, field: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new KeysApiError(400, `${field} must be a string`);
  return value.trim();
}

/** Answers a keys or models request, or returns undefined when the path is not one of them. */
export async function keysApi(method: string, parts: string[], input: Record<string, unknown>, query: URLSearchParams, dataDir: string, deps: KeysApiDeps): Promise<unknown | undefined> {
  const [area, ref, action] = parts;
  if (area === 'models' && !ref && method === 'GET') {
    const found = await providerModels({ dataDir, store: deps.store, fetch: deps.fetch, refresh: query.get('refresh') === '1' });
    return {
      models: found.flatMap(entry => entry.models.map(id => ({ provider: entry.provider.id, id, name: `${entry.provider.id}/${id}`, opencode: opencodeModel(`${entry.provider.id}/${id}`) }))),
      errors: found.filter(entry => entry.error).map(entry => ({ provider: entry.provider.id, error: entry.error! })),
    } satisfies ApiModelsResponse;
  }
  if (area !== 'keys') return undefined;
  if (method === 'GET' && !ref) return { providers: (await deps.store.describe()).map(entry => info(entry, dataDir)) } satisfies KeysResponse;
  if (method !== 'POST' || !ref) return undefined;

  const provider = apiProviderById(ref);
  if (!provider) throw new KeysApiError(404, `No service called "${ref}"`);
  if (!action) {
    const key = stringField(input.key, 'key');
    const extra: Record<string, string> = {};
    if (input.extra !== undefined) {
      if (!input.extra || typeof input.extra !== 'object' || Array.isArray(input.extra)) throw new KeysApiError(400, 'extra must be an object');
      for (const [name, value] of Object.entries(input.extra)) extra[name] = stringField(value, name);
    }
    for (const setting of provider.extra ?? []) if (!extra[setting.env]) throw new KeysApiError(400, `${provider.name} needs its ${setting.label} as well`);
    if (!key && provider.keyRequired) throw new KeysApiError(400, `Paste the ${provider.name} key`);
    if (key) {
      try { await deps.store.save(provider, key, extra); }
      catch (error) {
        // The store's reasons name no key, but a message is redacted all the same.
        throw new KeysApiError(400, redact(error instanceof Error ? error.message : String(error), [key, ...Object.values(extra)]));
      }
    }
    return test(provider, dataDir, deps, key ? { key, extra } : undefined);
  }
  if (action === 'test') return test(provider, dataDir, deps);
  if (action === 'remove') {
    let note: string | undefined;
    const result = await deps.store.remove(provider, () => { note = forgetModelsAfterRemoval(dataDir, provider.id); });
    if (result.failed.length) throw new KeysApiError(500, `Could not remove the ${provider.name} key from ${result.failed.map(failure => failure.source).join(' and ')}: ${result.failed.map(failure => failure.error).join('; ')}`);
    // The list goes with the key; one that cannot be cleared does not undo the removal, but Settings is told.
    return { provider: await one(provider, dataDir, deps), removed: result.removed, environment: result.environment, ...(note ? { note } : {}) };
  }
  return undefined;
}
