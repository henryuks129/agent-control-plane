// Finds the skills, slash commands, MCP servers and plugins a person already
// has in Claude Code, Codex and OpenCode. It only reads; nothing here writes.
//
// Where each agent keeps them comes from its own documentation and was
// checked against real installs (docs/guides/import.md has the table and the
// sources). A folder or file that is missing is simply skipped: most people
// have one or two of these agents, not all three.

import fs from 'node:fs';
import path from 'node:path';
import { parseToml } from './toml.js';
import { cleanServer, type RawServer } from './mcp.js';
import { findSecrets } from '../memory/agents-file.js';

export type Agent = 'claude' | 'codex' | 'opencode';
export type Kind = 'skill' | 'command' | 'mcp' | 'agent' | 'hook';

export const AGENT_NAMES: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };

export interface FoundItem {
  /** `agent:kind:name`, what the person types to pick it. */
  id: string;
  agent: Agent;
  kind: Kind;
  name: string;
  /** Which agent and which place, for the person: `Codex, all projects (~/.codex/config.toml)`. */
  from: string;
  summary: string;
  /** The skill folder or command file. */
  path?: string;
  /** For a plugin's skill: the plugin folder, where its licence is. */
  licenceDir?: string;
  server?: RawServer;
  /** For a part of a Claude Code plugin: which plugin, and its folder on this computer. */
  plugin?: { name: string; dir: string };
  /** For a plugin's hook: what it runs, and on which event. */
  hook?: PluginHook;
}

export interface PluginHook {
  event: string;
  matcher?: string;
  /** Exactly as the plugin wrote it, `${CLAUDE_PLUGIN_ROOT}` included. */
  command: string;
  timeout?: number;
}

export interface CannotMove {
  agent: Agent;
  name: string;
  reason: string;
}

export interface Scan {
  items: FoundItem[];
  cannotMove: CannotMove[];
  /** Files that exist but could not be read. */
  problems: string[];
}

export interface Where {
  /** The person's home folder. A parameter so tests can use a fixture. */
  home: string;
  /** The project ACP is working in. */
  root: string;
}

/** The fields in a Markdown file's front matter. Only single-line values are read. */
export function frontMatter(text: string): { field: (name: string) => string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const header = match?.[1] ?? '';
  return {
    field: name => new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(header)?.[1].trim().replace(/^["']|["']$/g, '') ?? '',
    body: match ? text.slice(match[0].length) : text,
  };
}

function firstLine(text: string): string {
  return text.split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean)?.slice(0, 120) ?? '';
}

/**
 * Reads JSON that may have comments and trailing commas, as OpenCode allows.
 * Both are removed only outside strings, so a URL with `//` stays whole.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else if (c === '}' || c === ']') {
      // Comments are already gone from `out`, so a trailing comma is found
      // even with a comment between it and the bracket. `out` never ends
      // inside a string here: strings are copied whole above.
      out = out.replace(/,\s*$/, '') + c;
    } else out += c;
  }
  return JSON.parse(out);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];

class Scanner {
  readonly scan: Scan = { items: [], cannotMove: [], problems: [] };
  // When ACP runs in the home folder, "all projects" and "this project" are
  // the same files; each is read once.
  readonly seen = new Set<string>();
  constructor(readonly where: Where) {}

  first(place: string): boolean {
    if (this.seen.has(place)) return false;
    this.seen.add(place);
    return true;
  }

  shown(file: string): string {
    const relative = (base: string, prefix: string) => {
      const rel = path.relative(base, file);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `${prefix}${rel.split(path.sep).join('/')}` : null;
    };
    return relative(this.where.root, '') ?? relative(this.where.home, '~/') ?? file;
  }

  add(item: Omit<FoundItem, 'id'>) {
    let id = `${item.agent}:${item.kind}:${item.name}`;
    // The same name in two places (all projects and this project) stays two
    // choices, so the person can tell which copy they pick.
    for (let n = 2; this.scan.items.some(existing => existing.id === id); n++) id = `${item.agent}:${item.kind}:${item.name}@${n}`;
    this.scan.items.push({ id, ...item });
  }

  read(file: string): string | null {
    try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
  }

  /** A config file, or null when it is missing or broken (broken is reported). */
  config(file: string, parse: (text: string) => unknown): Record<string, unknown> | null {
    if (!this.first(file)) return null;
    const text = this.read(file);
    if (text === null) return null;
    try {
      const data = parse(text);
      return isObject(data) ? data : null;
    } catch (error) {
      this.scan.problems.push(`${this.shown(file)} could not be read: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  skills(agent: Agent, dir: string, from: string, licenceDir?: string) {
    if (!this.first(dir)) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const folder = path.join(dir, entry.name);
      const text = this.read(path.join(folder, 'SKILL.md'));
      if (text === null) continue;
      const meta = frontMatter(text);
      this.add({ agent, kind: 'skill', name: entry.name, from: `${from} (${this.shown(dir)})`, summary: meta.field('description') || firstLine(meta.body), path: folder, licenceDir });
    }
  }

  commands(agent: Agent, dir: string, from: string, nested = true) {
    if (!this.first(dir)) return;
    const walk = (folder: string, prefix: string[]) => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory() && nested) walk(file, [...prefix, entry.name]);
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          const meta = frontMatter(this.read(file) ?? '');
          // A command in a subfolder (`frontend/component.md`) gets one flat
          // name, because a skill is one folder in `.acp/skills/`.
          const name = [...prefix, entry.name.slice(0, -3)].join('-');
          this.add({ agent, kind: 'command', name, from: `${from} (${this.shown(dir)})`, summary: meta.field('description') || firstLine(meta.body), path: file });
        }
      }
    };
    walk(dir, []);
  }

  server(agent: Agent, name: string, from: string, raw: RawServer, plugin?: FoundItem['plugin']) {
    // The list is printed, so it shows the cleaned form: no secret reaches the screen either.
    const { server } = cleanServer(raw);
    const what = server.url ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ').slice(0, 70);
    this.add({ agent, kind: 'mcp', name, from, summary: what, server: raw, plugin });
  }
}

// ---- Claude Code ----
// Skills: ~/.claude/skills/, .claude/skills/. Commands (the older form of a
// skill): ~/.claude/commands/, .claude/commands/. MCP: ~/.claude.json
// (`mcpServers` for all projects, `projects.<path>.mcpServers` for one
// project) and .mcp.json in the project. Plugins: installed_plugins.json
// lists each one's folder.

function claudeServer(value: Record<string, unknown>): RawServer {
  return {
    command: typeof value.command === 'string' ? value.command : undefined,
    args: strings(value.args),
    env: isObject(value.env) ? value.env : undefined,
    url: typeof value.url === 'string' ? value.url : undefined,
    headers: isObject(value.headers) ? value.headers : undefined,
  };
}

function claudeServers(s: Scanner, servers: unknown, from: string) {
  if (!isObject(servers)) return;
  for (const [name, value] of Object.entries(servers)) {
    if (isObject(value)) s.server('claude', name, from, claudeServer(value));
  }
}

const PLUGIN_ROOT = /\$\{CLAUDE_PLUGIN_ROOT\}/g;

/**
 * A plugin's MCP servers, subagents and hooks. Each is listed for import;
 * what ACP cannot carry is added to `left` with the reason.
 */
function pluginParts(s: Scanner, name: string, dir: string, left: string[]) {
  const plugin = { name, dir };
  const from = `Claude Code, plugin ${name}`;

  // `.mcp.json` is `{ mcpServers: {...} }` in most plugins and the servers
  // alone in some; both are read.
  const mcp = s.config(path.join(dir, '.mcp.json'), JSON.parse);
  const servers = mcp && isObject(mcp.mcpServers) ? mcp.mcpServers : mcp ?? {};
  for (const [server, value] of Object.entries(servers)) {
    if (!isObject(value)) continue;
    // Claude Code fills in the plugin's folder when it starts the server.
    // ACP fills in the same folder, which is why the server is kept on this
    // computer only. Any other plugin variable has no value outside Claude Code.
    const text = JSON.stringify(value);
    const other = /\$\{(CLAUDE_PLUGIN_(?!ROOT\})\w*)\}/.exec(text);
    if (other) { left.push(`MCP server ${server} uses \${${other[1]}}, which only Claude Code can fill in`); continue; }
    const resolved = JSON.parse(text.replace(PLUGIN_ROOT, () => JSON.stringify(dir).slice(1, -1))) as Record<string, unknown>;
    s.server('claude', server, `${from} (${s.shown(path.join(dir, '.mcp.json'))})`, claudeServer(resolved), plugin);
  }

  const agents = path.join(dir, 'agents');
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(agents, { withFileTypes: true }); } catch { /* no subagents */ }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(agents, entry.name);
    const meta = frontMatter(s.read(file) ?? '');
    const summary = meta.field('description') || firstLine(meta.body);
    // The list prints the summary, so one holding a secret is not listed at all.
    if (findSecrets(summary).length) { left.push(`subagent ${entry.name.slice(0, -3)}, whose description looks like it holds a secret`); continue; }
    s.add({ agent: 'claude', kind: 'agent', name: entry.name.slice(0, -3), from: `${from} (${s.shown(agents)})`, summary, path: file, plugin });
  }

  const hooksFile = path.join(dir, 'hooks/hooks.json');
  const hooks = s.config(hooksFile, JSON.parse);
  const events = hooks && isObject(hooks.hooks) ? hooks.hooks : {};
  for (const [event, groups] of Object.entries(events)) {
    let n = 0;
    for (const group of Array.isArray(groups) ? groups.filter(isObject) : []) {
      const matcher = typeof group.matcher === 'string' && group.matcher ? group.matcher : undefined;
      for (const hook of Array.isArray(group.hooks) ? group.hooks.filter(isObject) : []) {
        if (hook.type !== 'command' || typeof hook.command !== 'string') {
          left.push(`a ${String(hook.type ?? 'unknown')} hook on ${event}, which only Claude Code can run`);
          continue;
        }
        // The list prints the command in full, so one holding a secret is not listed at all.
        if (findSecrets(`${matcher ?? ''} ${hook.command}`).length) { left.push(`a hook on ${event} whose command looks like it holds a secret`); continue; }
        n++;
        const found: PluginHook = { event, matcher, command: hook.command, timeout: typeof hook.timeout === 'number' ? hook.timeout : undefined };
        s.add({ agent: 'claude', kind: 'hook', name: `${name}-${event}-${n}`, from: `${from} (${s.shown(hooksFile)})`, summary: `${event}${matcher ? ` (${matcher})` : ''}: ${hook.command}`, plugin, hook: found });
      }
    }
  }
}

function scanClaude(s: Scanner) {
  const { home, root } = s.where;
  s.skills('claude', path.join(home, '.claude/skills'), 'Claude Code, all projects');
  s.skills('claude', path.join(root, '.claude/skills'), 'Claude Code, this project');
  s.commands('claude', path.join(home, '.claude/commands'), 'Claude Code, all projects');
  s.commands('claude', path.join(root, '.claude/commands'), 'Claude Code, this project');

  const user = s.config(path.join(home, '.claude.json'), JSON.parse);
  if (user) {
    claudeServers(s, user.mcpServers, 'Claude Code, all projects (~/.claude.json)');
    const projects = isObject(user.projects) ? user.projects : {};
    const mine = projects[root] ?? projects[path.resolve(root)];
    if (isObject(mine)) claudeServers(s, mine.mcpServers, 'Claude Code, this project only (~/.claude.json)');
  }
  const shared = s.config(path.join(root, '.mcp.json'), JSON.parse);
  if (shared) claudeServers(s, shared.mcpServers, 'Claude Code, this project (.mcp.json)');

  const installed = s.config(path.join(home, '.claude/plugins/installed_plugins.json'), JSON.parse);
  const plugins = installed && isObject(installed.plugins) ? installed.plugins : {};
  for (const [key, installs] of Object.entries(plugins)) {
    const install = Array.isArray(installs) ? installs.find(isObject) : undefined;
    const dir = install && typeof install.installPath === 'string' ? install.installPath : '';
    const name = key.split('@')[0];
    if (!dir || !fs.existsSync(dir)) {
      s.scan.cannotMove.push({ agent: 'claude', name, reason: 'listed as installed, but its folder is not on this computer.' });
      continue;
    }
    // A plugin's skills and commands are plain Markdown, so they can move.
    s.skills('claude', path.join(dir, 'skills'), `Claude Code, plugin ${name}`, dir);
    s.commands('claude', path.join(dir, 'commands'), `Claude Code, plugin ${name}`);
    const kept: string[] = [];
    pluginParts(s, name, dir, kept);
    // The rest only means something inside Claude Code.
    const parts: Array<[string, string]> = [['.lsp.json', 'language servers'], ['output-styles', 'output styles'], ['bin', 'programs it runs']];
    kept.push(...parts.filter(([part]) => fs.existsSync(path.join(dir, part))).map(([, what]) => what));
    if (kept.length) s.scan.cannotMove.push({ agent: 'claude', name, reason: `${kept.join('; ')}. These work only inside Claude Code, so they stay there. Its other parts are listed above.` });
  }
}

// ---- Codex ----
// Skills: ~/.agents/skills/ and .agents/skills/ (current), ~/.codex/skills/
// (the older place, still used). Prompts: ~/.codex/prompts/*.md, top level
// only. MCP: `[mcp_servers.<name>]` in ~/.codex/config.toml and, for trusted
// projects, .codex/config.toml. Plugins: `[plugins."<name>@<market>"]`.

function codexConfig(s: Scanner, file: string, from: string) {
  const config = s.config(file, parseToml);
  if (!config) return;
  const servers = isObject(config.mcp_servers) ? config.mcp_servers : {};
  for (const [name, value] of Object.entries(servers)) {
    if (!isObject(value)) continue;
    // `env_vars` lists names to pass through, as strings or `{ name, source }`.
    const envNames = (Array.isArray(value.env_vars) ? value.env_vars : [])
      .map(entry => typeof entry === 'string' ? entry : isObject(entry) && typeof entry.name === 'string' ? entry.name : '')
      .filter(Boolean);
    const envHeaders = isObject(value.env_http_headers) ? value.env_http_headers : {};
    s.server('codex', name, `${from} (${s.shown(file)})`, {
      command: typeof value.command === 'string' ? value.command : undefined,
      args: strings(value.args),
      env: isObject(value.env) ? value.env : undefined,
      envNames: [...envNames, ...Object.values(envHeaders).map(String)],
      url: typeof value.url === 'string' ? value.url : undefined,
      headers: { ...(isObject(value.http_headers) ? value.http_headers : {}), ...envHeaders },
      tokenEnv: typeof value.bearer_token_env_var === 'string' ? value.bearer_token_env_var : undefined,
    });
  }
  const plugins = isObject(config.plugins) ? config.plugins : {};
  for (const name of Object.keys(plugins)) {
    s.scan.cannotMove.push({ agent: 'codex', name, reason: 'a Codex plugin is installed and run by Codex, and its parts have no documented layout ACP can read. It stays in Codex.' });
  }
}

function scanCodex(s: Scanner) {
  const { home, root } = s.where;
  s.skills('codex', path.join(home, '.agents/skills'), 'Codex, all projects');
  s.skills('codex', path.join(home, '.codex/skills'), 'Codex, all projects');
  s.skills('codex', path.join(root, '.agents/skills'), 'Codex, this project');
  s.commands('codex', path.join(home, '.codex/prompts'), 'Codex, all projects', false);
  codexConfig(s, path.join(home, '.codex/config.toml'), 'Codex, all projects');
  codexConfig(s, path.join(root, '.codex/config.toml'), 'Codex, this project');
}

// ---- OpenCode ----
// Config: ~/.config/opencode/opencode.json(c), and opencode.json(c) or
// .opencode/opencode.json(c) in the project. MCP is `mcp.servers.<name>` in
// newer versions and `mcp.<name>` in older ones; both are read. Skills:
// ~/.config/opencode/skills/, .opencode/skills/. Commands: `commands/` (and
// the older `command/`). Plugins: the `plugin`/`plugins` list and files in
// a `plugins/` folder. OpenCode also reads the Claude Code and `.agents`
// skill folders; those are already listed under their own agent.

function openCodeConfig(s: Scanner, file: string, from: string) {
  const config = s.config(file, parseJsonc);
  if (!config) return;
  const mcp = isObject(config.mcp) ? config.mcp : {};
  const servers = isObject(mcp.servers) ? mcp.servers : mcp;
  for (const [name, value] of Object.entries(servers)) {
    if (!isObject(value) || !(value.type || value.command || value.url)) continue;
    const command = strings(value.command);
    s.server('opencode', name, `${from} (${s.shown(file)})`, {
      command: command[0],
      args: command.slice(1),
      env: isObject(value.environment) ? value.environment : undefined,
      url: typeof value.url === 'string' ? value.url : undefined,
      headers: isObject(value.headers) ? value.headers : undefined,
    });
  }
  for (const name of [...strings(config.plugin), ...strings(config.plugins)]) {
    s.scan.cannotMove.push({ agent: 'opencode', name, reason: 'an OpenCode plugin is code that runs on OpenCode events. It stays in OpenCode.' });
  }
}

function scanOpenCode(s: Scanner) {
  const { home, root } = s.where;
  const global = path.join(home, '.config/opencode');
  for (const file of ['opencode.json', 'opencode.jsonc']) openCodeConfig(s, path.join(global, file), 'OpenCode, all projects');
  for (const file of ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']) openCodeConfig(s, path.join(root, file), 'OpenCode, this project');
  s.skills('opencode', path.join(global, 'skills'), 'OpenCode, all projects');
  s.skills('opencode', path.join(root, '.opencode/skills'), 'OpenCode, this project');
  for (const folder of ['commands', 'command']) {
    s.commands('opencode', path.join(global, folder), 'OpenCode, all projects');
    s.commands('opencode', path.join(root, '.opencode', folder), 'OpenCode, this project');
  }
  for (const dir of [path.join(global, 'plugins'), path.join(global, 'plugin'), path.join(root, '.opencode/plugins'), path.join(root, '.opencode/plugin')]) {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names.filter(name => !name.startsWith('.')).sort()) {
      s.scan.cannotMove.push({ agent: 'opencode', name, reason: `an OpenCode plugin (${s.shown(path.join(dir, name))}) is code that runs on OpenCode events. It stays in OpenCode.` });
    }
  }
}

export function scanAgents(where: Where): Scan {
  const scanner = new Scanner({ home: path.resolve(where.home), root: path.resolve(where.root) });
  scanClaude(scanner);
  scanCodex(scanner);
  scanOpenCode(scanner);
  return scanner.scan;
}
