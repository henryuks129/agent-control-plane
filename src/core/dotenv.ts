// Names the config loader copied from `.env` into the process environment.
// Kept apart from the config so the key store can tell the file's values
// from the ones the person set in their shell.
export const copiedFromDotEnv = new Set<string>();
