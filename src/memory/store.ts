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
  /** Memory files left out because they lead outside the project, relative to its root. */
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

/** The file as UTF-8 text; null when it is not there, undefined when its bytes are not UTF-8. */
export function readUtf8(file: string): string | null | undefined {
  let bytes: Buffer;
  try { bytes = fs.readFileSync(file); } catch { return null; }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return undefined; }
}

/** Whether `file`, with every link on its way resolved, is inside `root`. */
function insideProject(root: string, file: string): boolean {
  try {
    const relative = path.relative(fs.realpathSync(root), fs.realpathSync(file));
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch { return true; /* not there: nothing to read */ }
}

/**
 * Sets up `.acp/` in a project. Returns what it created, relative to `root`.
 *
 * Safe to run again: it only adds what is missing and never rewrites a file a
 * person has already written.
 */
export function initProjectMemory(root: string): string[] {
  const created: string[] = [];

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

  // Read as bytes and added to as bytes: text that is not UTF-8 is kept as it
  // is, and the new file replaces the old in one step, so a full disk never
  // cuts it short.
  const gitignore = path.join(root, '.gitignore');
  let current = Buffer.alloc(0);
  try { current = fs.readFileSync(gitignore); } catch { /* none yet */ }
  const asText = current.toString('latin1');
  const alreadyIgnored = asText.split(/\r?\n/).some(line => line.trim() === LOCAL_IGNORE);
  if (!alreadyIgnored) {
    const eol = asText.includes('\r\n') ? '\r\n' : '\n';
    const separator = asText === '' || asText.endsWith('\n') ? '' : eol;
    replaceFile(gitignore, Buffer.concat([current, Buffer.from(`${separator}${LOCAL_IGNORE}${eol}`)]));
    created.push('.gitignore');
  }

  return created;
}

/** Reads the project and rule layers. A project without `.acp/` is simply empty. */
export function loadProjectMemory(root: string): ProjectMemory {
  // A memory file, or a folder above it, can be a link to anywhere on the
  // computer; its text would then reach the agent's prompt. Only files inside
  // the project are read.
  const refused: string[] = [];
  const read = (relative: string) => {
    const file = path.join(root, relative);
    if (!insideProject(root, file)) { refused.push(relative); return null; }
    return readText(file);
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
