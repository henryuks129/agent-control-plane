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
