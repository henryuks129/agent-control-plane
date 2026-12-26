// Each service's models, from the cache while it is fresh, else asked again.
// Shared by `acp models`, the app's Settings page and routing, so all three
// see the same list.

import { cachedModels, saveModels } from './cache.js';
import { listModels, type FetchLike } from './client.js';
import { API_PROVIDERS, type ApiProvider } from './providers.js';
import { credentialTag, type KeyStore } from './store.js';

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
  // Services are independent; ask them all at once. Each one's failure,
  // even in finding whether it has a key, is its own and not the listing's.
  const found = await Promise.all(API_PROVIDERS.map(async (provider): Promise<ProviderModels | undefined> => {
    try {
      if (!(await inUse(provider, options))) return undefined;
      const credentials = await options.store.credentials(provider);
      // A list fetched for other credentials (another key or account) is not this one's.
      const tag = credentialTag(credentials);
      const cached = options.refresh ? undefined : cachedModels(options.dataDir, provider.id, now(), undefined, tag);
      if (cached) return { provider, models: cached.models, at: cached.at };
      const models = await listModels(provider, credentials, options.fetch);
      const at = now();
      // Kept only while the key that listed them is still the saved one.
      await options.store.whileSaved(provider, credentials, () => saveModels(options.dataDir, provider.id, models, at, tag));
      return { provider, models, at };
    } catch (error) {
      return { provider, models: [], error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return found.filter((entry): entry is ProviderModels => Boolean(entry));
}
