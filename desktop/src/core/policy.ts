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

export interface PermissionAsk {
  /** The address of the page that asks. */
  url: string | undefined;
  /** False for a page shown inside another one. */
  mainFrame: boolean;
  /** For `media`: `audio` is the microphone, `video` the camera. */
  media: readonly (string | undefined)[];
}

/**
 * No permission is granted until a feature needs one and ADR-0010 says so.
 * Voice input needs the microphone, so acp's own page gets that and no more.
 */
export function permissionAllowed(permission: string, asks: PermissionAsk, origin: string | undefined): boolean {
  if (permission !== 'media' || !origin || !asks.url || !asks.mainFrame) return false;
  return asks.media.length > 0 && asks.media.every(kind => kind === 'audio') && navigation(asks.url, origin) === 'allow';
}

/** Only the app's current renderer may use its instance credential. */
export function authorizeDesktopRequest(target: string, origin: string | undefined, sender: number | undefined, window: number | undefined): boolean {
 return Boolean(origin && window !== undefined && sender === window && navigation(target, origin) === 'allow');
}

/**
 * Whether a response came from the server this launch started. Checking the
 * health answer is not enough: if that server exits, another local program
 * can take its port before the window loads, and its page would be shown as
 * acp's. Every answer from acp names the launch's instance.
 */
export function answeredByInstance(headers: Record<string, string[] | string> | undefined, instance: string): boolean {
  const found = Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === 'x-acp-instance').flatMap(([, value]) => Array.isArray(value) ? value : [value]);
  return found.length === 1 && found[0] === instance;
}

/**
 * What to do with a response before it reaches the window. `acp`: the
 * current server answered it, so it gets the app's policy. `cancel`: it came
 * from a port acp used, but not from the server that is current and running
 * now (one stopped or being replaced, or another program that took the port).
 * `other`: none of acp's origins.
 */
export function responseVerdict(target: string, current: { origin: string; instance: string; gone?: boolean } | undefined, retired: ReadonlySet<string>, headers: Record<string, string[] | string> | undefined): 'acp' | 'cancel' | 'other' {
  let origin: string;
  try { origin = new URL(target).origin; } catch { return 'other'; }
  // `gone` is set the moment the server exits; its exit message can come a second later.
  if (current && origin === current.origin) return !current.gone && answeredByInstance(headers, current.instance) ? 'acp' : 'cancel';
  return retired.has(origin) ? 'cancel' : 'other';
}

/**
 * Whether a request may leave the app. A page left from a stopped or exited
 * server must not reach its port: another program may hold it now, and
 * refusing its answer later cannot take back an upload or a prompt.
 */
export function requestAllowed(target: string, current: { origin: string; gone?: boolean } | undefined, retired: ReadonlySet<string>): boolean {
  let origin: string;
  try { origin = new URL(target).origin; } catch { return true; }
  if (current && origin === current.origin) return !current.gone;
  return !retired.has(origin);
}
