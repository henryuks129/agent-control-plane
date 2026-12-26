// Model services reached with an API key, one entry per service.
//
// Everything specific to a service is here, so the code that lists models,
// tests keys and runs chats reads these fields and never a service's name
// (AGENTS.md rule 10). Adding a service means adding one entry.
//
// Each address and route was read in the service's own documentation; the
// pages are in `docs`. Where the documentation does not show a route that
// acp uses, `notInDocs` says so, so the gap stays visible instead of being
// presented as checked.

/** How the key is sent. */
export type AuthStyle =
  /** `Authorization: Bearer <key>`. */
  | 'bearer'
  /** Gemini's own routes: the key in the `x-goog-api-key` header, so it never sits in an address that may be logged. */
  | 'goog-header';

/** How a model list answers. */
export type ListFormat =
  /** `{ data: [{ id }] }`. */
  | 'openai'
  /** `{ models: [{ name: 'models/x', supportedGenerationMethods }], nextPageToken }`. */
  | 'gemini'
  /** `{ success, result: [{ name }] }`. */
  | 'cloudflare';

export interface Capabilities {
  chat: boolean;
  /** Function calling, as documented for the service. Some models may still lack it. */
  tools: boolean;
  /** Image input, as documented for the service. Usually only some of its models. */
  vision: boolean;
  /** Server-sent events with `stream: true`. */
  streaming: boolean;
}

/** A setting that is not the key but is needed with it, such as an account ID. */
export interface ExtraSetting {
  env: string;
  label: string;
}

export interface ApiProvider {
  id: string;
  name: string;
  /** The OpenAI-compatible base address. `{NAME}` is replaced with that extra setting. */
  baseUrl: string;
  /** Overrides `baseUrl` when set, for a local server on another port or computer. */
  baseUrlEnv?: string;
  /** The variable the key is kept under, as the service's own docs name it where they do. */
  keyEnv: string;
  /** False for local servers: they answer without a key. */
  keyRequired: boolean;
  auth: AuthStyle;
  extra?: ExtraSetting[];
  models: {
    /** A full address, or a path on `baseUrl`. Missing when the service documents no list. */
    route?: string;
    format: ListFormat;
    /** Fixed query parameters for the list. */
    query?: Record<string, string>;
    auth?: AuthStyle;
    /** The documented model names, for a service with no list route. */
    fixed?: string[];
  };
  /** A route that only checks the key, when the model list does not need one. */
  keyCheck?: string;
  /** Path of the chat route on `baseUrl`. */
  chatRoute: string;
  capabilities: Capabilities;
  /** True when the service runs on this computer. */
  local: boolean;
  docs: string[];
  /** Routes acp uses that the pages in `docs` do not show. */
  notInDocs?: string[];
}

export const API_PROVIDERS: readonly ApiProvider[] = [
  {
    id: 'nvidia', name: 'NVIDIA NIM',
    baseUrl: 'https://integrate.api.nvidia.com/v1', keyEnv: 'NVIDIA_API_KEY', keyRequired: true, auth: 'bearer',
    models: { route: '/models', format: 'openai' },
    chatRoute: '/chat/completions',
    // Vision depends on the model; the chat schema read has text-only messages.
    capabilities: { chat: true, tools: true, vision: false, streaming: true },
    local: false,
    docs: ['https://docs.api.nvidia.com/nim/reference/llm-apis', 'https://docs.api.nvidia.com/nim/reference/moonshotai-kimi-k2-instruct-infer'],
    notInDocs: ['GET /v1/models'],
  },
  {
    id: 'cloudflare', name: 'Cloudflare Workers AI',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1', keyEnv: 'CLOUDFLARE_API_TOKEN', keyRequired: true, auth: 'bearer',
    extra: [{ env: 'CLOUDFLARE_ACCOUNT_ID', label: 'Account ID' }],
    // Model Search, filtered to chat models. Its result items are not
    // described in the reference, so `name` (with `id` as a fallback) is read.
    models: { route: 'https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/models/search', format: 'cloudflare', query: { task: 'Text Generation', per_page: '100' } },
    chatRoute: '/chat/completions',
    // The compatibility page states none of these for chat completions.
    capabilities: { chat: true, tools: false, vision: false, streaming: false },
    local: false,
    docs: ['https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/', 'https://developers.cloudflare.com/api/resources/ai/subresources/models/methods/list/'],
    notInDocs: ['the fields of each Model Search result'],
  },
  {
    id: 'xai', name: 'xAI Grok',
    baseUrl: 'https://api.x.ai/v1', keyEnv: 'XAI_API_KEY', keyRequired: true, auth: 'bearer',
    models: { route: '/models', format: 'openai' },
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: false,
    docs: ['https://docs.x.ai/docs/api-reference', 'https://docs.x.ai/docs/models'],
    // The reference documents the Responses API and an OpenAI SDK base address.
    notInDocs: ['POST /v1/chat/completions', 'GET /v1/models'],
  },
  {
    id: 'moonshot', name: 'Moonshot Kimi',
    baseUrl: 'https://api.moonshot.ai/v1', keyEnv: 'MOONSHOT_API_KEY', keyRequired: true, auth: 'bearer',
    models: { route: '/models', format: 'openai' },
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: false,
    docs: ['https://platform.moonshot.ai/docs/api/chat', 'https://platform.moonshot.ai/docs/api/list-models.md'],
  },
  {
    id: 'zai', name: 'Z.ai GLM',
    // The general API. A GLM Coding Plan key works only on its own address
    // and the plan limits it to supported tools, so it is not offered here.
    baseUrl: 'https://api.z.ai/api/paas/v4', keyEnv: 'ZAI_API_KEY', keyRequired: true, auth: 'bearer',
    // No list route is documented; these are the names the chat reference lists.
    models: { format: 'openai', fixed: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2', 'glm-5.1', 'glm-5', 'glm-4.7', 'glm-4.6'] },
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: false,
    docs: ['https://docs.z.ai/api-reference/introduction', 'https://docs.z.ai/api-reference/llm/chat-completion'],
  },
  {
    id: 'gemini', name: 'Google Gemini API',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY', keyRequired: true, auth: 'bearer',
    // The native list says which models generate text, which the
    // compatible one does not.
    models: { route: 'https://generativelanguage.googleapis.com/v1beta/models', format: 'gemini', query: { pageSize: '1000' }, auth: 'goog-header' },
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: false,
    docs: ['https://ai.google.dev/gemini-api/docs/openai', 'https://ai.google.dev/api/models', 'https://ai.google.dev/gemini-api/docs/api-key'],
  },
  {
    id: 'openrouter', name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', keyRequired: true, auth: 'bearer',
    models: { route: '/models', format: 'openai' },
    // The model list answers without a key, so a test asks about the key itself.
    keyCheck: '/key',
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: false,
    docs: ['https://openrouter.ai/docs/api-reference/overview', 'https://openrouter.ai/docs/api/api-reference/models/get-models', 'https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key'],
  },
  {
    id: 'kilo', name: 'Kilo Gateway',
    baseUrl: 'https://ai-gateway.kilo.ai/api/v1', keyEnv: 'KILO_API_KEY', keyRequired: true, auth: 'bearer',
    models: { route: '/models', format: 'openai' },
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: false,
    docs: ['https://kilo.ai/docs/gateway/api-reference', 'https://kilo.ai/docs/gateway/authentication'],
  },
  {
    id: 'ollama', name: 'Ollama (local)',
    baseUrl: 'http://127.0.0.1:11434/v1', baseUrlEnv: 'ACP_OLLAMA_URL', keyEnv: 'OLLAMA_API_KEY', keyRequired: false, auth: 'bearer',
    models: { route: '/models', format: 'openai' },
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: true,
    docs: ['https://docs.ollama.com/api/openai-compatibility', 'https://docs.ollama.com/faq'],
  },
  {
    id: 'lmstudio', name: 'LM Studio (local)',
    baseUrl: 'http://127.0.0.1:1234/v1', baseUrlEnv: 'ACP_LMSTUDIO_URL', keyEnv: 'LM_API_TOKEN', keyRequired: false, auth: 'bearer',
    models: { route: '/models', format: 'openai' },
    chatRoute: '/chat/completions',
    capabilities: { chat: true, tools: true, vision: true, streaming: true },
    local: true,
    docs: ['https://lmstudio.ai/docs/developer/openai-compat', 'https://lmstudio.ai/docs/developer/core/authentication'],
  },
];

export function apiProviderById(id: string): ApiProvider | undefined {
  return API_PROVIDERS.find(provider => provider.id === id);
}

/**
 * Reads `provider/model`. The provider ends at the first slash; the model
 * keeps the rest, since many services name models `maker/model`.
 */
export function splitApiModel(name: string): { provider: ApiProvider; model: string } | undefined {
  const slash = name.indexOf('/');
  if (slash <= 0 || slash === name.length - 1) return undefined;
  const provider = apiProviderById(name.slice(0, slash));
  return provider ? { provider, model: name.slice(slash + 1) } : undefined;
}
