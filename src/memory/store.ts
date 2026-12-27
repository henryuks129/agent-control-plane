// Where memory lives on disk (ADR-0008 §9g).
//
//   <project>/.acp/knowledge.md    project layer   committed to Git
//   <project>/.acp/rules/*.md      path rules      committed to Git
//   <project>/.acp/local/          checkpoints     ignored by Git
//   <ACP data dir>/memory/user.md  user layer      never in the project
//
// The project and rule layers are files in the repository on purpose: Git is
// the source of truth (AGENTS.md rule 3), changes are reviewed in pull
// requests, and the memory still works when ACP is not running.

import fs from 'node:fs';
import path from 'node:path';
import { replaceFile } from '../skills/files.js';
import { parseRule, type Rule } from './rules.js';

export interface ProjectMemory {
  knowledge: string;
  rules: Rule[];
  /** Memory files left out because each is a link, or is in a linked folder, relative to the root. */
  refused?: string[];
}

const KNOWLEDGE_TEMPLATE = `# Project knowledge

What stays true about this project. Every connected agent reads this.
Keep it short: goals, rules and decisions, not a history.

## Goals

## Rules

## Decisions
`;

// Checkpoints change constantly and can quote secrets from logs, so they
// must never be committed.
const LOCAL_IGNORE = '.acp/local/';

function readText(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

export function isLink(file: string): boolean { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } }

export type MemoryFileRead =
  | { state: 'missing' }
  | { state: 'text'; text: string }
  | { state: 'not-utf8' }
  | { state: 'unreadable'; reason: string };

/**
 * A file the person owns, read to be changed. Only a file that is not there
 * counts as missing: one that cannot be read (no read permission, say) must
 * not be replaced as if it were empty. A byte order mark is kept, so writing
 * the text back keeps it too.
 */
export function readMemoryFile(file: string): MemoryFileRead {
  let bytes: Buffer;
  try { bytes = fs.readFileSync(file); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable', reason: code ?? (error instanceof Error ? error.message : String(error)) };
  }
  try { return { state: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }; } catch { return { state: 'not-utf8' }; }
}

/**
 * Whether `relative` inside `root` is reached without passing a link. A
 * memory file, or a folder on the way to it, that is a link could point at
 * any file on the computer, or at a private, ignored file inside the
 * project; its text would then reach an agent's prompt. The project's own
 * folder may be reached through a link: only the steps below it count.
 */
export function isOwnPath(root: string, relative: string): boolean {
  let current: string;
  try { current = fs.realpathSync(root); } catch { return true; /* no project folder: nothing to read */ }
  for (const part of relative.split(/[\\/]/).filter(Boolean)) {
    current = path.join(current, part);
    try { if (fs.lstatSync(current).isSymbolicLink()) return false; } catch { return true; /* not there yet, and nothing above it was a link */ }
  }
  return true;
}

/** Throws unless `relative` is reached without a link, so nothing is written where a link points. */
export function requireOwnPath(root: string, relative: string): void {
  if (!isOwnPath(root, relative)) throw new Error(`${relative} is, or is inside, a link, so ACP will not write there. Replace the link with a folder or file.`);
}

/**
 * Sets up `.acp/` in a project. Returns what it created, relative to `root`.
 *
 * Safe to run again: it only adds what is missing and never rewrites a file a
 * person has already written.
 */
export function initProjectMemory(root: string): string[] {
  const created: string[] = [];

  // A dangling link would make the template land wherever it points.
  requireOwnPath(root, '.acp/knowledge.md');
  requireOwnPath(root, '.acp/rules');
  const knowledge = path.join(root, '.acp', 'knowledge.md');
  if (!fs.existsSync(knowledge)) {
    fs.mkdirSync(path.dirname(knowledge), { recursive: true });
    fs.writeFileSync(knowledge, KNOWLEDGE_TEMPLATE);
    created.push('.acp/knowledge.md');
  }

  const rules = path.join(root, '.acp', 'rules');
  if (!fs.existsSync(rules)) {
    fs.mkdirSync(rules, { recursive: true });
    created.push('.acp/rules/');
  }

  keepLocalOutOfGit(root);

  // Read as bytes and added to as bytes: text that is not UTF-8 is kept as it
  // is, and the new file replaces the old in one step, so a full disk never
  // cuts it short. A .gitignore that is a link may be shared with other
  // repositories, so it is left alone; the folder's own ignore file above
  // still keeps .acp/local/ out of Git.
  const gitignore = path.join(root, '.gitignore');
  if (!isLink(gitignore)) {
    let current = Buffer.alloc(0);
    try { current = fs.readFileSync(gitignore); } catch { /* none yet */ }
    // Matched as UTF-8, as Git reads it: in Latin-1, byte A0 would read as a
    // space and make another line look like the rule.
    const asText = current.toString('utf8').replace(/^\uFEFF/, '');
    const alreadyIgnored = asText.split(/\r?\n/).some(line => line.trim() === LOCAL_IGNORE);
    if (!alreadyIgnored) {
      const eol = asText.includes('\r\n') ? '\r\n' : '\n';
      const last = current.at(-1);
      const separator = current.length === 0 || last === 0x0a ? '' : eol;
      replaceFile(gitignore, Buffer.concat([current, Buffer.from(`${separator}${LOCAL_IGNORE}${eol}`)]));
      created.push('.gitignore');
    }
  }

  return created;
}

/**
 * Puts an ignore file inside `.acp/local/` that ignores everything there,
 * itself included. It works whatever the project's own .gitignore says or
 * whether ACP may change it, so anything saved there stays out of Git. Called
 * before every write to the folder.
 */
export function keepLocalOutOfGit(root: string): void {
  requireOwnPath(root, '.acp/local/.gitignore');
  const file = path.join(root, '.acp', 'local', '.gitignore');
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(file, '*\n', { flag: 'wx' }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

/** Reads the project and rule layers. A project without `.acp/` is simply empty. */
export function loadProjectMemory(root: string): ProjectMemory {
  // A memory file that is a link, or sits in a linked folder, is left out and
  // named instead (see isOwnPath).
  const refused: string[] = [];
  const read = (relative: string) => {
    if (!isOwnPath(root, relative)) { refused.push(relative); return null; }
    return readText(path.join(root, relative));
  };
  const knowledge = (read('.acp/knowledge.md') ?? '').trim();

  const rulesDir = path.join(root, '.acp', 'rules');
  let files: string[] = [];
  try { files = fs.readdirSync(rulesDir); } catch { /* no rules yet */ }

  const rules = files
    .filter(file => file.toLowerCase().endsWith('.md'))
    .sort() // a stable order, so the same memory always renders the same text
    .flatMap(file => {
      const text = read(`.acp/rules/${file}`);
      return text === null ? [] : [parseRule(file, text)];
    });

  return refused.length ? { knowledge, rules, refused } : { knowledge, rules };
}

/**
 * Reads the user layer: preferences that apply to every project.
 *
 * It lives in ACP's own storage, not the repository, because it belongs to
 * one person and teammates should not inherit it through Git.
 */
export function loadUserMemory(dataDir: string): string {
  return readText(path.join(dataDir, 'memory', 'user.md')).trim();
}
