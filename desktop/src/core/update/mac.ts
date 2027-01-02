// macOS updates without an Apple certificate. The new app arrives as the
// release's .zip, downloaded by the app itself, so it carries no quarantine
// mark and Gatekeeper does not stop it; the signed update list is what makes
// it trustworthy. The app bundle cannot be replaced while it runs (its
// helpers start from it), so a small script waits for the app to quit,
// swaps the bundles, and puts the old one back if the swap fails.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
    // The release's zip holds acp.app, whatever the installed copy is
    // called; placeBesideApp gives it the installed name.
    const staged = path.join(dir, 'acp.app');
    if (!fs.existsSync(staged)) throw new UpdateRefused('The update holds no acp.app');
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
 * Copies the checked app beside the installed one, as `<app>.acp-new`, so
 * the swap is two renames on one disk: a copy that runs out of room fails
 * here, while the old app is untouched and acp still runs. The copy must
 * have the digest the checked app had.
 */
export async function placeBesideApp(staged: string, appPath: string, digest: string): Promise<string> {
  const placed = `${appPath}.acp-new`;
  fs.rmSync(placed, { recursive: true, force: true });
  try {
    await run('ditto', [staged, placed]);
    if (await bundleDigest(placed) !== digest) throw new UpdateRefused('The copy of the update beside acp is not what was checked');
    return placed;
  } catch (error) {
    fs.rmSync(placed, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Before the swap: the version the new app must be, and a one-time value it
 * writes back once it is running. The swap waits for that value, not for a
 * process with the app's path: agent workers run from that path too.
 */
export function expectStart(dir: string, version: string): { file: string; nonce: string } {
  const nonce = randomBytes(16).toString('hex');
  const file = path.join(dir, 'update-started');
  fs.rmSync(file, { force: true });
  fs.writeFileSync(path.join(dir, 'update-pending.json'), JSON.stringify({ version, nonce }), { mode: 0o600 });
  return { file, nonce };
}

/** Called by the app as it starts: if it is the version an update installed, it says so, once. */
export function reportStart(dir: string, version: string): void {
  const pending = path.join(dir, 'update-pending.json');
  try {
    const { version: wanted, nonce } = JSON.parse(fs.readFileSync(pending, 'utf8')) as { version?: unknown; nonce?: unknown };
    if (wanted !== version || typeof nonce !== 'string') return;
    fs.writeFileSync(path.join(dir, 'update-started'), nonce, { mode: 0o600 });
    fs.rmSync(pending, { force: true });
  } catch { /* no update was waiting for this start */ }
}

/**
 * An extended regular expression for the app's own main process and nothing
 * else: the path is escaped (an app may be named "acp (1).app"), and the
 * line must end there, so agent workers, which carry a flag, never match.
 */
export function macStartPattern(appPath: string, exeName: string): string {
  return `^${`${appPath}/Contents/MacOS/${exeName}`.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')}$`;
}

/**
 * The swap, as sh. Arguments: the app's process id, the app, the checked
 * copy beside it, a log file, the command that opens an app, the file the
 * new app writes once it runs, the value it writes, the pattern of the app's
 * main process, and how many seconds to wait for it. Each step is a rename
 * on one disk; the old app is kept until the new one says it started, and
 * put back if it never does.
 */
export function macSwapScript(): string {
  return `#!/bin/sh
pid="$1"; app="$2"; placed="$3"; log="$4"; opener="$5"; started_file="$6"; nonce="$7"; pattern="$8"; wait="\${9:-60}"
old="$app.acp-old"
failed="$app.acp-failed"
note() { printf '%s\\n' "$*" >> "$log"; }
# Whether the new app has written back the value, within the wait.
started() {
  i=0
  while [ $i -lt $((wait * 10)) ]; do
    [ -f "$started_file" ] && [ "$(cat "$started_file" 2>/dev/null)" = "$nonce" ] && return 0
    sleep 0.1; i=$((i+1))
  done
  return 1
}
# Puts the old app back; whatever is at the app's path first moves aside, so
# the old app never lands inside it.
put_back() {
  rm -rf "$failed"
  if [ -e "$app" ]; then mv "$app" "$failed" || return 1; fi
  mv "$old" "$app" && rm -rf "$failed"
}
# Wait up to a minute for the app to quit.
i=0
while kill -0 "$pid" 2>/dev/null && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
if kill -0 "$pid" 2>/dev/null; then note "acp did not quit; the update was not installed, and the old app was kept"; rm -rf "$placed"; rm -f "$0"; exit 1; fi
rm -rf "$old"
if [ -d "$placed" ] && mv "$app" "$old"; then
  if mv "$placed" "$app"; then
    "$opener" "$app"
    if started; then
      rm -rf "$old"
      note "updated"
    else
      # Only the app's main process: agent workers of the old app carry on.
      pkill -f "$pattern" 2>/dev/null
      if put_back; then note "the new app did not start; the old app was put back"; else note "the new app did not start, and the old app could not be put back; it is at $old"; fi
      "$opener" "$app"
    fi
  else
    if put_back; then note "the new app could not be moved into place; the old app was kept"; else note "the new app could not be moved into place; the old app is at $old"; fi
    "$opener" "$app"
  fi
else
  note "the update was not there to install; the old app was kept"
  "$opener" "$app"
fi
rm -rf "$placed"
# The script is written for one update only.
rm -f "$0"
`;
}

/** Writes the swap script into `scriptDir` (a private folder) and starts it, detached, so it outlives the app. */
export async function startMacSwap(scriptDir: string, pid: number, appPath: string, placed: string, log: string, start: { file: string; nonce: string }, exeName: string): Promise<void> {
  const script = path.join(scriptDir, 'acp-update-swap.sh');
  fs.writeFileSync(script, macSwapScript(), { mode: 0o700 });
  await startDetached('/bin/sh', [script, String(pid), appPath, placed, log, '/usr/bin/open', start.file, start.nonce, macStartPattern(appPath, exeName), '60']);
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
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(full);
      // A link may point only inside the app: one that leaves it would let
      // something outside the checked files change what runs.
      const resolved = path.resolve(path.dirname(full), target);
      if (path.isAbsolute(target) || (resolved !== root && !resolved.startsWith(`${root}${path.sep}`))) throw new UpdateRefused(`The update holds a link that leaves the app: ${relative}`);
      digest.update(`L\0${relative}\0${mode}\0${target}\0`);
    }
    else if (stat.isDirectory()) {
      digest.update(`D\0${relative}\0${mode}\0`);
      for (const name of fs.readdirSync(full).sort()) await walk(path.join(relative, name));
    } else if (stat.isFile()) {
      const file = createHash('sha256');
      for await (const chunk of fs.createReadStream(full)) file.update(chunk as Buffer);
      digest.update(`F\0${relative}\0${mode}\0${file.digest('hex')}\0`);
    } else throw new UpdateRefused(`The update holds something that is not a file, folder or link: ${relative}`);
  };
  root = path.resolve(root);
  await walk('');
  return digest.digest('hex');
}
