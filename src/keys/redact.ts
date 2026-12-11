// Removes keys from text before it is shown, logged or stored (AGENTS.md
// rule 11). A service's error can echo the key it was sent, and a network
// error can quote the address, so every error from a provider passes here.

const PATTERNS: RegExp[] = [
  /(Bearer\s+)[^\s"',]+/gi,
  /((?:x-goog-api-key|x-api-key|api-key|authorization)["']?\s*[:=]\s*["']?)[^\s"',&]+/gi,
  /([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"']+/gi,
];

export function redact(text: string, secrets: Array<string | undefined> = []): string {
  let clean = text;
  // Longest first, so a key that contains another is removed whole.
  for (const secret of secrets.filter((value): value is string => Boolean(value && value.length >= 4)).sort((a, b) => b.length - a.length)) {
    clean = clean.split(secret).join('[redacted]');
  }
  for (const pattern of PATTERNS) clean = clean.replace(pattern, '$1[redacted]');
  return clean;
}

/** An error whose message has been through `redact`, and the HTTP status when there was one. */
export class ProviderError extends Error {
  constructor(message: string, secrets: Array<string | undefined>, public status?: number) {
    super(redact(message, secrets));
    this.name = 'ProviderError';
  }
}

/**
 * Writes output a line at a time with the secrets removed. A key never holds
 * a line break, so a key split across two pieces of output is always whole
 * within its line by the time the line is written.
 */
export function lineRedactor(secrets: Array<string | undefined>, write: (text: string) => void): { write(chunk: string): void; end(): void } {
  let pending = '';
  return {
    write(chunk) {
      pending += chunk;
      const end = pending.lastIndexOf('\n');
      if (end < 0) return;
      write(redact(pending.slice(0, end + 1), secrets));
      pending = pending.slice(end + 1);
    },
    end() {
      if (pending) write(redact(pending, secrets));
      pending = '';
    },
  };
}
