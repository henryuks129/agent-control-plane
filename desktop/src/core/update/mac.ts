// macOS updates without an Apple certificate. The new app arrives as the
// release's .zip, downloaded by the app itself, so it carries no quarantine
// mark and Gatekeeper does not stop it; the signed update list is what makes
// it trustworthy. The app bundle cannot be replaced while it runs (its
// helpers start from it), so a small script waits for the app to quit,
// swaps the bundles, and puts the old one back if the swap fails.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { UpdateRefused } from './manifest.js';

const run = promisify(execFile);

/** Why this copy of the app cannot replace itself, or null when it can. */
export function macRefusal(appPath: string, writable: (dir: string) => boolean): string | null {
  // An app opened straight from Downloads runs from a read-only copy macOS makes.
  if (appPath.includes('/AppTranslocation/')) return 'acp is running from a temporary copy macOS made. Move acp to the Applications folder, open it from there, and update again.';
  if (!writable(path.dirname(appPath))) return `acp cannot replace itself in ${path.dirname(appPath)}: that folder is not writable for you.`;
  return null;
}

export const canWrite = (dir: string) => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } };

/** The folder the new app is unpacked in: beside the app, so the swap is a rename on one disk. */
export const stagingDir = (appPath: string) => path.join(path.dirname(appPath), '.acp-update');

/** Unpacks the downloaded .zip beside the app and checks it is that version of acp. Returns the staged app. */
export async function stageMacUpdate(zip: string, appPath: string, version: string): Promise<string> {
  const dir = stagingDir(appPath);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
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
 * app, a log file, and the command that opens an app. Each step is a rename
 * on one disk; the old app is kept until the new one is in place.
 */
export function macSwapScript(): string {
  return `#!/bin/sh
pid="$1"; app="$2"; staged="$3"; log="$4"; opener="$5"
old="$app.acp-old"
note() { printf '%s\\n' "$*" >> "$log"; }
# Wait up to a minute for the app to quit.
i=0
while kill -0 "$pid" 2>/dev/null && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
if kill -0 "$pid" 2>/dev/null; then note "acp did not quit; the update was not installed, and the old app was kept"; exit 1; fi
rm -rf "$old"
if [ -d "$staged" ] && mv "$app" "$old"; then
  if mv "$staged" "$app"; then
    rm -rf "$old"
    note "updated"
  else
    mv "$old" "$app"
    note "the new app could not be moved into place; the old app was kept"
  fi
else
  note "the update was not there to install; the old app was kept"
fi
rm -rf "$(dirname "$staged")"
"$opener" "$app"
# The script is written for one update only.
rm -f "$0"
`;
}

/** Writes the swap script and starts it, detached, so it outlives the app. */
export function startMacSwap(scriptDir: string, pid: number, appPath: string, staged: string, log: string): void {
  const script = path.join(scriptDir, 'acp-update-swap.sh');
  fs.writeFileSync(script, macSwapScript(), { mode: 0o700 });
  spawn('/bin/sh', [script, String(pid), appPath, staged, log, '/usr/bin/open'], { detached: true, stdio: 'ignore' }).unref();
}

/** The .app bundle this process runs from, from its executable's path. */
export function appBundle(exePath: string): string | null {
  const at = exePath.indexOf('.app/Contents/MacOS/');
  return at === -1 ? null : exePath.slice(0, at + 4);
}
