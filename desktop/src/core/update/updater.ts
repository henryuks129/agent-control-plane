// Finding an update: the latest release's signed list, then this install's
// own file in it. The installer comes from that version's own release, not
// "latest", so a release published in between cannot mix two versions.

import { checkManifest, installerFor, UpdateRefused, type InstallKind, type Manifest, type UpdateFile } from './manifest.js';

export interface Found { manifest: Manifest; file: UpdateFile; url: string }

export interface FindOptions {
  feed: string;
  current: string;
  keys: Readonly<Record<string, string>>;
  platform: NodeJS.Platform;
  arch: string;
  kind: InstallKind;
  fetchBytes: (url: string) => Promise<Buffer>;
  /** With no key built in, say nothing: such a build never updates. */
  quietWithoutKeys?: boolean;
}

/** The update for this install, or null when there is nothing newer. Throws UpdateRefused for anything wrong. */
export async function findUpdate(options: FindOptions): Promise<Found | null> {
  if (options.quietWithoutKeys && Object.keys(options.keys).length === 0) return null;
  const list = `${options.feed}/latest/download/acp-update.json`;
  const bytes = await options.fetchBytes(list);
  const signature = (await options.fetchBytes(`${list}.sig`)).toString('utf8');
  let manifest: Manifest;
  try { manifest = checkManifest(bytes, signature, options.keys, options.current); } catch (error) {
    // The same or an older version is the usual answer, not a problem.
    if (error instanceof UpdateRefused && / is not newer than /.test(error.message)) return null;
    throw error;
  }
  const name = installerFor(options.platform, options.arch, options.kind);
  const file = name ? manifest.files.find(candidate => candidate.name === name) : undefined;
  if (!file) throw new UpdateRefused(`${manifest.version} has no installer for this computer (${name ?? `${options.platform} ${options.arch}`})`);
  return { manifest, file, url: `${options.feed}/download/v${manifest.version}/${file.name}` };
}

/** Fetches a small file (the list and its signature), refusing anything large. */
export async function fetchSmall(url: string, limit = 1024 * 1024): Promise<Buffer> {
  if (!url.startsWith('https://') && !url.startsWith('http://127.0.0.1:')) throw new UpdateRefused('Updates are checked over https only');
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new UpdateRefused(`acp could not read ${url.split('/').pop()} (${response.status})`);
  // Read as it arrives and stopped past the limit, so a huge file is never held whole.
  const parts: Buffer[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) break;
    size += next.value.length;
    if (size > limit) { await reader!.cancel(); throw new UpdateRefused('The update list is too large'); }
    parts.push(Buffer.from(next.value));
  }
  return Buffer.concat(parts);
}
