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

export type Mode = 'copy' | 'link';

export interface ImportReport {
  imported: string[];
  /** Items not imported, each with the reason. */
  refused: string[];
  /** What the person should know about what was imported. */
  notes: string[];
}

interface Record {
  skills: { [name: string]: { id: string; from: string; summary: string; mode: Mode; licence: string } };
}

const RECORD = '.acp/imported.json';
const MCP_FILE = '.acp/mcp.json';
const BLOCK_START = '<!-- acp:imported -->';
const BLOCK_END = '<!-- /acp:imported -->';

// Files that hold credentials by convention. They are left behind even when
// their content matches no secret pattern.
const CREDENTIAL_FILE = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa.*|id_ed25519.*|credentials.*|\.netrc|\.npmrc)$/i;
const SKIPPED_FOLDER = new Set(['.git', 'node_modules', '.DS_Store']);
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

function filesIn(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (SKIPPED_FOLDER.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesIn(full, base);
    return entry.isFile() ? [path.relative(base, full)] : [];
  });
}

function looksLikeText(buffer: Buffer): boolean {
  return !buffer.subarray(0, 8000).includes(0);
}

// Skills are instructions and small helpers. The checked bytes are held in
// memory until they are written, so a folder far past this is refused.
const MAX_SKILL_BYTES = 32 * 1024 * 1024;

/** A kept file: the bytes that were checked, and its permission bits. */
export interface SkillFile { bytes: Buffer; mode: number }

/**
 * Reads a file, but never more than `budget` bytes: undefined when it holds
 * more. The limit is checked against what is read, so a file that grows
 * after it was listed cannot get past it. The mode comes from the same open
 * file.
 */
export function readWithin(file: string, budget: number): SkillFile | undefined {
  const fd = fs.openSync(file, 'r');
  try {
    const mode = fs.fstatSync(fd).mode & 0o777;
    // Read in chunks, so a small file costs little; one byte past the budget
    // shows the file is over it.
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, budget + 1 - size));
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      chunks.push(chunk.subarray(0, read));
      size += read;
      if (size > budget) return undefined;
    }
    return { bytes: Buffer.concat(chunks, size), mode };
  } finally { fs.closeSync(fd); }
}

/** What a skill folder holds, and whether it can come in. */
function inspectSkill(dir: string): { keep: string[]; left: string[]; scripts: string[]; contents: Map<string, SkillFile>; secret?: string } {
  const keep: string[] = [];
  const contents = new Map<string, SkillFile>();
  let total = 0;
  const left: string[] = [];
  const scripts: string[] = [];
  for (const file of filesIn(dir)) {
    if (CREDENTIAL_FILE.test(path.basename(file))) { left.push(file); continue; }
    // A size is checked before anything is held, then the read itself is bounded.
    if (total + fs.statSync(path.join(dir, file)).size > MAX_SKILL_BYTES) return { keep, left, scripts, contents, secret: 'the skill is larger than 32 MB' };
    const read = readWithin(path.join(dir, file), MAX_SKILL_BYTES - total);
    if (!read) return { keep, left, scripts, contents, secret: 'the skill is larger than 32 MB' };
    total += read.bytes.length;
    const buffer = read.bytes;
    if (looksLikeText(buffer)) {
      const kinds = findSecrets(buffer.toString('utf8'));
      if (kinds.length) return { keep, left, scripts, contents, secret: `${file} looks like it contains a secret (${kinds.join(', ')})` };
    }
    if (SCRIPT.test(file) || file.split(path.sep)[0] === 'scripts') scripts.push(file);
    keep.push(file);
    contents.set(file, read);
  }
  return { keep, left, scripts, contents };
}

/**
 * The files of a linked skill that may reach a worktree, the same ones a
 * copy-mode import keeps, with the bytes that were checked: the copy is made
 * from these, so a change to the source after the check cannot slip in.
 * Undefined when a file now looks like a secret.
 */
export function readLinkedSkill(dir: string): Map<string, SkillFile> | undefined {
  const check = inspectSkill(dir);
  return check.secret ? undefined : check.contents;
}

/** Writes a checked file with its own permission bits, so scripts still run. */
export function writeSkillFile(target: string, file: SkillFile) {
  fs.writeFileSync(target, file.bytes);
  // The mode given on creation is narrowed by the umask; chmod sets it as it was.
  fs.chmodSync(target, file.mode);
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

function excludeFromGit(root: string, line: string) {
  let file: string;
  try {
    file = path.resolve(root, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return; // Not a Git repository: there is nothing to keep it out of.
  }
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (existing.split('\n').includes(line)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`);
}

function importSkill(item: FoundItem, root: string, mode: Mode, record: Record, report: ImportReport) {
  const dest = path.join(root, '.acp/skills', item.name);
  const source = item.path!;
  const check = inspectSkill(source);
  if (check.secret) {
    report.refused.push(`${item.id}: ${check.secret}. Not imported; remove it from the skill and try again.`);
    return;
  }
  const licence = licenceOf(source, check.keep, item.licenceDir);

  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (mode === 'link') {
    // `junction` lets Windows link a folder without administrator rights; other systems ignore it.
    fs.symlinkSync(source, dest, 'junction');
    // The link points into this person's home folder, which no one else has,
    // so it must never be committed.
    excludeFromGit(root, `/.acp/skills/${item.name}/`);
    report.notes.push(`${item.name}: linked to ${source}. It works on this computer only and is kept out of Git.`);
  } else {
    for (const file of check.keep) {
      fs.mkdirSync(path.dirname(path.join(dest, file)), { recursive: true });
      writeSkillFile(path.join(dest, file), check.contents.get(file)!);
    }
    if (licence.copyFrom) fs.copyFileSync(licence.copyFrom, path.join(dest, path.basename(licence.copyFrom)));
  }
  if (check.left.length) report.notes.push(`${item.name}: left behind ${check.left.join(', ')}, because files like these hold credentials.`);
  if (check.scripts.length) report.notes.push(`${item.name}: includes scripts (${check.scripts.join(', ')}). An agent that follows this skill may run them, so read them before committing.`);
  if (!licence.name) report.notes.push(`${item.name}: no licence found. Check you may share it before committing .acp/skills/${item.name}.`);
  record.skills[item.name] = { id: item.id, from: item.from, summary: item.summary, mode, licence: licence.name || 'none found' };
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
  const dest = path.join(root, '.acp/skills', item.name);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'SKILL.md'), `---\nname: ${item.name}\ndescription: ${description}\n---\n\n${meta.body.replace(/^\s+/, '')}`);
  if (/\$(?:ARGUMENTS|\d)/.test(meta.body)) report.notes.push(`${item.name}: uses $ARGUMENTS or $1-style placeholders. An agent that does not fill them in reads them as text.`);
  record.skills[item.name] = { id: item.id, from: item.from, summary: description, mode: 'copy', licence: 'your own command' };
  report.imported.push(item.id);
}

function importServer(item: FoundItem, servers: { [name: string]: CleanServer }, report: ImportReport) {
  const { server, removed } = cleanServer(item.server!, item.from);
  const existing = servers[item.name];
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
    if (item.kind === 'skill') importSkill(item, root, options.mode, record, report);
    else importCommand(item, root, record, report);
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
