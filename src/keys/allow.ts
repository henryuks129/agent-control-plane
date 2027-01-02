// Which projects the person has allowed to route work to API-key models.
//
// A project's `.acp/routing.json` may come with a downloaded repository, so
// it cannot by itself send the person's request, memory and files, with
// their key, to a paid service. The permission is kept in the person's own
// folder (`~/.acp`), never in the project, and names each project by its
// real path: a copy of an allowed folder is not allowed, and a link is
// judged by the folder it leads to now.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = 'routing-allowed.json';

export const defaultStateDir = () => path.join(os.homedir(), '.acp');

function realOf(root: string): string | undefined {
  try { return fs.realpathSync(root); } catch { return undefined; }
}

function readAllowed(stateDir: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, FILE), 'utf8')) as { projects?: unknown };
    // A damaged file allows nothing rather than everything.
    return Array.isArray(raw.projects) ? raw.projects.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
}

function writeAllowed(stateDir: string, projects: string[]): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, FILE);
  // Written whole and then renamed, so a reader never sees half a list.
  const draft = `${file}.${process.pid}.${Date.now().toString(36)}`;
  fs.writeFileSync(draft, `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(draft, file);
}

export function routingAllowed(root: string, stateDir = defaultStateDir()): boolean {
  const real = realOf(root);
  return real !== undefined && readAllowed(stateDir).includes(real);
}

/** Allows the folder; returns the real path recorded. */
export function allowRouting(root: string, stateDir = defaultStateDir()): string {
  const real = realOf(root);
  if (!real) throw new Error(`${root} does not exist.`);
  const projects = readAllowed(stateDir);
  if (!projects.includes(real)) writeAllowed(stateDir, [...projects, real]);
  return real;
}

/** Withdraws the permission; returns the real path, or the path as given when it no longer exists. */
export function denyRouting(root: string, stateDir = defaultStateDir()): string {
  const real = realOf(root) ?? path.resolve(root);
  const projects = readAllowed(stateDir);
  if (projects.includes(real)) writeAllowed(stateDir, projects.filter(entry => entry !== real));
  return real;
}
