// The desktop app never asks a person to type a command. An error that tells
// a terminal user which command to run also carries the app's own words and
// a code; the app's page turns the code into a button that does the step.

export interface AppText { code: string; app: string }

export function forApp<E extends Error>(error: E, code: string, app: string): E & AppText {
  return Object.assign(error, { code, app });
}

/** What the app API sends for an error: its app words and code when it has them. */
export function appError(error: unknown): { error: string; code?: string } {
  const app = (error as Partial<AppText> | undefined)?.app;
  if (typeof app === 'string') return { error: app, code: (error as AppText).code };
  return { error: error instanceof Error ? error.message : String(error) };
}
