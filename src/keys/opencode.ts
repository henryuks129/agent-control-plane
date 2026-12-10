// Runs an API-key model through OpenCode, for work that needs tools: edits
// and sessions. acp's own runner only answers questions.
//
// OpenCode takes extra settings as JSON in OPENCODE_CONFIG_CONTENT. The
// provider goes there with its address, and its key as `{env:NAME}`, a
// reference OpenCode fills from its own environment. So the key is only in
// the environment of the OpenCode process: never an argument (the process
// list shows those), never in a file, never in the prompt.
//
// Checked with OpenCode 1.19.6: the inline settings are merged with the
// person's own, and a model name may hold slashes.

import { baseUrlOf } from './client.js';
import { apiProviderById, type ApiProvider } from './providers.js';
import type { KeyStore } from './store.js';

/** Provider names in OpenCode start with this, so they never clash with the person's own. */
export const OPENCODE_PREFIX = 'acp-';

export interface OpencodeLaunch {
  /** Variables to add to OpenCode's environment for this run only. */
  env: Record<string, string>;
}

/** `acp-nvidia/meta/llama-4` for `nvidia/meta/llama-4`. */
export const opencodeModel = (apiModel: string) => `${OPENCODE_PREFIX}${apiModel}`;

function split(model: string): { provider: ApiProvider; model: string } | undefined {
  if (!model.startsWith(OPENCODE_PREFIX)) return undefined;
  const rest = model.slice(OPENCODE_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  const provider = apiProviderById(rest.slice(0, slash));
  return provider ? { provider, model: rest.slice(slash + 1) } : undefined;
}

/**
 * The environment OpenCode needs to run `model`, or undefined when the model
 * is not one of acp's API-key models and OpenCode should run as it is.
 */
export async function opencodeLaunch(model: string | undefined, store: KeyStore, env: NodeJS.ProcessEnv = process.env): Promise<OpencodeLaunch | undefined> {
  const found = model ? split(model) : undefined;
  if (!found) return undefined;
  const { provider } = found;
  const credentials = await store.credentials(provider);
  if (provider.keyRequired && !credentials.key) throw new Error(`No key is saved for ${provider.name}. Add one with: acp keys add ${provider.id}`);
  const id = `${OPENCODE_PREFIX}${provider.id}`;
  const settings = {
    provider: {
      [id]: {
        npm: '@ai-sdk/openai-compatible',
        name: `${provider.name} (acp)`,
        options: {
          baseURL: baseUrlOf(provider, credentials, env),
          ...(credentials.key ? { apiKey: `{env:${provider.keyEnv}}` } : {}),
        },
        models: { [found.model]: { name: found.model } },
      },
    },
  };
  return {
    env: {
      ...(credentials.key ? { [provider.keyEnv]: credentials.key } : {}),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(settings),
    },
  };
}
