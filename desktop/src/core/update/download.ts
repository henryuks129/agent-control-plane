// Downloads one installer and keeps it only when it is whole and matches the
// signed update list. It is written under a .part name first, so a cut or
// wrong download never sits under the real name.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UpdateFile } from './manifest.js';
import { UpdateRefused } from './manifest.js';

export interface DownloadOptions {
  /** Plain http, only for tests on this computer. */
  allowHttp?: boolean;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/** Waits until the file can take more, or has failed; leaves no listener behind. */
function drained(out: fs.WriteStream): Promise<void> {
  return new Promise<void>(resolve => {
    const done = () => { out.off('drain', done); out.off('error', done); resolve(); };
    out.once('drain', done);
    out.once('error', done);
  });
}

/**
 * The response, trying the connection up to three times. A failure before
 * anything arrives is often a kept-alive connection the server had already
 * closed; once bytes have arrived, a cut download is never retried.
 */
async function connect(url: string, signal: AbortSignal, given?: AbortSignal): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try { return await fetch(url, { redirect: 'follow', signal }); } catch (error) {
      if (attempt >= 3 || signal.aborted || given?.aborted) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * attempt));
    }
  }
}

/** Saves `file` from `url` into `dir`; returns its path. */
export async function download(url: string, dir: string, file: UpdateFile, options: DownloadOptions = {}): Promise<string> {
  if (!url.startsWith('https://') && !(options.allowHttp && url.startsWith('http://'))) throw new UpdateRefused('Updates are downloaded over https only');
  const final = path.join(dir, file.name);
  const part = `${final}.part`;
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.createWriteStream(part, { mode: 0o600 });
  // A failed write (a full disk, say) fails the download; one queued when it is given up on is no error.
  let writeFailed: Error | undefined;
  out.on('error', error => { writeFailed ??= error; });
  const hash = createHash('sha256');
  let done = 0;
  // Stopping early (too large, cancelled) also ends the request, so nothing keeps arriving.
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  try {
    const response = await connect(url, signal, options.signal);
    // A server's answer, not the file's contents: a plain error.
    if (!response.ok || !response.body) throw new Error(`The download failed (${response.status})`);
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      done += chunk.length;
      // Stops as soon as there is more than the list says, rather than filling the disk.
      if (done > file.size) throw new UpdateRefused(`${file.name} is larger than its size in the update list`);
      if (writeFailed) throw writeFailed;
      hash.update(chunk);
      if (!out.write(chunk)) await drained(out);
      options.onProgress?.(done, file.size);
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
    if (writeFailed) throw writeFailed;
    if (done !== file.size) throw new UpdateRefused(`${file.name} did not download in full (${done} of ${file.size} bytes); check the size in the update list`);
    if (hash.digest('hex') !== file.sha256) throw new UpdateRefused(`${file.name} does not match its hash in the update list`);
    fs.renameSync(part, final);
    return final;
  } catch (error) {
    stop.abort();
    // The stream may not have opened its file yet; removed only once it has
    // closed, or the file would appear after the removal.
    if (!out.closed) await new Promise<void>(resolve => { out.once('close', () => resolve()); out.destroy(); });
    fs.rmSync(part, { force: true });
    throw error;
  }
}
