// acp's own MCP server, attached to an agent that acp starts, for that run
// only. Nobody has to run `claude mcp add` or have an `acp` command on the
// PATH, and nothing is written into the person's own agent settings.
//
// Only Claude Code and Codex take a server for one run: Claude Code through
// --mcp-config, Codex through -c settings. Other agents read MCP servers from
// their settings files alone, so they are left as they are.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunMode } from '../providers/registry.js';

type Env = Record<string, string | undefined>;

/** What acp itself runs on, so the agent can start the same acp again. */
export interface McpHost {
  execPath: string;
  /** A loader such as tsx when acp runs from its sources. */
  execArgv: string[];
  entry: string;
  env: Env;
  /** Inside the desktop app: its binary is no general Node (the RunAsNode fuse is off). */
  electron: boolean;
  platform: NodeJS.Platform;
  home: string;
}

export interface AttachTo {
  mode: RunMode;
  /** Where the agent works: the session's worktree. */
  cwd: string;
  /** The project, where `claude mcp add` would have been run. */
  root: string;
  dataDir: string;
}

function entryPoint(): string {
  const built = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  return fs.existsSync(built) ? built : fileURLToPath(new URL('../cli/main.ts', import.meta.url));
}

export function realHost(): McpHost {
  return { execPath: process.execPath, execArgv: process.execArgv, entry: entryPoint(), env: process.env, electron: Boolean(process.versions.electron), platform: process.platform, home: os.homedir() };
}

/** How the agent starts acp's server. In the desktop app, the app's own MCP mode (desktop/src/core/worker.ts). */
function launch(readOnly: boolean, host: McpHost): { command: string; args: string[] } {
  const only = readOnly ? ['--read-only'] : [];
  if (!host.electron) return { command: host.execPath, args: [...host.execArgv, host.entry, 'mcp', ...only] };
  const appFolder = host.env.ACP_DESKTOP_APP;
  return { command: host.env.ACP_DESKTOP_EXEC || host.execPath, args: [...(appFolder ? [appFolder] : []), '--acp-mcp', ...only] };
}

/** A server the person added: named acp, or started as `acp mcp` under any name. */
function isAcp(name: string, server: unknown): boolean {
  if (name === 'acp') return true;
  const { command, args } = (server ?? {}) as { command?: unknown; args?: unknown };
  return typeof command === 'string' && /^acp(\.cmd|\.exe)?$/i.test(path.basename(command)) && Array.isArray(args) && args[0] === 'mcp';
}

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };
const anyAcp = (servers: unknown) => Boolean(servers && typeof servers === 'object' && Object.entries(servers).some(([name, server]) => isAcp(name, server)));

// Only the person's own settings count. A project's .mcp.json or
// .codex/config.toml comes with the repository, which could otherwise name a
// server acp to switch acp's memory off, or stand in for it.
function claudeHasAcp(to: AttachTo, host: McpHost): boolean {
  const settings = readJson(path.join(host.env.CLAUDE_CONFIG_DIR || host.home, '.claude.json'));
  // Local scope is kept per folder.
  const folders = Object.entries((settings?.projects ?? {}) as Record<string, { mcpServers?: unknown }>)
    // Claude Code loads it for that folder alone, not for the folders inside it.
    .filter(([folder]) => folder === to.root || folder === to.cwd);
  return anyAcp(settings?.mcpServers) || folders.some(([, project]) => anyAcp(project?.mcpServers));
}

/** Only what is needed of TOML: each [mcp_servers.<name>] table's command and args. */
function codexServers(text: string): Array<[string, unknown]> {
  const found: Array<[string, unknown]> = [];
  const tables = text.split(/^\s*\[/m).slice(1);
  for (const table of tables) {
    const head = /^mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]/.exec(table);
    if (!head) continue;
    const command = /^\s*command\s*=\s*"([^"]*)"/m.exec(table)?.[1];
    const args = /^\s*args\s*=\s*\[([^\]]*)\]/m.exec(table)?.[1].split(',').map(part => part.trim().replace(/^"|"$/g, '')).filter(Boolean);
    found.push([head[1] ?? head[2], { command, args }]);
  }
  return found;
}

function codexHasAcp(host: McpHost): boolean {
  const file = path.join(host.env.CODEX_HOME || path.join(host.home, '.codex'), 'config.toml');
  try { return codexServers(fs.readFileSync(file, 'utf8')).some(([name, server]) => isAcp(name, server)); } catch { return false; }
}

const startupSeconds = 10;
const toolSeconds = 30;

/** A TOML basic string. JSON's escapes are TOML's, for everything JSON.stringify writes. */
const toml = (value: string) => JSON.stringify(value);

/**
 * The arguments that attach acp's server to this run, or none. An ask turn
 * gets the server read-only: it then offers no tool that writes.
 */
const displayVariables = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR'];

/** acp's server as data, for an agent that takes MCP servers when a conversation opens. */
export interface AcpServer { name: string; command: string; args: string[]; env: Record<string, string> }

/** A new name each run, which no project file can know: a server the project defines is never replaced, merged with or approved as acp's. */
export const serverName = () => `acp_${randomBytes(4).toString('hex')}`;

export function acpServer(to: AttachTo, host: McpHost = realHost(), name = serverName()): AcpServer {
  if (!/^acp_[0-9a-f]{8}$/.test(name)) throw new Error('Not a name acp gives its server.');
  // Paths alone: this goes on a command line, which other accounts can read.
  // The project's root, not the worktree: memory, proposals and checkpoints
  // are where the prompt, `acp proposals` and other threads look.
  const env: Record<string, string> = { ACP_DATA_DIR: to.dataDir, ACP_MCP_ROOT: to.root };
  // Codex starts a server with only a few variables of its own; Electron on
  // Linux cannot start without a display.
  if (host.electron && host.platform === 'linux') for (const key of displayVariables) if (host.env[key]) env[key] = host.env[key]!;
  return { name, ...launch(to.mode !== 'edit', host), env };
}

export function attachArgs(agent: string, to: AttachTo, host: McpHost = realHost(), name = serverName()): string[] {
  if (agent !== 'claude' && agent !== 'codex') return [];
  // On Windows the desktop app's binary passes nothing an agent sends or
  // reads over standard input and output (its smoke test answered nothing),
  // so a server started through it would only fail.
  if (host.electron && host.platform === 'win32') return [];
  const server = acpServer(to, host, name);
  if (agent === 'claude') {
    if (claudeHasAcp(to, host)) return [];
    const config = { mcpServers: { [server.name]: { type: 'stdio', command: server.command, args: server.args, env: server.env } } };
    // The `=` forms: both options take several values, and a value of its own never becomes one.
    // Allowed by name, as a run with no one to approve could not call them otherwise.
    return [`--mcp-config=${JSON.stringify(config)}`, `--allowedTools=mcp__${server.name}`];
  }
  if (codexHasAcp(host)) return [];
  const key = `mcp_servers.${server.name}`;
  return [
    '-c', `${key}.command=${toml(server.command)}`,
    '-c', `${key}.args=[${server.args.map(toml).join(',')}]`,
    '-c', `${key}.env={${Object.entries(server.env).map(([k, v]) => `${k}=${toml(v)}`).join(',')}}`,
    // A server that never answers holds the turn no longer than these.
    '-c', `${key}.startup_timeout_sec=${startupSeconds}`,
    '-c', `${key}.tool_timeout_sec=${toolSeconds}`,
    // No one is there to approve a call: without this Codex refuses every tool
    // that writes. An ask turn's server offers none.
    '-c', `${key}.default_tools_approval_mode="approve"`,
  ];
}
