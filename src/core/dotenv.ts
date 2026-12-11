// Names the config loader copied from `.env` into the process environment.
// Kept apart from the config so the key store can tell the file's values
// from the ones the person set in their shell.
export const copiedFromDotEnv = new Set<string>();

/**
 * Forgets a copy once its value leaves `.env` (a key removed or replaced),
 * so this process and the programs it starts stop using it. A value the
 * person set in their shell was never copied and is left alone.
 */
export function forgetDotEnvCopy(name: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!copiedFromDotEnv.delete(name)) return;
  delete env[name];
}

/**
 * The environment without the copies, for a child acp process that loads
 * `.env` itself: inherited, a copy would look like the shell's own value.
 */
export function withoutDotEnvCopies(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !copiedFromDotEnv.has(name)));
}
