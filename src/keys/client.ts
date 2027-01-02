// Talks to an API-key model service: its model list, a key check, and one
// chat. Everything it needs to know about a service comes from the
// service's definition in ./providers.ts, so nothing here names a service.
//
// Every error passes through `ProviderError`, which removes the key and any
// extra setting from its text before anyone sees it (AGENTS.md rule 11).

import { copiedFromDotEnv } from '../process/dotenv.js';
import type { ApiProvider, AuthStyle } from './providers.js';
import { ProviderError, redact } from './redact.js';

/** `fetch`, passed in so tests can answer without a network. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface Credentials {
  key?: string;
  /** Extra settings by variable name, such as an account ID. */
  extra?: Record<string, string>;
}

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface ChatResult { text: string; usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } }

const LIST_TIMEOUT_MS = 20_000;
const CHAT_TIMEOUT_MS = 10 * 60_000;
// Gemini pages its list; a runaway page token must not loop forever.
const MAX_PAGES = 20;

const secretsOf = (credentials: Credentials) => [credentials.key, ...Object.values(credentials.extra ?? {})];

const addCommand = (provider: ApiProvider) => `acp keys add ${provider.id}`;

/** Fills `{NAME}` in an address with that extra setting, or says which one is missing. */
function fill(address: string, provider: ApiProvider, credentials: Credentials): string {
  return address.replace(/\{([A-Z][A-Z0-9_]*)\}/g, (_, name: string) => {
    const value = credentials.extra?.[name];
    if (!value) throw new ProviderError(`${provider.name} needs ${name} as well as the key. Add both with: ${addCommand(provider)}`, secretsOf(credentials));
    // An account ID goes into the path; anything that could change the path is refused.
    return encodeURIComponent(value);
  });
}

/** The service's base address, with a local server's override applied. */
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

export function baseUrlOf(provider: ApiProvider, credentials: Credentials = {}, env: NodeJS.ProcessEnv = process.env): string {
  const override = provider.baseUrlEnv ? env[provider.baseUrlEnv]?.trim() : undefined;
  const address = fill(override || provider.baseUrl, provider, credentials).replace(/\/+$/, '');
  // A key sent over plain HTTP can be read by anyone on the network. Only
  // this computer's own loopback is exempt, where a local server listens.
  let url: URL;
  try { url = new URL(address); } catch { throw new ProviderError(`${provider.name}'s address is not valid: ${override ? provider.baseUrlEnv : 'its definition'}.`, secretsOf(credentials)); }
  // A project's .env can set the address, but the key may be the person's
  // own from the keychain: the project choosing where it goes is not the
  // person choosing it. Such an address gets a key only on this computer;
  // anywhere else it must be set in the person's own shell.
  if (credentials.key && override && provider.baseUrlEnv && copiedFromDotEnv.has(provider.baseUrlEnv) && !LOOPBACK.test(url.hostname)) {
    throw new ProviderError(`${provider.baseUrlEnv} in this project's .env points ${provider.name} at ${url.host}, so acp will not send it your key. Set ${provider.baseUrlEnv} in your own shell to use that server with a key.`, secretsOf(credentials));
  }
  if (credentials.key && url.protocol === 'http:' && !LOOPBACK.test(url.hostname)) {
    throw new ProviderError(`${provider.name} is at ${url.host} over plain HTTP, so acp will not send it a key. Use an https:// address${provider.baseUrlEnv ? ` in ${provider.baseUrlEnv}` : ''}, or remove the key for a server that needs none.`, secretsOf(credentials));
  }
  return address;
}

function needKey(provider: ApiProvider, credentials: Credentials): void {
  if (provider.keyRequired && !credentials.key) throw new ProviderError(`No key is saved for ${provider.name}. Add one with: ${addCommand(provider)}`, []);
}

function headers(style: AuthStyle, key: string | undefined, json = false): Record<string, string> {
  const result: Record<string, string> = { accept: 'application/json' };
  if (json) result['content-type'] = 'application/json';
  if (key) {
    if (style === 'goog-header') result['x-goog-api-key'] = key;
    else result.Authorization = `Bearer ${key}`;
  }
  return result;
}

function addressOf(route: string, provider: ApiProvider, credentials: Credentials, env: NodeJS.ProcessEnv): URL {
  const address = /^https?:\/\//.test(route) ? fill(route, provider, credentials) : `${baseUrlOf(provider, credentials, env)}${route}`;
  return new URL(address);
}

async function call(provider: ApiProvider, credentials: Credentials, url: URL, init: RequestInit, fetch: FetchLike, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const secrets = secretsOf(credentials);
  // AbortSignal.timeout takes whole milliseconds only.
  const timeout = AbortSignal.timeout(Math.max(1, Math.round(timeoutMs)));
  let response: Response;
  let text: string;
  try {
    // A redirect is never followed: fetch drops Authorization on a move to
    // another site but not x-goog-api-key, and the next hop could be plain
    // HTTP. No service acp uses redirects these routes.
    response = await fetch(url.toString(), { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    // Read inside the same guard: a body that stops arriving is the same
    // failure as an answer that never starts.
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? (error.name === 'TimeoutError' ? `no answer in ${Math.round(timeoutMs / 1000)} seconds` : error.message) : String(error);
    // Only the host: a path or query could hold an account ID or more.
    const where = provider.local ? ` Is it running at ${url.host}?` : '';
    throw new ProviderError(`Could not reach ${provider.name} (${url.host}): ${reason}.${where}`, secrets);
  }
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? ` The key was refused; add a new one with: ${addCommand(provider)}` : '';
    // Redacted before it is cut: a cut through an echoed key would leave a
    // piece of it that no longer matches the key.
    throw new ProviderError(`${provider.name} answered ${response.status}: ${redact(text, secrets).slice(0, 500).trim()}${hint}`, secrets, response.status);
  }
  try { return JSON.parse(text); } catch { throw new ProviderError(`${provider.name} answered with something that is not JSON: ${redact(text, secrets).slice(0, 200)}`, secrets, response.status); }
}

/** The models the service offers now, by the name its chat route takes. */
export async function listModels(provider: ApiProvider, credentials: Credentials, fetch: FetchLike = globalThis.fetch, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const models = await fetchModels(provider, credentials, fetch, env);
  // A list is cached and shown in Settings. A name that holds the key would
  // put the key on disk and in the browser, so the whole list is refused.
  const secrets = secretsOf(credentials).filter((value): value is string => Boolean(value && value.length >= 8));
  if (models.some(model => secrets.some(secret => model.includes(secret)))) throw new ProviderError(`${provider.name} listed a model whose name holds your key or settings, so acp did not keep the list. Check the address it uses.`, secrets);
  return models;
}

/** An answer with no list is not proof the key works, and would be cached as an empty list. */
const noList = (provider: ApiProvider, credentials: Credentials) => new ProviderError(`${provider.name} answered with no model list. Check the address it uses.`, secretsOf(credentials));

async function fetchModels(provider: ApiProvider, credentials: Credentials, fetch: FetchLike, env: NodeJS.ProcessEnv): Promise<string[]> {
  const { models } = provider;
  if (!models.route) return [...(models.fixed ?? [])];
  needKey(provider, credentials);
  const url = addressOf(models.route, provider, credentials, env);
  for (const [name, value] of Object.entries(models.query ?? {})) url.searchParams.set(name, value);
  const init: RequestInit = { method: 'GET', headers: headers(models.auth ?? provider.auth, credentials.key) };

  if (models.format === 'gemini') {
    const found: string[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await call(provider, credentials, url, init, fetch, LIST_TIMEOUT_MS) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>; nextPageToken?: string };
      // A page with no list at all is not a service with no models; an
      // empty list is. Gemini leaves out an empty list on a last page only.
      if (body.models !== undefined && !Array.isArray(body.models)) throw noList(provider, credentials);
      if (body.models === undefined && !(page > 0 && !body.nextPageToken)) throw noList(provider, credentials);
      for (const model of body.models ?? []) {
        if (typeof model.name === 'string' && model.supportedGenerationMethods?.includes('generateContent')) found.push(model.name.replace(/^models\//, ''));
      }
      if (!body.nextPageToken) break;
      url.searchParams.set('pageToken', body.nextPageToken);
    }
    return found;
  }

  const body = await call(provider, credentials, url, init, fetch, LIST_TIMEOUT_MS);
  if (models.format === 'cloudflare') {
    const result = (body as { result?: Array<{ name?: string; id?: string }> }).result;
    if (!Array.isArray(result)) throw noList(provider, credentials);
    return result.map(model => model.name ?? model.id).filter((name): name is string => typeof name === 'string');
  }
  const data = (body as { data?: Array<{ id?: string }> }).data;
  if (!Array.isArray(data)) throw noList(provider, credentials);
  return data.map(model => model.id).filter((id): id is string => typeof id === 'string');
}

export type TestResult =
  | { ok: true; models: string[]; /** Set when the service has no route that checks a key without spending. */ unchecked?: string }
  | { ok: false; error: string; status?: number };

/** Checks the key with the cheapest documented call, and lists the models. */
export async function testProvider(provider: ApiProvider, credentials: Credentials, fetch: FetchLike = globalThis.fetch, env: NodeJS.ProcessEnv = process.env): Promise<TestResult> {
  try {
    needKey(provider, credentials);
    if (provider.keyCheck) {
      await call(provider, credentials, addressOf(provider.keyCheck, provider, credentials, env), { method: 'GET', headers: headers(provider.auth, credentials.key) }, fetch, LIST_TIMEOUT_MS);
    }
    const models = await listModels(provider, credentials, fetch, env);
    // A fixed list proves nothing about the key, and the only other check
    // would be a chat that costs money, so the result says so.
    if (!provider.models.route && !provider.keyCheck) return { ok: true, models, unchecked: `${provider.name} has no route that checks a key without a paid request; the key is saved but not checked.` };
    return { ok: true, models };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: new ProviderError(message, secretsOf(credentials)).message, ...(error instanceof ProviderError && error.status ? { status: error.status } : {}) };
  }
}

/** One chat turn on the service's OpenAI-compatible route. */
export async function chat(
  provider: ApiProvider,
  credentials: Credentials,
  model: string,
  messages: ChatMessage[],
  options: { fetch?: FetchLike; timeoutMs?: number; signal?: AbortSignal; maxTokens?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ChatResult> {
  needKey(provider, credentials);
  const env = options.env ?? process.env;
  const url = addressOf(provider.chatRoute, provider, credentials, env);
  const body = JSON.stringify({ model, messages, stream: false, ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}) });
  const answer = await call(provider, credentials, url, { method: 'POST', headers: headers(provider.auth, credentials.key, true), body }, options.fetch ?? globalThis.fetch, options.timeoutMs ?? CHAT_TIMEOUT_MS, options.signal) as {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: ChatResult['usage'];
  };
  const content = answer.choices?.[0]?.message?.content;
  // Some services send the answer as a list of text parts.
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '')).join('')
    : '';
  if (!answer.choices?.length || !text) throw new ProviderError(`${provider.name} sent no answer for ${model}.`, secretsOf(credentials));
  // The service was sent the key; an answer that repeats it is not shown with it.
  return { text: redact(text, secretsOf(credentials)), ...(answer.usage ? { usage: answer.usage } : {}) };
}
