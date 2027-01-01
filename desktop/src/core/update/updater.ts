// Finding an update: the latest release's signed list, then this install's
// own file in it. The installer comes from that version's own release, not
// "latest", so a release published in between cannot mix two versions.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { checkManifest, installerFor, UntrustedList, UpdateRefused, type InstallKind, type Manifest, type UpdateFile } from './manifest.js';

/** The update for this install, and the signed list as it came, to check again just before installing. */
export interface Found { manifest: Manifest; file: UpdateFile; url: string; signed: { bytes: Buffer; signature: string } }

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

/** This build has no update key, so it never checks: nothing is fetched or offered. */
export class NoUpdateKey extends Error { constructor() { super('This copy of acp has no update key built in, so it does not update itself'); } }

/** The update for this install, or null when there is nothing newer. Throws UpdateRefused for anything wrong. */
export async function findUpdate(options: FindOptions): Promise<Found | null> {
  // Nothing is fetched without a key, even when the person asks: no list could be trusted.
  if (Object.keys(options.keys).length === 0) {
    if (options.quietWithoutKeys) return null;
    throw new NoUpdateKey();
  }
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
  return { manifest, file, url: `${options.feed}/download/v${manifest.version}/${file.name}`, signed: { bytes, signature } };
}

/** Fetches a small file (the list and its signature), refusing anything large. */
export async function fetchSmall(url: string, limit = 1024 * 1024): Promise<Buffer> {
  if (!url.startsWith('https://') && !url.startsWith('http://127.0.0.1:')) throw new UpdateRefused('Updates are checked over https only');
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  // A server error, or a release without the list, says nothing about trust: a plain error, only logged.
  if (!response.ok) throw new Error(`acp could not read ${url.split('/').pop()} (${response.status})`);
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

/**
 * Checks `file`, the very file about to be installed, again: the list's
 * signature against the keys built in, then the file's size and hash
 * against that list. Run just before installing, so a check made when the
 * download finished is not the only one.
 */
export async function verifyInstaller(file: string, found: Found, keys: Readonly<Record<string, string>>, current: string): Promise<void> {
  const manifest = checkManifest(found.signed.bytes, found.signed.signature, keys, current);
  const entry = manifest.files.find(candidate => candidate.name === found.file.name);
  if (!entry || entry.size !== found.file.size || entry.sha256 !== found.file.sha256) throw new UpdateRefused('The update list no longer names this installer');
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) { size += (chunk as Buffer).length; hash.update(chunk as Buffer); }
  if (size !== entry.size || hash.digest('hex') !== entry.sha256) throw new UpdateRefused(`${entry.name} changed after it was downloaded; it was not installed`);
}

/**
 * Whether a failed check is shown to the person. When they asked, always.
 * Otherwise only a list this app cannot trust (an unknown key, a bad
 * signature): a copy that can no longer trust its updates must say so, or
 * it would stay on its version unseen. A network or server failure, or a
 * release that lacks a file, is only logged.
 */
export function tellPerson(error: unknown, asked: boolean): boolean {
  return asked || error instanceof UntrustedList;
}
