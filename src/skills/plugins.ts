// The parts of an installed Claude Code plugin that `acp import` brings in
// besides its skills and commands:
//
//   MCP servers  ->  .acp/local/plugins.json   (secret values removed)
//   subagents    ->  .claude/agents/<name>.md  (Claude Code reads them there)
//   hooks        ->  .acp/local/plugins.json   (recorded off)
//
// A plugin is installed on one computer, and its servers and hooks run files
// from its folder there, so everything here is this computer only: the
// record, the subagent copies and Claude Code's local settings are all added
// to Git's exclude list.
//
// A hook runs a shell command on a Claude Code event without asking. Turning
// one on without the person would break ACP's promise that nothing changes
// until they approve, so an import only records it. It runs only after
// `acp import --enable-hook <name>`, and only if the scripts it runs are still
// the ones that were checked when it was imported.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findSecrets } from '../memory/agents-file.js';
import { replaceFile } from './files.js';
import { keepOutOfGit } from './git.js';
import { serverForImport, type CleanServer } from './mcp.js';
import type { FoundItem } from './scan.js';

const RECORD = '.acp/local/plugins.json';
const SETTINGS = '.claude/settings.local.json';
// A subagent is one Markdown file and a hook script a small helper; past
// these sizes the file is refused rather than held in memory.
const MAX_AGENT_BYTES = 1024 * 1024;
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;

export interface HookRecord {
  id: string;
  from: string;
  plugin: string;
  /** The plugin's folder, which `${CLAUDE_PLUGIN_ROOT}` stands for. */
  pluginRoot: string;
  event: string;
  matcher?: string;
  /** Exactly as the plugin wrote it. */
  command: string;
  timeout?: number;
  /** The plugin files the command runs, relative to its folder, as checked on import. */
  scripts: Array<{ path: string; sha256: string }>;
  enabled: boolean;
  /** While on: the command as written into Claude Code's settings, to find it again. */
  enabledCommand?: string;
}

export interface PluginRecord {
  servers: { [name: string]: CleanServer };
  agents: { [name: string]: { id: string; from: string; summary: string; sha256: string; replacing?: string } };
  hooks: { [name: string]: HookRecord };
}

interface ImportReport { imported: string[]; refused: string[]; notes: string[] }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/**
 * Whether a parsed record has every part ACP writes, each in the shape ACP
 * writes it. A record that lost its hooks would leave the hooks it turned on
 * in Claude Code's settings with nothing to turn them off by, so a damaged
 * one is never read as empty and written over.
 */
function wellFormed(data: unknown): boolean {
  if (!isObject(data) || !isObject(data.servers) || !isObject(data.agents) || !isObject(data.hooks)) return false;
  const all = (part: Record<string, unknown>, ok: (entry: Record<string, unknown>) => boolean) => Object.values(part).every(entry => isObject(entry) && ok(entry));
  return all(data.servers, entry => typeof entry.from === 'string')
    && all(data.agents, entry => typeof entry.id === 'string' && typeof entry.sha256 === 'string')
    && all(data.hooks, entry => typeof entry.id === 'string' && typeof entry.event === 'string' && typeof entry.command === 'string'
      && typeof entry.pluginRoot === 'string' && typeof entry.enabled === 'boolean' && Array.isArray(entry.scripts));
}

const recordFrom = (data: unknown): PluginRecord => {
  const part = (key: string) => (isObject(data) && isObject(data[key]) ? data[key] : {});
  return { servers: part('servers'), agents: part('agents'), hooks: part('hooks') } as PluginRecord;
};

/** The record for listing what was imported: one that cannot be read lists nothing. */
export function loadPluginRecord(root: string): PluginRecord {
  return readPluginRecord(root).record ?? recordFrom({});
}

/**
 * The record for changing it. It is the only note of which hooks ACP put in
 * Claude Code's settings, so one that exists but cannot be read is never
 * replaced: `problem` says so, and the caller changes nothing.
 */
export function readPluginRecord(root: string): { record?: PluginRecord; problem?: string } {
  // A link would make ACP trust, and later replace, a file outside the project.
  const link = linkOnTheWay(root, RECORD);
  if (link) return { problem: `${link} is a link, so ACP will not read or write through it` };
  let text: string;
  try { text = fs.readFileSync(path.join(root, RECORD), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { record: recordFrom({}) };
    return { problem: `${RECORD} could not be read (${error instanceof Error ? error.message : error})` };
  }
  try {
    const data = JSON.parse(text);
    if (wellFormed(data)) return { record: recordFrom(data) };
  } catch { /* reported below */ }
  return { problem: `${RECORD} could not be read as ACP's record. It was left as it is; fix or remove it, then try again` };
}

/**
 * Writes a file as one step under a name no one can guess, created afresh,
 * so neither a failed write nor a link planted beside it can touch anything else.
 */
function writeWhole(file: string, text: string) {
  // A copy left by a write that was killed partway holds the whole file; it
  // is cleared before the next write.
  const base = path.basename(file);
  let names: string[] = [];
  try { names = fs.readdirSync(path.dirname(file)); } catch { /* no folder yet */ }
  for (const name of names) {
    if (name.startsWith(`${base}.`) && /^\.\d+\.[0-9a-f]{32}\.tmp$/.test(name.slice(base.length))) fs.rmSync(path.join(path.dirname(file), name), { force: true });
  }
  replaceFile(file, text);
}

export function savePluginRecord(root: string, record: PluginRecord) {
  // A project need not ignore `.acp/local/` itself, so the record is kept
  // out of Git here, before it is written: it holds paths in the home folder.
  const problem = cannotWrite(root, RECORD);
  if (problem) throw new Error(problem);
  writeWhole(path.join(root, RECORD), `${JSON.stringify({
    about: 'Parts of Claude Code plugins brought in with acp import. They use files in the plugin folders on this computer, so this file stays here and out of Git. Hooks are off until acp import --enable-hook <name>.',
    ...record,
  }, null, 2)}\n`);
}

/**
 * Whether a folder on the way to a file ACP writes in the project is a link.
 * A link there could send the write anywhere on the person's computer.
 */
function linkOnTheWay(root: string, relative: string): string | undefined {
  const parts = relative.split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const step = parts.slice(0, i).join('/');
    try { if (fs.lstatSync(path.join(root, step)).isSymbolicLink()) return step; } catch { return undefined; }
  }
  return undefined;
}

/** Why ACP must not write a project file it keeps on this computer, if it must not. */
function cannotWrite(root: string, relative: string): string | undefined {
  const link = linkOnTheWay(root, relative);
  if (link) return `${link} is a link, so ACP will not write through it`;
  return keepOutOfGit(root, relative);
}

/** A regular file read whole, or why it cannot be. */
function readFile(file: string, limit: number): { bytes?: Buffer; problem?: string } {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch { return { problem: 'is not there' }; }
  if (!stat.isFile()) return { problem: 'is not a plain file' };
  if (stat.size > limit) return { problem: `is larger than ${limit / 1024 / 1024} MB` };
  return { bytes: fs.readFileSync(file) };
}

/**
 * The shell words of a command, each with its value once quotes are taken
 * off. `literal` is set when a `$` in the word cannot expand: it was inside
 * single quotes or after a backslash. Words end only at whitespace or an
 * operator outside quotes, as in the shell, so `"a;b"` stays one word.
 */
function shellWords(command: string): Array<{ value: string; literal: boolean }> {
  const words: Array<{ value: string; literal: boolean }> = [];
  let word: { value: string; literal: boolean } | undefined;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (!quote && (/\s/.test(c) || ';|&<>()'.includes(c))) { word = undefined; continue; }
    if (!word) { word = { value: '', literal: false }; words.push(word); }
    if (c === quote) { quote = undefined; continue; }
    if (!quote && (c === '"' || c === "'")) { quote = c; continue; }
    if (c === '\\' && quote !== "'") { word.literal = true; word.value += command[++i] ?? ''; continue; }
    if (c === '$' && quote === "'") word.literal = true;
    word.value += c;
  }
  return words;
}

// A word that is the plugin folder and a plain path inside it, nothing more.
const SCRIPT_WORD = /^\$(?:\{CLAUDE_PLUGIN_ROOT\}|CLAUDE_PLUGIN_ROOT)\/([A-Za-z0-9._@+/-]+)$/;

/**
 * The plugin files a hook command names through `${CLAUDE_PLUGIN_ROOT}`.
 * `unreadable` is set when any shell word that mentions the plugin folder is
 * not exactly the folder and a plain path (`cd "$CLAUDE_PLUGIN_ROOT"`,
 * `"${CLAUDE_PLUGIN_ROOT}/a;b"`, `${CLAUDE_PLUGIN_ROOT:-x}/a`, a quoted or
 * escaped `$`): what it runs could then differ from what ACP checked, so
 * such a hook is refused.
 */
export function hookScripts(command: string): { scripts: string[]; unreadable: boolean } {
  const scripts: string[] = [];
  let unreadable = false;
  for (const word of shellWords(command)) {
    if (!word.value.includes('CLAUDE_PLUGIN_ROOT')) continue;
    const match = word.literal ? null : SCRIPT_WORD.exec(word.value);
    if (match) scripts.push(match[1]);
    else unreadable = true;
  }
  return { scripts: [...new Set(scripts)], unreadable };
}

/** Each script a hook runs, checked and hashed, or the reason it cannot come in. */
function checkScripts(dir: string, scripts: string[]): { scripts?: HookRecord['scripts']; problem?: string } {
  const checked: HookRecord['scripts'] = [];
  let realDir: string;
  try { realDir = fs.realpathSync(dir); } catch { return { problem: 'the plugin folder is not on this computer' }; }
  for (const script of scripts) {
    const file = path.resolve(dir, script);
    let real = '';
    try { real = fs.realpathSync(file); } catch { /* reported below as not there */ }
    // `..` or a link could lead outside the plugin, to a file no one checked.
    if (real && !real.startsWith(realDir + path.sep)) return { problem: `its script ${script} leads outside the plugin folder` };
    const read = readFile(file, MAX_SCRIPT_BYTES);
    if (!read.bytes) return { problem: `its script ${script} ${read.problem === 'is not there' ? 'is not in the plugin folder' : read.problem}` };
    const kinds = read.bytes.subarray(0, 8000).includes(0) ? [] : findSecrets(read.bytes.toString('utf8'));
    if (kinds.length) return { problem: `its script ${script} looks like it contains a secret (${kinds.join(', ')})` };
    checked.push({ path: script, sha256: sha256(read.bytes) });
  }
  return { scripts: checked };
}

const where = (hook: Pick<HookRecord, 'event' | 'matcher'>) => `${hook.event}${hook.matcher ? ` (${hook.matcher})` : ''}`;

function importServer(item: FoundItem, record: PluginRecord, shared: { [name: string]: CleanServer }, report: ImportReport): boolean {
  // These names would change the object that holds the servers, not add one.
  if (['__proto__', 'constructor', 'prototype'].includes(item.name)) {
    report.refused.push(`${item.id}: ${item.name} cannot be used as a server name.`);
    return false;
  }
  if (Object.hasOwn(shared, item.name)) {
    report.refused.push(`${item.id}: .acp/mcp.json already has a server called ${item.name}. Remove it there first to bring this one in.`);
    return false;
  }
  const existing = Object.hasOwn(record.servers, item.name) ? record.servers[item.name] : undefined;
  if (existing && existing.from !== item.from) {
    report.refused.push(`${item.id}: a server called ${item.name} was already imported from ${existing.from}.`);
    return false;
  }
  const { server, refused, notes } = serverForImport(item.server!, item.from, item.name);
  if (!server) { report.refused.push(`${item.id}: ${refused}`); return false; }
  server.local = `this computer only: it comes from the plugin ${item.plugin!.name} installed here`;
  record.servers[item.name] = server;
  report.notes.push(...notes, `${item.name}: ${server.local}, so it is kept in ${RECORD}, out of Git.`);
  return true;
}

function importAgent(item: FoundItem, root: string, record: PluginRecord, report: ImportReport): boolean {
  const relative = `.claude/agents/${item.name}.md`;
  const dest = path.join(root, relative);
  const problem = cannotWrite(root, relative);
  if (problem) { report.refused.push(`${item.id}: ${problem}.`); return false; }
  // A subagent the project keeps itself is never replaced; only ACP's own
  // copy of this same item is, and only while it is as ACP wrote it.
  if (fs.existsSync(dest)) {
    const own = Object.hasOwn(record.agents, item.name) ? record.agents[item.name] : undefined;
    if (!own || own.id !== item.id) {
      report.refused.push(`${item.id}: ${relative} already exists and was not imported by ACP from here. It was left as it is.`);
      return false;
    }
    const now = readFile(dest, MAX_AGENT_BYTES);
    // `replacing` is the copy a reimport set out to replace: if that reimport
    // failed partway, the old copy is still ACP's own.
    const digest = now.bytes ? sha256(now.bytes) : '';
    if (digest !== own.sha256 && digest !== own.replacing) {
      report.refused.push(`${item.id}: ${relative} changed since ACP copied it. It was left as it is; move your changes elsewhere to import it again.`);
      return false;
    }
  }
  const read = readFile(item.path!, MAX_AGENT_BYTES);
  if (!read.bytes) { report.refused.push(`${item.id}: the file ${read.problem}.`); return false; }
  const kinds = findSecrets(read.bytes.toString('utf8'));
  if (kinds.length) { report.refused.push(`${item.id}: looks like it contains a secret (${kinds.join(', ')}). Not imported.`); return false; }
  // The record is saved before the copy is written, so a copy on disk is
  // always one the record says is ACP's; if the copy then fails, the record
  // is put back. (cannotWrite above already kept the copy out of Git.)
  const before = Object.hasOwn(record.agents, item.name) ? record.agents[item.name] : undefined;
  const restore = () => { if (before) record.agents[item.name] = before; else delete record.agents[item.name]; };
  // Until the new copy is written, the record also keeps the digest of the
  // copy on disk, so a failure at any later step, putting the record back
  // included, leaves a copy the record still recognises.
  const onDisk = fs.existsSync(dest) ? readFile(dest, MAX_AGENT_BYTES).bytes : undefined;
  const entry = { id: item.id, from: item.from, summary: item.summary, sha256: sha256(read.bytes) };
  record.agents[item.name] = onDisk ? { ...entry, replacing: sha256(onDisk) } : entry;
  try {
    savePluginRecord(root, record);
  } catch (error) {
    restore();
    report.refused.push(`${item.id}: its record could not be saved (${error instanceof Error ? error.message : error}). Nothing was copied.`);
    return false;
  }
  try {
    writeWhole(dest, read.bytes.toString('utf8'));
  } catch (error) {
    restore();
    try { savePluginRecord(root, record); } catch { /* the saved record still recognises the old copy through `replacing` */ }
    report.refused.push(`${item.id}: ${relative} could not be written (${error instanceof Error ? error.message : error}).`);
    return false;
  }
  // The copy is the new one now; the end of the import saves the record without `replacing`.
  record.agents[item.name] = entry;
  // Codex has no subagent format, and turning one into a skill would make a
  // role description read as a how-to; it is listed as Claude Code only.
  report.notes.push(`${item.name}: copied to ${relative} for Claude Code only; Codex and OpenCode do not read it. It is this computer only and kept out of Git.`);
  return true;
}

function importHook(item: FoundItem, record: PluginRecord, report: ImportReport): boolean {
  const hook = item.hook!;
  if (record.hooks[item.name]?.enabled) {
    report.refused.push(`${item.id}: it is on. Turn it off first with acp import --disable-hook ${item.name}, then import it again.`);
    return false;
  }
  const kinds = findSecrets(hook.command);
  if (kinds.length) { report.refused.push(`${item.id}: its command looks like it contains a secret (${kinds.join(', ')}). Not imported.`); return false; }
  const named = hookScripts(hook.command);
  if (named.unreadable) { report.refused.push(`${item.id}: its command uses the plugin folder in a way ACP cannot check, so a plugin update could change what it runs unseen. Not imported.`); return false; }
  const checked = checkScripts(item.plugin!.dir, named.scripts);
  if (!checked.scripts) { report.refused.push(`${item.id}: ${checked.problem}. Not imported.`); return false; }
  record.hooks[item.name] = {
    id: item.id, from: item.from, plugin: item.plugin!.name, pluginRoot: item.plugin!.dir,
    event: hook.event, matcher: hook.matcher, command: hook.command, timeout: hook.timeout,
    scripts: checked.scripts, enabled: false,
  };
  report.notes.push(`${item.name}: recorded off. It runs on ${where(hook)} in Claude Code only after you run: acp import --enable-hook ${item.name}`);
  return true;
}

/** Imports one plugin part into `record`. Returns whether it came in. */
export function importPluginPart(item: FoundItem, root: string, record: PluginRecord, shared: { [name: string]: CleanServer }, report: ImportReport): boolean {
  // Checked before anything is written, so a refused record leaves nothing behind.
  const problem = cannotWrite(root, RECORD);
  if (problem) { report.refused.push(`${item.id}: ${problem}.`); return false; }
  const section = item.kind === 'mcp' ? record.servers : item.kind === 'hook' ? record.hooks : undefined;
  const before = section && Object.hasOwn(section, item.name) ? section[item.name] : undefined;
  const done = item.kind === 'mcp' ? importServer(item, record, shared, report)
    : item.kind === 'agent' ? importAgent(item, root, record, report)
      : item.kind === 'hook' ? importHook(item, record, report)
        : false;
  if (!done) return false;
  // Each part is saved as it comes in, so what the report calls imported is
  // exactly what is on disk, whatever happens to a later part.
  try {
    savePluginRecord(root, record);
  } catch (error) {
    // A subagent's record was already saved with its copy; only dropping the
    // digest of the copy it replaced is lost, which does no harm.
    if (section) {
      if (before === undefined) delete section[item.name]; else (section as Record<string, unknown>)[item.name] = before;
      report.refused.push(`${item.id}: the plugin record could not be saved (${error instanceof Error ? error.message : error}). Not imported.`);
      return false;
    }
  }
  report.imported.push(item.id);
  return true;
}

// ---- Turning a hook on and off ----

export interface HookResult { ok: boolean; message: string }

function findHook(record: PluginRecord, pick: string): [string, HookRecord] | undefined {
  if (Object.hasOwn(record.hooks, pick)) return [pick, record.hooks[pick]];
  return Object.entries(record.hooks).find(([, hook]) => hook.id === pick);
}

function readSettings(root: string): { settings?: Record<string, unknown>; problem?: string } {
  const blocked = cannotWrite(root, SETTINGS) ?? cannotWrite(root, RECORD);
  if (blocked) return { problem: blocked };
  const file = path.join(root, SETTINGS);
  if (!fs.existsSync(file)) return { settings: {} };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObject(data)) return { problem: `${SETTINGS} is not a JSON object` };
    // Hooks in a shape Claude Code does not read are still the person's
    // text: writing over them would lose it without a word.
    if (data.hooks !== undefined && !isObject(data.hooks)) return { problem: `"hooks" in ${SETTINGS} is not an object of events. Fix it by hand first` };
    return { settings: data };
  } catch (error) {
    // Rewriting a file ACP cannot read would lose what the person put there.
    return { problem: `${SETTINGS} could not be read (${error instanceof Error ? error.message : error})` };
  }
}

/** Whether the plugin's own hooks.json still has this event, matcher and command. */
function pluginStillHas(hook: HookRecord): boolean {
  let data: unknown;
  try { data = JSON.parse(fs.readFileSync(path.join(hook.pluginRoot, 'hooks/hooks.json'), 'utf8')); } catch { return false; }
  const events = isObject(data) && isObject(data.hooks) ? data.hooks : {};
  const groups = Object.hasOwn(events, hook.event) && Array.isArray(events[hook.event]) ? events[hook.event] as unknown[] : [];
  return groups.some(group => isObject(group) && ((typeof group.matcher === 'string' && group.matcher) || undefined) === hook.matcher
    && Array.isArray(group.hooks) && group.hooks.some(entry => isObject(entry) && entry.type === 'command' && entry.command === hook.command));
}

const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * Takes out of `hooks` every entry `drop` picks. A group, or an event, that
 * this leaves empty goes too; everything else, empty groups and events the
 * person had included, stays exactly as it was. Says whether anything went.
 */
function dropEntries(hooks: Record<string, unknown>, drop: (event: string, group: Record<string, unknown>, entry: unknown) => boolean): boolean {
  let removed = false;
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    let changed = false;
    const kept = groups.flatMap(group => {
      if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(entry => drop(event, group, entry))) return [group];
      changed = true;
      const left = group.hooks.filter(entry => !drop(event, group, entry));
      return left.length ? [{ ...group, hooks: left }] : [];
    });
    if (!changed) continue;
    removed = true;
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return removed;
}

const markedFor = (name: string) => (entry: unknown) => isObject(entry) && typeof entry.command === 'string' && entry.command.startsWith(`: acp-hook ${name}; `);

/** Whether `entry` runs exactly `command`; an entry with no command, such as a prompt hook, never does. */
const runs = (entry: unknown, command: string | undefined) => command !== undefined && isObject(entry) && entry.command === command;

export function enableHook(root: string, pick: string): HookResult {
  const { record, problem: unreadable } = readPluginRecord(root);
  if (!record) return { ok: false, message: `${pick} was not turned on: ${unreadable}.` };
  const found = findHook(record, pick);
  if (!found) return { ok: false, message: `${pick} was not imported. Import it first: acp import ${pick} --yes` };
  const [name, hook] = found;
  const { settings, problem } = readSettings(root);
  if (!settings) return { ok: false, message: `${name} was not turned on: ${problem}.` };
  // Outside its plugin, Claude Code does not set CLAUDE_PLUGIN_ROOT, so the
  // command sets it first and is otherwise exactly as recorded. It starts
  // with `: acp-hook <name>`, a shell no-op, so each hook's entry is its own
  // even when two hooks run the same command.
  const command = `: acp-hook ${name}; CLAUDE_PLUGIN_ROOT=${shellQuote(hook.pluginRoot)}; export CLAUDE_PLUGIN_ROOT; ${hook.command}`;
  const hooks = isObject(settings.hooks) ? settings.hooks : {};
  if (hooks[hook.event] !== undefined && !Array.isArray(hooks[hook.event])) {
    return { ok: false, message: `${name} was not turned on: "hooks"."${hook.event}" in ${SETTINGS} is not a list of groups. Fix it by hand first.` };
  }
  // An entry of this hook's left by an interrupted change or a lost record,
  // under a matcher or with a command the plugin no longer has, goes: once
  // on, the hook runs only as it is now.
  const marked = markedFor(name);
  const current = (event: string, group: Record<string, unknown>, entry: unknown) => event === hook.event
    && (group.matcher || undefined) === hook.matcher && isObject(entry) && entry.command === command;
  const stale = dropEntries(hooks, (event, group, entry) => marked(entry) && !current(event, group, entry));
  const groups = Array.isArray(hooks[hook.event]) ? hooks[hook.event] as unknown[] : [];
  // A retry after a failed step finds the entry already there and does not add it twice.
  const present = groups.some(group => isObject(group) && Array.isArray(group.hooks) && group.hooks.some(entry => current(hook.event, group, entry)));
  if (hook.enabled && present && !stale) return { ok: true, message: `${name} is already on.` };
  // The record is a file in the project; the installed plugin is the source.
  // The hook must still be there, exactly as recorded, before it can run.
  if (!pluginStillHas(hook)) return { ok: false, message: `${name} was not turned on: the plugin ${hook.plugin} no longer has this hook as it was imported (${where(hook)}). Import it again to review it.` };
  // The scripts must be the ones that were checked: a plugin update could
  // have changed what the hook runs after the person looked at it.
  const now = checkScripts(hook.pluginRoot, hook.scripts.map(script => script.path));
  if (!now.scripts) return { ok: false, message: `${name} was not turned on: ${now.problem}.` };
  const changed = hook.scripts.filter((script, i) => now.scripts![i].sha256 !== script.sha256).map(script => script.path);
  if (changed.length) return { ok: false, message: `${name} was not turned on: ${changed.join(', ')} changed since it was imported. Import it again to review the new version.` };

  // The record is saved first, so a hook in the settings is always one the
  // record knows is on and --disable-hook can find. If the settings write
  // then fails, the record is put back.
  try {
    record.hooks[name] = { ...hook, enabled: true, enabledCommand: command };
    savePluginRecord(root, record);
  } catch (error) {
    return { ok: false, message: `${name} was not turned on: its record could not be saved (${error instanceof Error ? error.message : error}).` };
  }
  if (!present) {
    const entry: Record<string, unknown> = { type: 'command', command };
    if (hook.timeout !== undefined) entry.timeout = hook.timeout;
    groups.push({ ...(hook.matcher ? { matcher: hook.matcher } : {}), hooks: [entry] });
    hooks[hook.event] = groups;
  }
  if (!present || stale) {
    settings.hooks = hooks;
    try {
      // Claude Code keeps this file on this computer; readSettings made sure Git does too.
      writeWhole(path.join(root, SETTINGS), `${JSON.stringify(settings, null, 2)}\n`);
    } catch (error) {
      record.hooks[name] = hook;
      try { savePluginRecord(root, record); } catch { /* the record still says on; --disable-hook clears it */ }
      return { ok: false, message: `${name} was not turned on: ${SETTINGS} could not be written (${error instanceof Error ? error.message : error}).` };
    }
  }
  return {
    ok: true,
    message: [
      `Turned on ${name}. Claude Code will run this command on ${where(hook)} in this project, without asking:`,
      `  ${command}`,
      ...(hook.scripts.length ? [`It runs these files from the plugin ${hook.plugin}: ${hook.scripts.map(script => script.path).join(', ')}`] : []),
      `Written to ${SETTINGS}, which stays on this computer.`,
      `If the plugin ${hook.plugin} is also turned on in Claude Code, its own copy of this hook runs there as well.`,
      `To turn it off: acp import --disable-hook ${name}`,
    ].join('\n'),
  };
}

export function disableHook(root: string, pick: string): HookResult {
  const { record, problem: unreadable } = readPluginRecord(root);
  if (!record) return { ok: false, message: `${pick} was not turned off: ${unreadable}.` };
  const found = findHook(record, pick);
  if (!found) return { ok: false, message: `${pick} was not imported, so there is nothing to turn off.` };
  const [name, hook] = found;
  const { settings, problem } = readSettings(root);
  if (!settings) return { ok: false, message: `${name} was not turned off: ${problem}. Remove its entry (it starts with ": acp-hook ${name};") from ${SETTINGS} by hand.` };
  const hooks = isObject(settings.hooks) ? settings.hooks : {};
  // Every entry carrying this hook's marker goes, under any event and
  // matcher: one left by an interrupted change or a lost record may sit
  // where the plugin no longer puts it, or run an older command. Entries
  // the person added carry no marker and stay.
  const marked = markedFor(name);
  const removed = dropEntries(hooks, (_event, _group, entry) => marked(entry) || runs(entry, hook.enabledCommand));
  if (!hook.enabled && !removed) return { ok: true, message: `${name} is already off.` };
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
  // The record is saved first, as when turning a hook on; if the settings
  // then cannot be written, it is put back, so the two agree on either path.
  const { enabledCommand: _dropped, ...off } = hook;
  record.hooks[name] = { ...off, enabled: false };
  try {
    savePluginRecord(root, record);
  } catch (error) {
    return { ok: false, message: `${name} was not turned off: its record could not be saved (${error instanceof Error ? error.message : error}). Nothing was changed.` };
  }
  try {
    writeWhole(path.join(root, SETTINGS), `${JSON.stringify(settings, null, 2)}\n`);
  } catch (error) {
    record.hooks[name] = hook;
    try { savePluginRecord(root, record); } catch { /* the entry keeps its marker, so --disable-hook still finds it */ }
    return { ok: false, message: `${name} was not turned off: ${SETTINGS} could not be written (${error instanceof Error ? error.message : error}).` };
  }
  // "Off" is said only from what is on disk now: a write that seemed to go
  // through but left an entry would leave the hook running unnoticed.
  const after = readSettings(root);
  const left = after.settings && isObject(after.settings.hooks)
    ? Object.values(after.settings.hooks).some(groups => Array.isArray(groups) && groups.some(group =>
      isObject(group) && Array.isArray(group.hooks) && group.hooks.some(marked)))
    : !after.settings;
  if (left) {
    record.hooks[name] = hook;
    try { savePluginRecord(root, record); } catch { /* the entry keeps its marker, so --disable-hook still finds it */ }
    return { ok: false, message: `${name} may still run: ${SETTINGS} still has its entry (it starts with ": acp-hook ${name};") after writing${after.problem ? ` (${after.problem})` : ''}. Run acp import --disable-hook ${name} again, or remove it by hand.` };
  }
  return { ok: true, message: `Turned off ${name}. It stays recorded; turn it on again with acp import --enable-hook ${name}` };
}
