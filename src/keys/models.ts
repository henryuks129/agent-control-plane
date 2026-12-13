// Each service's models, from the cache while it is fresh, else asked again.
// Shared by `acp models`, the app's Settings page and routing, so all three
// see the same list.

import { cachedModels, saveModels } from './cache.js';
import { listModels, type FetchLike } from './client.js';
import { API_PROVIDERS, type ApiProvider } from './providers.js';
import { stillSaved, type KeyStore } from './store.js';

export interface ProviderModels {
  provider: ApiProvider;
  models: string[];
  /** When the list was fetched; undefined when it could not be. */
  at?: Date;
  /** Redacted. Set when the list could not be fetched. */
  error?: string;
}

export interface ModelsOptions {
  dataDir: string;
  store: KeyStore;
  fetch?: FetchLike;
  now?: () => Date;
  /** Ask each service now, even when the cache is fresh. */
  refresh?: boolean;
  /** Only these services. Without it: every service with a key, and every local one already reached once. */
  only?: string[];
}

/** True when acp should ask this service without being told to. */
async function inUse(provider: ApiProvider, options: ModelsOptions): Promise<boolean> {
  if (options.only) return options.only.includes(provider.id);
  // A local server that was never reached is most likely not installed;
  // asking it on every listing would only add a failure to each one.
  if (provider.local && cachedModels(options.dataDir, provider.id, new Date(), Infinity)) return true;
  return Boolean(await options.store.read(provider.keyEnv));
}

export async function providerModels(options: ModelsOptions): Promise<ProviderModels[]> {
  const now = options.now ?? (() => new Date());
  const chosen: ApiProvider[] = [];
  for (const provider of API_PROVIDERS) if (await inUse(provider, options)) chosen.push(provider);
  // Services are independent; ask them all at once.
  return Promise.all(chosen.map(async (provider): Promise<ProviderModels> => {
    const cached = options.refresh ? undefined : cachedModels(options.dataDir, provider.id, now());
    if (cached) return { provider, models: cached.models, at: cached.at };
    try {
      const credentials = await options.store.credentials(provider);
      const models = await listModels(provider, credentials, options.fetch);
      const at = now();
      // Kept only while the key that listed them is still the saved one.
      if (await stillSaved(options.store, provider, credentials)) saveModels(options.dataDir, provider.id, models, at);
      return { provider, models, at };
    } catch (error) {
      return { provider, models: [], error: error instanceof Error ? error.message : String(error) };
    }
  }));
}
