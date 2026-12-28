// macOS updates without an Apple certificate. The new app arrives as the
// release's .zip, downloaded by the app itself, so it carries no quarantine
// mark and Gatekeeper does not stop it; the signed update list is what makes
// it trustworthy. The app bundle cannot be replaced while it runs (its
// helpers start from it), so a small script waits for the app to quit,
// swaps the bundles, and puts the old one back if the swap fails.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { UpdateRefused } from './manifest.js';
import { startDetached } from './install.js';

const run = promisify(execFile);

/** Why this copy of the app cannot replace itself, or null when it can. */
export function macRefusal(appPath: string, writable: (dir: string) => boolean): string | null {
  // An app opened straight from Downloads runs from a read-only copy macOS makes.
  if (appPath.includes('/AppTranslocation/')) return 'acp is running from a temporary copy macOS made. Move acp to the Applications folder, open it from there, and update again.';
  if (!writable(path.dirname(appPath))) return `acp cannot replace itself in ${path.dirname(appPath)}: that folder is not writable for you.`;
  return null;
}

export const canWrite = (dir: string) => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } };

/**
 * Unpacks the downloaded .zip into `dir` (a folder from privateDir, which
 * only this user can change) and checks it is that version of acp. Returns
 * the staged app; what is moved into place is what was checked.
 */
export async function stageMacUpdate(zip: string, appPath: string, version: string, dir: string): Promise<string> {
  try {
    // ditto keeps the bundle's links, modes and extended attributes as the zip holds them.
    await run('ditto', ['-x', '-k', zip, dir]);
    const staged = path.join(dir, path.basename(appPath));
    if (!fs.existsSync(staged)) throw new UpdateRefused(`The update holds no ${path.basename(appPath)}`);
    const plist = path.join(staged, 'Contents', 'Info.plist');
    const read = async (key: string) => (await run('plutil', ['-extract', key, 'raw', '-o', '-', plist])).stdout.trim();
    if (await read('CFBundleIdentifier') !== 'org.runacp.desktop') throw new UpdateRefused('The update is not acp');
    const staged_version = await read('CFBundleShortVersionString');
    if (staged_version !== version) throw new UpdateRefused(`The update is ${staged_version}, not ${version}`);
    return staged;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * The swap, as sh. Arguments: the app's process id, the app, the staged
 * app, a log file, the command that opens an app, and (for tests) a command
 * that says whether the new app has started. Each step is a rename; the old
 * app is kept until the new one is running, and put back if it never starts.
 */
export function macSwapScript(): string {
  return `#!/bin/sh
pid="$1"; app="$2"; staged="$3"; log="$4"; opener="$5"; check="$6"
old="$app.acp-old"
note() { printf '%s\\n' "$*" >> "$log"; }
# Whether a process runs from the new app, for up to 20 seconds.
started() {
  if [ -n "$check" ]; then "$check" "$app"; return; fi
  i=0
  while [ $i -lt 200 ]; do pgrep -f "^$app/Contents/MacOS/" >/dev/null 2>&1 && return 0; sleep 0.1; i=$((i+1)); done
  return 1
}
# Wait up to a minute for the app to quit.
i=0
while kill -0 "$pid" 2>/dev/null && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
if kill -0 "$pid" 2>/dev/null; then note "acp did not quit; the update was not installed, and the old app was kept"; exit 1; fi
rm -rf "$old"
if [ -d "$staged" ] && mv "$app" "$old"; then
  if mv "$staged" "$app"; then
    "$opener" "$app"
    if started; then
      rm -rf "$old"
      note "updated"
    else
      pkill -f "^$app/Contents/MacOS/" 2>/dev/null
      rm -rf "$app.acp-failed"
      mv "$app" "$app.acp-failed" && mv "$old" "$app" && rm -rf "$app.acp-failed"
      note "the new app did not start; the old app was put back"
      "$opener" "$app"
    fi
  else
    mv "$old" "$app"
    note "the new app could not be moved into place; the old app was kept"
    "$opener" "$app"
  fi
else
  note "the update was not there to install; the old app was kept"
  "$opener" "$app"
fi
rm -rf "$(dirname "$staged")"
# The script is written for one update only.
rm -f "$0"
`;
}

/** Writes the swap script into `scriptDir` (a private folder) and starts it, detached, so it outlives the app. */
export async function startMacSwap(scriptDir: string, pid: number, appPath: string, staged: string, log: string): Promise<void> {
  const script = path.join(scriptDir, 'acp-update-swap.sh');
  fs.writeFileSync(script, macSwapScript(), { mode: 0o700 });
  await startDetached('/bin/sh', [script, String(pid), appPath, staged, log, '/usr/bin/open']);
}

/** The .app bundle this process runs from, from its executable's path. */
export function appBundle(exePath: string): string | null {
  const at = exePath.indexOf('.app/Contents/MacOS/');
  return at === -1 ? null : exePath.slice(0, at + 4);
}

/**
 * One digest for everything in an unpacked app: each entry's path, type and
 * mode, each file's contents and each link's target. Taken when the app is
 * unpacked from the checked .zip, and again just before the swap starts, so
 * a change in between stops the update.
 */
export async function bundleDigest(root: string): Promise<string> {
  const digest = createHash('sha256');
  const walk = async (relative: string): Promise<void> => {
    const full = path.join(root, relative);
    const stat = fs.lstatSync(full);
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isSymbolicLink()) digest.update(`L\0${relative}\0${mode}\0${fs.readlinkSync(full)}\0`);
    else if (stat.isDirectory()) {
      digest.update(`D\0${relative}\0${mode}\0`);
      for (const name of fs.readdirSync(full).sort()) await walk(path.join(relative, name));
    } else if (stat.isFile()) {
      const file = createHash('sha256');
      for await (const chunk of fs.createReadStream(full)) file.update(chunk as Buffer);
      digest.update(`F\0${relative}\0${mode}\0${file.digest('hex')}\0`);
    } else throw new UpdateRefused(`The update holds something that is not a file, folder or link: ${relative}`);
  };
  await walk('');
  return digest.digest('hex');
}
