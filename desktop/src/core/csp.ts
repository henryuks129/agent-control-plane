// The Content Security Policy the app puts on every answer from acp's server.
//
// Scripts come only from acp's own origin, plus the page's own inline
// scripts, allowed by their hashes. The hashes are worked out from the
// bundled index.html when the app starts, so a change to the web app needs
// no change here, and an inline script injected later never runs.

import { createHash } from 'node:crypto';

/** CSP source expressions for each inline `<script>` (one without `src`) in `html`. */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(match[1])) continue;
    // The HTML parser turns CRLF and lone CR into LF before a browser hashes
    // the script, and Git on Windows checks the page out with CRLF.
    const text = match[2].replace(/\r\n?/g, '\n');
    hashes.push(`'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`);
  }
  return hashes;
}

export function contentSecurityPolicy(scriptHashes: string[]): string {
  return [
    "default-src 'self'",
    `script-src ${["'self'", ...scriptHashes].join(' ')}`,
    // React sets styles through the DOM, which CSP allows; inline style
    // attributes in the HTML are allowed too, as they cannot run code.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
}
