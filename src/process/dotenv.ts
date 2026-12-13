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

/**
 * One `.env` line as `NAME=value`, with spaces around either side allowed
 * and one pair of quotes removed; undefined for a blank line, a comment or
 * a line with no `=`. The config loader and the key store both read with
 * it, so a line one of them sees the other sees too.
 */
export function parseDotEnvLine(line: string): { name: string; value: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  const at = trimmed.indexOf('=');
  if (at < 0) return undefined;
  return { name: trimmed.slice(0, at).trim(), value: trimmed.slice(at + 1).trim().replace(/^['"]|['"]$/g, '') };
}
