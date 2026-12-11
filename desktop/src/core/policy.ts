// Where the window may go and what the page may ask for.
//
// The window shows acp's own server and nothing else. A link to any other
// web page opens in the person's browser; anything that is not http or https
// (file:, javascript:, data:, custom app schemes) is refused, so a page an
// agent wrote cannot open local files or other apps.

export type Navigation = 'allow' | 'external' | 'deny';

export function navigation(target: string, origin: string): Navigation {
  let url: URL;
  try { url = new URL(target); } catch { return 'deny'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'deny';
  // A user name or password in a link is a common way to disguise its host.
  if (url.username || url.password) return 'deny';
  return url.origin === origin ? 'allow' : 'external';
}

/**
 * No permission is granted until a feature needs one and ADR-0010 says so
 * (voice input will need the microphone).
 */
export function permissionAllowed(_permission: string): boolean {
  return false;
}

/** Only the app's current renderer may use its instance credential. */
export function authorizeDesktopRequest(target: string, origin: string | undefined, sender: number | undefined, window: number | undefined): boolean {
 return Boolean(origin && window !== undefined && sender === window && navigation(target, origin) === 'allow');
}
