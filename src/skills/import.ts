// Brings what the person picked into the project:
//
//   skills and commands  ->  .acp/skills/<name>/      (copied, or linked)
//   MCP servers          ->  .acp/mcp.json            (names only, no secret values)
//   a record of both     ->  .acp/imported.json and a block in .acp/knowledge.md
//
// The project, not a per-user folder, is the destination because that is
// where ACP's memory already lives and is reviewed: `.acp/skills/` is read by
// `loadProjectSkills`, attached to every task's worktree, and committed to
// Git like the rest of `.acp/`, so every agent and every person on the
// project sees the same skills.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findSecrets } from '../memory/agents-file.js';
import { cleanServer, type CleanServer } from './mcp.js';
import { frontMatter, type FoundItem, type Scan } from './scan.js';
import { CREDENTIAL_FILE, IMPORT_RECORD } from './files.js';

export type Mode = 'copy' | 'link';

export interface ImportReport {
  imported: string[];
  /** Items not imported, each with the reason. */
  refused: string[];
  /** What the person should know about what was imported. */
  notes: string[];
}

interface Record {
  /** `linkedTo` is the real path a `--link` import points at; a link that no longer matches it is not used. */
  skills: { [name: string]: { id: string; from: string; summary: string; mode: Mode; licence: string; linkedTo?: string } };
}

const RECORD = IMPORT_RECORD;
const MCP_FILE = '.acp/mcp.json';
const BLOCK_START = '<!-- acp:imported -->';
const BLOCK_END = '<!-- /acp:imported -->';

const SKIPPED_FOLDER = new Set(['.git', 'node_modules']);
const SCRIPT = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|ps1|bat|cmd|exe)$/i;
const LICENCE = /^(?:licen[cs]e|copying)(?:\.[a-z]+)?$/i;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Turns what the person typed into the items they mean. */
export function planImport(scan: Scan, picks: string[]): { picked: FoundItem[]; problems: string[] } {
  const picked: FoundItem[] = [];
  const problems: string[] = [];
  for (const pick of picks) {
    const exact = scan.items.find(item => item.id === pick);
    const named = exact ? [exact] : scan.items.filter(item => item.name === pick);
    if (named.length === 0) problems.push(`Nothing called "${pick}" was found. Run acp import to see what there is.`);
    else if (named.length > 1) problems.push(`"${pick}" is in more than one place. Pick one: ${named.map(item => item.id).join(', ')}`);
    else if (!picked.includes(named[0])) picked.push(named[0]);
  }
  return { picked, problems };
}

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export function loadRecord(root: string): Record {
  const record = readJson<Partial<Record>>(path.join(root, RECORD), {});
  return { skills: record.skills ?? {} };
}

export function loadMcp(root: string): { [name: string]: CleanServer } {
  return readJson<{ servers?: { [name: string]: CleanServer } }>(path.join(root, MCP_FILE), {}).servers ?? {};
}

// `skipped` and `links` collect what a copy leaves out, so link mode, which
// cannot leave anything out, can refuse when either is not empty.
function filesIn(dir: string, links: string[], skipped: string[], base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    // Only the plain file the Mac Finder writes is harmless. A folder or link
    // with that name goes through the same checks as anything else.
    if (entry.name === '.DS_Store' && entry.isFile()) return [];
    if (SKIPPED_FOLDER.has(entry.name)) { skipped.push(path.relative(base, full)); return []; }
    if (entry.isSymbolicLink()) { links.push(path.relative(base, full)); return []; }
    if (entry.isDirectory()) return filesIn(full, links, skipped, base);
    return entry.isFile() ? [path.relative(base, full)] : [];
  });
}

function looksLikeText(buffer: Buffer): boolean {
  return !buffer.subarray(0, 8000).includes(0);
}

/** What a skill folder holds, and whether it can come in. */
function inspectSkill(dir: string): { keep: string[]; left: string[]; links: string[]; skipped: string[]; scripts: string[]; secret?: string } {
  const keep: string[] = [];
  const left: string[] = [];
  const links: string[] = [];
  const skipped: string[] = [];
  const scripts: string[] = [];
  for (const file of filesIn(dir, links, skipped)) {
    if (CREDENTIAL_FILE.test(path.basename(file))) { left.push(file); continue; }
    const buffer = fs.readFileSync(path.join(dir, file));
    if (looksLikeText(buffer)) {
      const kinds = findSecrets(buffer.toString('utf8'));
      if (kinds.length) return { keep, left, links, skipped, scripts, secret: `${file} looks like it contains a secret (${kinds.join(', ')})` };
    }
    if (SCRIPT.test(file) || file.split(path.sep)[0] === 'scripts') scripts.push(file);
    keep.push(file);
  }
  return { keep, left, links, skipped, scripts };
}

function licenceOf(dir: string, files: string[], licenceDir?: string): { name: string; copyFrom?: string } {
  const own = files.find(file => LICENCE.test(path.basename(file)) && !file.includes(path.sep));
  if (own) return { name: own };
  if (licenceDir) {
    const plugin = fs.readdirSync(licenceDir).find(file => LICENCE.test(file));
    if (plugin) return { name: `${plugin} (from the plugin)`, copyFrom: path.join(licenceDir, plugin) };
  }
  const declared = frontMatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).field('license');
  return { name: declared ? `${declared} (stated in SKILL.md)` : '' };
}

function excludeFile(root: string): string | null {
  try {
    return path.resolve(root, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return null; // Not a Git repository: there is nothing to keep it out of.
  }
}

/** Adds a line to Git's own ignore list. Returns whether it was added (so a failure can take it back). */
function excludeFromGit(root: string, line: string): boolean {
  const file = excludeFile(root);
  if (!file) return false;
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (existing.split('\n').includes(line)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`);
  return true;
}

function unexclude(root: string, lines: string[]) {
  const file = excludeFile(root);
  if (!file || !fs.existsSync(file)) return;
  const existing = fs.readFileSync(file, 'utf8');
  const kept = existing.split('\n').filter(line => !lines.includes(line));
  if (kept.length !== existing.split('\n').length) fs.writeFileSync(file, kept.join('\n'));
}

/**
 * Builds the new skill in a staging folder next to `dest` and swaps it in
 * only once it is whole. A failure part-way leaves the earlier import, and
 * the record that describes it, exactly as they were.
 */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Only one import writes a given skill at a time. A lock left by an import that has ended is taken over. */
function lock(parent: string, name: string): () => void {
  const file = path.join(parent, `.${name}.lock`);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw error;
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new Error(`another import is writing ${name} (process ${pid}). Try again when it has finished.`);
      fs.rmSync(file, { force: true });
    }
  }
}

/**
 * Builds the new skill in a staging folder of its own and swaps it in only
 * once it is whole. The earlier import is moved aside, not deleted, until the
 * new one is in place, so a failure at any step leaves it, and the record that
 * describes it, as they were.
 */
function replaceDir(dest: string, build: (staged: string) => void) {
  const parent = path.dirname(dest);
  const name = path.basename(dest);
  fs.mkdirSync(parent, { recursive: true });
  const release = lock(parent, name);
  // A unique folder per import, so cleanup only ever removes this import's own files.
  const work = fs.mkdtempSync(path.join(parent, `.${name}.importing-`));
  let keepWork = false;
  try {
    const staged = path.join(work, 'new');
    build(staged);
    const previous = path.join(work, 'previous');
    let moved = false;
    try { fs.lstatSync(dest); fs.renameSync(dest, previous); moved = true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      fs.renameSync(staged, dest);
    } catch (error) {
      if (moved) {
        try { fs.renameSync(previous, dest); } catch {
          // Keep the earlier import where it is rather than lose it.
          keepWork = true;
          throw new Error(`${error instanceof Error ? error.message : error}; the earlier copy is kept in ${work}`);
        }
      }
      throw error;
    }
    fs.rmSync(work, { recursive: true, force: true });
  } catch (error) {
    if (!keepWork) fs.rmSync(work, { recursive: true, force: true });
    throw error;
  } finally {
    release();
  }
}

function importSkill(item: FoundItem, root: string, mode: Mode, record: Record, report: ImportReport) {
  const dest = path.join(root, '.acp/skills', item.name);
  const source = item.path!;
  const check = inspectSkill(source);
  if (check.secret) {
    report.refused.push(`${item.id}: ${check.secret}. Not imported; remove it from the skill and try again.`);
    return;
  }
  // A link shows the whole folder, so it cannot leave anything behind. A
  // skill with files a copy would skip has to be copied instead.
  const hidden = [...check.left, ...check.links, ...check.skipped];
  if (mode === 'link' && hidden.length) {
    report.refused.push(`${item.id}: holds ${hidden.join(', ')}, which a link would show to agents. Not linked; import it without --link to copy it and leave those behind.`);
    return;
  }
  const licence = licenceOf(source, check.keep, item.licenceDir);

  // Git must ignore a link before it exists, so it can never be committed.
  // No trailing slash: Git sees a link as a file, and `name/` matches folders only.
  const ignoreLine = `/.acp/skills/${item.name}`;
  const added = mode === 'link' && excludeFromGit(root, ignoreLine);
  try {
    replaceDir(dest, staged => {
      if (mode === 'link') {
        // `junction` lets Windows link a folder without administrator rights; other systems ignore it.
        fs.symlinkSync(source, staged, 'junction');
      } else {
        for (const file of check.keep) {
          fs.mkdirSync(path.dirname(path.join(staged, file)), { recursive: true });
          fs.copyFileSync(path.join(source, file), path.join(staged, file));
        }
        if (licence.copyFrom) fs.copyFileSync(licence.copyFrom, path.join(staged, path.basename(licence.copyFrom)));
      }
    });
  } catch (error) {
    // The earlier import is still in place; it must not be newly hidden from Git.
    if (added) unexclude(root, [ignoreLine]);
    throw error;
  }
  if (mode === 'link') {
    report.notes.push(`${item.name}: linked to ${source}. It works on this computer only and is kept out of Git.`);
  } else {
    // A copy replacing an earlier link belongs in Git again.
    unexclude(root, [ignoreLine, `${ignoreLine}/`]);
  }
  if (check.left.length) report.notes.push(`${item.name}: left behind ${check.left.join(', ')}, because files like these hold credentials.`);
  if (check.skipped.length) report.notes.push(`${item.name}: left behind ${check.skipped.join(', ')}.`);
  if (check.links.length) report.notes.push(`${item.name}: left behind the links ${check.links.join(', ')}, because a link can point anywhere on this computer.`);
  if (check.scripts.length) report.notes.push(`${item.name}: includes scripts (${check.scripts.join(', ')}). An agent that follows this skill may run them, so read them before committing.`);
  if (!licence.name) report.notes.push(`${item.name}: no licence found. Check you may share it before committing .acp/skills/${item.name}.`);
  record.skills[item.name] = { id: item.id, from: item.from, summary: item.summary, mode, licence: licence.name || 'none found', ...(mode === 'link' ? { linkedTo: fs.realpathSync(source) } : {}) };
  report.imported.push(item.id);
}

function importCommand(item: FoundItem, root: string, record: Record, report: ImportReport) {
  const text = fs.readFileSync(item.path!, 'utf8');
  const kinds = findSecrets(text);
  if (kinds.length) {
    report.refused.push(`${item.id}: looks like it contains a secret (${kinds.join(', ')}). Not imported.`);
    return;
  }
  const meta = frontMatter(text);
  // Only the name and description carry over. The other fields (allowed
  // tools, model, agent) mean something to one agent only.
  const description = (meta.field('description') || item.summary || `The ${item.name} command.`).replace(/\n/g, ' ');
  replaceDir(path.join(root, '.acp/skills', item.name), staged => {
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, 'SKILL.md'), `---\nname: ${item.name}\ndescription: ${description}\n---\n\n${meta.body.replace(/^\s+/, '')}`);
  });
  if (/\$(?:ARGUMENTS|\d)/.test(meta.body)) report.notes.push(`${item.name}: uses $ARGUMENTS or $1-style placeholders. An agent that does not fill them in reads them as text.`);
  record.skills[item.name] = { id: item.id, from: item.from, summary: description, mode: 'copy', licence: 'your own command' };
  report.imported.push(item.id);
}

function importServer(item: FoundItem, servers: { [name: string]: CleanServer }, report: ImportReport) {
  // These names would change the object that holds the servers, not add one.
  if (['__proto__', 'constructor', 'prototype'].includes(item.name)) {
    report.refused.push(`${item.id}: ${item.name} cannot be used as a server name.`);
    return;
  }
  const { server, removed } = cleanServer(item.server!, item.from);
  const existing = Object.hasOwn(servers, item.name) ? servers[item.name] : undefined;
  if (existing && existing.from !== item.from) {
    report.refused.push(`${item.id}: .acp/mcp.json already has a server called ${item.name} (from ${existing.from}). Remove it there first to replace it.`);
    return;
  }
  // A last check on exactly what will be written, in case a secret sits
  // somewhere the cleaning does not look.
  const kinds = findSecrets(JSON.stringify(server));
  if (kinds.length) {
    report.refused.push(`${item.id}: still looks like it contains a secret (${kinds.join(', ')}) after cleaning. Not imported.`);
    return;
  }
  servers[item.name] = server;
  const needs = [...(server.env ?? []), ...(server.tokenEnv ? [server.tokenEnv] : [])];
  if (removed.length) report.notes.push(`${item.name}: removed ${removed.join('; ')}.`);
  if (needs.length || server.headers?.length) report.notes.push(`${item.name}: set ${[...needs, ...(server.headers ?? []).map(header => `header ${header}`)].join(', ')} again where the agent that runs it can read them.`);
  report.imported.push(item.id);
}

/** The text of the knowledge.md block, from what is on disk now. */
function knowledgeBlock(record: Record, servers: { [name: string]: CleanServer }): string {
  const skills = Object.entries(record.skills).sort(([a], [b]) => a.localeCompare(b));
  const mcp = Object.entries(servers).sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    '## Imported skills and MCP servers',
    '',
    BLOCK_START,
    'Brought in with `acp import`. Skills are folders in `.acp/skills/` with a SKILL.md; read one before work it applies to. MCP servers are in `.acp/mcp.json` with secret values removed.',
    '',
  ];
  if (skills.length) lines.push('Skills:', ...skills.map(([name, skill]) => `- ${name}: ${skill.summary} (from ${skill.from.replace(/ \(.*\)$/, '')})`), '');
  if (mcp.length) {
    lines.push('MCP servers:', ...mcp.map(([name, server]) => {
      const how = server.url ?? [server.command, ...(server.args ?? [])].join(' ');
      const needs = [...(server.env ?? []), ...(server.tokenEnv ? [server.tokenEnv] : [])];
      return `- ${name}: ${server.transport} \`${how}\`${needs.length ? `; needs ${needs.join(', ')}` : ''} (from ${server.from.replace(/ \(.*\)$/, '')})`;
    }), '');
  }
  lines.push(BLOCK_END);
  return lines.join('\n');
}

function writeKnowledge(root: string, block: string, report: ImportReport) {
  const kinds = findSecrets(block);
  if (kinds.length) {
    report.refused.push(`.acp/knowledge.md was not updated: the record looks like it contains a secret (${kinds.join(', ')}).`);
    return;
  }
  const file = path.join(root, '.acp/knowledge.md');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# Project knowledge\n';
  const start = existing.indexOf(BLOCK_START);
  const end = existing.indexOf(BLOCK_END);
  let text: string;
  if (start >= 0 && end > start) {
    // Replace from the heading just before the block, so it is not repeated.
    const heading = existing.lastIndexOf('## Imported skills and MCP servers', start);
    const from = heading >= 0 ? heading : start;
    text = existing.slice(0, from) + block + existing.slice(end + BLOCK_END.length);
  } else {
    text = `${existing}${existing.endsWith('\n') ? '' : '\n'}\n${block}\n`;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Imports the picked items. Call only after the person has confirmed. */
export function importItems(scan: Scan, picks: string[], options: { root: string; mode: Mode }): ImportReport {
  const report: ImportReport = { imported: [], refused: [], notes: [] };
  const { picked, problems } = planImport(scan, picks);
  report.refused.push(...problems);
  const root = options.root;
  const record = loadRecord(root);
  const servers = loadMcp(root);

  for (const item of picked) {
    if (item.kind === 'mcp') { importServer(item, servers, report); continue; }
    if (!SAFE_NAME.test(item.name)) {
      report.refused.push(`${item.id}: the name cannot be used as a folder name.`);
      continue;
    }
    const dest = path.join(root, '.acp/skills', item.name);
    // A skill the project already keeps under this name is the project's own;
    // only a copy ACP made earlier may be replaced.
    if (fs.existsSync(dest) && !record.skills[item.name]) {
      report.refused.push(`${item.id}: .acp/skills/${item.name} already exists and was not imported by ACP. It was left as it is.`);
      continue;
    }
    // One unreadable file must not stop the rest, and must not leave half a skill.
    try {
      if (item.kind === 'skill') importSkill(item, root, options.mode, record, report);
      else importCommand(item, root, record, report);
    } catch (error) {
      report.refused.push(`${item.id}: could not be imported (${error instanceof Error ? error.message : error}).`);
    }
  }

  if (report.imported.length) {
    fs.mkdirSync(path.join(root, '.acp'), { recursive: true });
    fs.writeFileSync(path.join(root, RECORD), `${JSON.stringify(record, null, 2)}\n`);
    if (Object.keys(servers).length) {
      fs.writeFileSync(path.join(root, MCP_FILE), `${JSON.stringify({
        about: 'MCP servers brought in with acp import. Secret values were removed: env and headers list names only. Set the values where the agent that runs the server can read them.',
        servers,
      }, null, 2)}\n`);
    }
    writeKnowledge(root, knowledgeBlock(record, servers), report);
  }
  return report;
}
