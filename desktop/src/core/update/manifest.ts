// acp-update.json: the release's version and the size and SHA-256 of each
// installer, signed with Ed25519. Its signature is what lets an unsigned app
// trust what it downloads: every file must match the list, and only a key
// built into the app can sign the list.

import { createPublicKey, verify } from 'node:crypto';

export interface UpdateFile { name: string; size: number; sha256: string }
export interface Manifest { version: string; key: string; notes?: string; files: UpdateFile[] }

/** Why an update was not taken; the app keeps running as it is. */
export class UpdateRefused extends Error {}

/** A list signed with a key this app does not know, or not signed as it says: this copy cannot take updates. */
export class UntrustedList extends UpdateRefused {}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const FILE_NAME = /^acp-[a-z0-9-]+\.(zip|exe|AppImage|deb|dmg)$/;

/** Whether version `a` comes after `b`. Unreadable versions are never newer. */
export function newer(a: string, b: string): boolean {
  const x = VERSION.exec(a);
  const y = VERSION.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  // 1.0.0 comes after 1.0.0-beta. Two pre-releases compare part by part,
  // as semantic versioning says: numbers by number, below words, and more
  // parts after fewer, so beta.10 comes after beta.9.
  if (!x[4] || !y[4]) return !x[4] && Boolean(y[4]);
  const a1 = x[4].split('.');
  const b1 = y[4].split('.');
  for (let i = 0; i < Math.max(a1.length, b1.length); i++) {
    if (a1[i] === undefined || b1[i] === undefined) return b1[i] === undefined;
    if (a1[i] === b1[i]) continue;
    const an = /^\d+$/.test(a1[i]);
    const bn = /^\d+$/.test(b1[i]);
    if (an && bn) return Number(a1[i]) > Number(b1[i]);
    if (an !== bn) return bn;
    return a1[i] > b1[i];
  }
  return false;
}

// An Ed25519 public key in SubjectPublicKeyInfo form is this prefix and the 32 raw bytes.
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * The update list, if it is signed by a key in `keys` and names a version
 * newer than `current`. Throws UpdateRefused otherwise.
 */
export function checkManifest(bytes: Buffer, signature: string, keys: Readonly<Record<string, string>>, current: string): Manifest {
  let parsed: Partial<Manifest>;
  try { parsed = JSON.parse(bytes.toString('utf8')) as Partial<Manifest>; } catch { throw new UpdateRefused('The update list is not readable'); }
  const raw = typeof parsed.key === 'string' && Object.hasOwn(keys, parsed.key) ? keys[parsed.key] : undefined;
  // After the signing key changes, a copy that never ran a release holding both keys ends here (docs/guides/updates.md).
  if (!raw) throw new UntrustedList(`The update list is signed with a key this app does not know (${String(parsed.key)}). To keep getting updates, download acp once from its releases page and install it over this copy.`);
  const sig = Buffer.from(signature.trim(), 'base64');
  const signedBy = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(raw, 'base64')]), format: 'der', type: 'spki' });
  // The signature covers the exact bytes, so nothing is trusted before this passes.
  if (sig.length !== 64 || !verify(null, bytes, signedBy, sig)) throw new UntrustedList('The update list’s signature is wrong');
  if (typeof parsed.version !== 'string' || !VERSION.test(parsed.version)) throw new UpdateRefused('The update list names no version');
  if (!newer(parsed.version, current)) throw new UpdateRefused(`${parsed.version} is not newer than ${current}`);
  const files = parsed.files;
  if (!Array.isArray(files) || files.length === 0 || !files.every(file => file && typeof file.name === 'string' && FILE_NAME.test(file.name)
    && Number.isSafeInteger(file.size) && file.size > 0 && typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256))) {
    throw new UpdateRefused('The update list’s file list is not valid');
  }
  return { version: parsed.version, key: parsed.key as string, ...(typeof parsed.notes === 'string' ? { notes: parsed.notes } : {}), files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
}

export type InstallKind = 'mac-app' | 'nsis' | 'appimage' | 'deb';

/** The release file that updates this kind of install, or null where none does. */
export function installerFor(platform: NodeJS.Platform, arch: string, kind: InstallKind): string | null {
  const a = arch === 'x64' || arch === 'arm64' ? arch : null;
  if (!a) return null;
  if (platform === 'darwin' && kind === 'mac-app') return a === 'arm64' ? 'acp-mac-apple-silicon.zip' : 'acp-mac-intel.zip';
  if (platform === 'win32' && kind === 'nsis') return `acp-windows-${a}.exe`;
  if (platform === 'linux' && kind === 'appimage') return `acp-linux-${a}.AppImage`;
  if (platform === 'linux' && kind === 'deb') return `acp-linux-${a}.deb`;
  return null;
}
