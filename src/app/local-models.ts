// Finds the models Ollama can run on this computer, so the app can say how to
// use them. acp asks Ollama only what it has: it never starts Ollama,
// downloads a model or changes a settings file.

import type { CommandRunner } from '../providers/detect.js';
import { isOllamaCloud, type Model } from '../providers/registry.js';
import type { LocalModels } from './contracts.js';

const OLLAMA = 'http://127.0.0.1:11434';
const WAIT_MS = 1500;

/** The settings that make OpenCode offer these models, in the form its documentation gives for Ollama. */
export function openCodeConfig(models: string[]): string {
  return JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    provider: {
      ollama: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Ollama',
        options: { baseURL: 'http://localhost:11434/v1' },
        models: Object.fromEntries(models.map(name => [name, {}])),
      },
    },
  }, null, 2);
}

/** OpenCode's list with the models marked that the Ollama on this computer has (`names`), where OpenCode did not say where they are. */
export function markLocal(models: Model[], names: string[]): Model[] {
  const here = new Set(names.flatMap(name => [name, name.replace(/:latest$/, '')]).map(name => `ollama/${name}`));
  return models.map(model => (model.local === undefined && here.has(model.id) ? { ...model, local: true } : model));
}

export async function localModels(run: CommandRunner, ask: typeof fetch = fetch): Promise<LocalModels> {
  if ((await run('ollama', ['--version'])).missing) return { ollama: 'not-installed', models: [], openCodeConfig: null };
  try {
    const reply = await ask(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(WAIT_MS) });
    const { models } = await reply.json() as { models: Array<{ name: string }> };
    const names = models.map(model => model.name).filter(name => typeof name === 'string' && !isOllamaCloud(name));
    return { ollama: 'running', models: names, openCodeConfig: names.length ? openCodeConfig(names) : null };
  } catch {
    // Not answering, or something else is using its port.
    return { ollama: 'stopped', models: [], openCodeConfig: null };
  }
}
