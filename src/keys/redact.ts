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
 * `redact` for the last of some output: text that ends part way through a
 * key (a run stopped while printing it) has that part hidden too.
 */
export function redactFinal(text: string, secrets: Array<string | undefined>): string {
  let clean = redact(text, secrets);
  for (const key of secrets.filter((value): value is string => Boolean(value && value.length >= 4))) {
    for (let length = Math.min(key.length - 1, clean.length); length > 0; length--) {
      if (clean.endsWith(key.slice(0, length))) { clean = `${clean.slice(0, clean.length - length)}[redacted]`; break; }
    }
  }
  return clean;
}

// An unfinished line longer than this is shown in pieces rather than held.
const PENDING_LIMIT = 64 * 1024;

/**
 * Writes output a line at a time with the secrets removed. A key never holds
 * a line break, so a key split across two pieces of output is whole within
 * its line by the time the line is written.
 *
 * A very long line is shown in pieces: everything but a tail as long as the
 * longest key, redacted first, so a key that crosses the cut is either whole
 * in the part shown (and removed) or wholly in the tail kept back. When the
 * output ends, a tail that could be the start of a key is hidden, and
 * anything written after the end is dropped.
 */
export function lineRedactor(secrets: Array<string | undefined>, write: (text: string) => void): { write(chunk: string): void; end(): void } {
  const keys = secrets.filter((value): value is string => Boolean(value && value.length >= 4));
  const keep = Math.max(0, ...keys.map(key => key.length - 1));
  let pending = '';
  let closed = false;
  return {
    write(chunk) {
      if (closed) return;
      // Only the new piece is searched, so a long line costs its length once.
      const end = chunk.lastIndexOf('\n');
      if (end >= 0) {
        write(redact(pending + chunk.slice(0, end + 1), secrets));
        pending = chunk.slice(end + 1);
      } else {
        pending += chunk;
      }
      if (pending.length > PENDING_LIMIT) {
        const clean = redact(pending, secrets);
        // Redaction can shorten the text below the tail kept back; a
        // negative cut would count from the end and show part of a key.
        const cut = Math.max(0, clean.length - keep);
        write(clean.slice(0, cut));
        pending = clean.slice(cut);
      }
    },
    end() {
      if (closed) return;
      closed = true;
      if (!pending) return;
      // The run stopped part way through a key: hide the part that came.
      write(redactFinal(pending, keys));
      pending = '';
    },
  };
}
