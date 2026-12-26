// The projects on the app's sidebar, in ACP's SQLite file.
//
// A project is a Git repository's top folder. The folder `acp ui` started in
// is always on the list; others are added from a local folder or a clone.
// Removing one takes it off the list: its files, worktrees and threads stay
// where they are. Chats imported for it are dropped, being copies that can be
// imported again (see forgetChats).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import type { FolderListing } from './contracts.js';

const exec = promisify(execFile);

export const projectId = (root: string) => createHash('sha256').update(root).digest('hex').slice(0, 12);

export class ProjectRegistry {
  private db: DatabaseSync;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'acp.sqlite'));
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 10000;
        CREATE TABLE IF NOT EXISTS app_projects (id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, added_at TEXT NOT NULL);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  list(): Array<{ id: string; root: string }> {
    return this.db.prepare('SELECT id, root FROM app_projects ORDER BY added_at, rowid').all() as Array<{ id: string; root: string }>;
  }

  has(root: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM app_projects WHERE root=?').get(root)); }

  add(root: string): string {
    const id = projectId(root);
    this.db.prepare('INSERT OR IGNORE INTO app_projects(id, root, added_at) VALUES(?,?,?)').run(id, root, new Date().toISOString());
    return id;
  }

  remove(id: string) { this.db.prepare('DELETE FROM app_projects WHERE id=?').run(id); }
}

export function withRegistry<T>(dataDir: string, work: (registry: ProjectRegistry) => T): T {
  const registry = new ProjectRegistry(dataDir);
  try {
    return work(registry);
  } finally {
    registry.close();
  }
}

/** The top of the Git repository holding `folder`, or null when there is none. */
export async function repositoryRoot(folder: string): Promise<string | null> {
  try {
    // The system's own spelling of the path (on Windows, backslashes and the drive's case), so it compares equal everywhere.
    return fs.realpathSync.native((await exec('git', ['rev-parse', '--show-toplevel'], { cwd: folder })).stdout.trim());
  } catch {
    return null;
  }
}

/** `~` and `~/x` mean the person's home folder, as they do in a terminal. */
export function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

// Addresses Git can clone from. Anything else, including a leading "-" that
// Git would read as an option and the `ext::` transport that runs a command,
// is refused before Git sees it.
// Plain http is refused too: a credential helper would send a stored
// password for that host unencrypted.
const CLONE_ADDRESS = /^(?:https:\/\/|ssh:\/\/|file:\/\/|git@[A-Za-z0-9.-]+:)[^\s]+$/;

export function cloneAddressProblem(url: string): string | null {
  if (!CLONE_ADDRESS.test(url)) return 'Use an https://, ssh://, git@host: or file:// address';
  return null;
}

/** The folder a clone of `url` gets: the last part of the address, without `.git`. */
export function cloneFolderName(url: string): string {
  const last = url.replace(/\/+$/, '').split(/[/:]/).pop() ?? '';
  return last.replace(/\.git$/, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'project';
}

/** Clones into `target`, a folder this call has just made and so owns. */
export async function cloneInto(url: string, target: string): Promise<void> {
  // No prompt can be answered from a web page, so Git must fail instead of waiting for one.
  await exec('git', ['clone', '--', url, target], { timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -oBatchMode=yes' } });
}

// Folders nobody picks as context, and that are large to list.
const SKIP = new Set(['.git', 'node_modules']);

/** Sub-folders of `dir`, shown as `show(full)`. Hidden folders are left out. */
export function listFolders(dir: string, show: (full: string) => string): FolderListing['entries'] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP.has(entry.name))
    .map(entry => {
      const full = path.join(dir, entry.name);
      return { name: entry.name, path: show(full), isGit: fs.existsSync(path.join(full, '.git')) };
    })
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 500);
}
