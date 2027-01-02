// How each agent starts a conversation, continues it, and reports what it did.
//
// Each flag here was checked against the tool's own `--help` (Claude Code
// 2.1.190, Codex 0.160.0, OpenCode 1.19.6), and for Codex and OpenCode by a
// real two-turn conversation that recalled a word from the first turn.
//
// Kept beside the registry rather than in it while other work changes the
// registry; see ADR-0009 "Consequences". The permission flags still come
// from the registry, so a session may do exactly what a run may do.

import { randomUUID } from 'node:crypto';
import { findSecrets } from '../memory/agents-file.js';
import { agentById, checkModelName, type AgentId, type RunMode } from '../providers/registry.js';

export interface TurnArgs {
  mode: RunMode;
  /** The session's worktree. */
  cwd: string;
  model?: string;
  /** The agent's own conversation ID. Needed on every turn after the first. */
  agentSessionId?: string;
  firstTurn: boolean;
  /** Attaches acp's own MCP server for this turn (src/mcp/attach.ts). */
  mcp?: string[];
}

/**
 * Claude Code accepts a conversation ID chosen by the caller, so ACP knows it
 * before the agent starts. Codex and OpenCode choose their own, and report it
 * in their first event.
 */
export function newAgentSessionId(agent: AgentId): string | undefined {
  return agent === 'claude' ? randomUUID() : undefined;
}

export function sessionTurnArgs(agent: AgentId, turn: TurnArgs): string[] {
  const definition = agentById(agent);
  if (!definition) throw new Error(`Unknown agent "${agent}"`);
  // A follow-up must name its conversation. Each tool can also "continue the
  // latest", but with several sessions in one project the latest may be
  // another session's conversation.
  if (!turn.firstTurn && !turn.agentSessionId) throw new Error(`${definition.name} did not report its conversation ID on the first turn, so a follow-up cannot reach the same conversation.`);
  const base = definition.runArgs(turn.mode, turn.cwd, turn.model);

  if (agent === 'claude') {
    // Plain text arrives only when the whole turn is over; streamed JSON
    // shows each message and tool call as it happens (--verbose is required
    // with stream-json in print mode).
    return [...base, ...(turn.mcp ?? []), '--output-format', 'stream-json', '--verbose', turn.firstTurn ? '--session-id' : '--resume', turn.agentSessionId!];
  }
  if (agent === 'codex') {
    const mcp = turn.mcp ?? [];
    // Every setting before `-`, which ends the options and reads the prompt.
    if (turn.firstTurn) return [base[0], '--json', ...base.slice(1, -1), ...mcp, '-'];
    // `codex exec resume` takes no --sandbox and no -C. The sandbox is set
    // through the matching configuration key, and the turn is started inside
    // the worktree, which then is the folder Codex may write in.
    const sandbox = turn.mode === 'edit' ? 'workspace-write' : 'read-only';
    return ['exec', 'resume', '--json', '-c', `sandbox_mode="${sandbox}"`, ...(turn.model ? ['--model', checkModelName(turn.model)] : []), ...mcp, turn.agentSessionId!, '-'];
  }
  // OpenCode
  return [...base, '--print-logs', '--log-level', 'ERROR', '--format', 'json', ...(turn.firstTurn ? [] : ['--session', turn.agentSessionId!])];
}

export interface AgentLine {
  /** The agent's conversation ID, when this line reports it. */
  sessionId?: string;
  /** A readable line for the session's output, if this line is worth showing. */
  text?: string;
  /** `message` is the agent's own words; the last one goes into the checkpoint. */
  kind?: 'message' | 'action' | 'error';
}

function parse(line: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

// What these lines say is written to the session's output and event log,
// which stay on disk. A command's arguments, an address's query and a
// header can carry a token, and so can the agent's own free-text description
// of a step, so only the program or a path is kept.

/** The program a shell command starts, without its arguments or the variables set before it. */
export function commandProgram(command: string): string {
  // Shell parsing would be needed to distinguish quoted assignment values from programs.
  // A conservative label keeps every assignment's value out of persisted events.
  // Quotes, escapes and substitutions all let a value hold spaces, so any of them means the safe label.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command.trim()) && /["'\\`$]/.test(command)) return '$ command …';
  const word = command.trim().split(/\s+/).find(part => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(part)) ?? '';
  const name = word.split('/').pop() ?? '';
  return `$ ${/^[\w.+-]+$/.test(name) ? name : 'command'} …`;
}

/** Only the origin is safe to persist: a path can carry a credential too. */
function bareAddress(value: string): string {
  try {
    const url = new URL(value);
    return url.origin;
  } catch {
    return '';
  }
}

/** A tool call in a few words: the program for a shell, else the tool and what it touched. */
function describeTool(name: string, input: Record<string, any> | undefined): string {
  if (name === 'Bash') return typeof input?.command === 'string' ? commandProgram(input.command) : '[Bash]';
  const target = [input?.file_path, input?.path].find(value => typeof value === 'string') ?? (typeof input?.url === 'string' ? bareAddress(input.url) : '');
  return target ? `[${name}] ${target}` : `[${name}]`;
}

/**
 * Everything one line of output says, in order. A Claude Code message can
 * hold text and several tool calls; each becomes its own event. Other
 * tools say one thing per line.
 */
export function readAgentEvents(agent: AgentId, line: string): AgentLine[] {
  const event = agent === 'claude' ? parse(line) : undefined;
  if (event?.type === 'assistant' && Array.isArray(event.message?.content)) {
    return (event.message.content as Array<Record<string, any>>).flatMap((block): AgentLine[] => {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) return [{ text: block.text.trim(), kind: 'message' }];
      if (block.type === 'tool_use' && typeof block.name === 'string') return [{ text: describeTool(block.name, block.input), kind: 'action' }];
      return [];
    });
  }
  const one = readAgentLine(agent, line);
  return one.text === undefined && one.sessionId === undefined ? [] : [one];
}

/** Reads one line of an agent's standard output: its first event. */
export function readAgentLine(agent: AgentId, line: string): AgentLine {
  const event = parse(line);

  if (agent === 'claude') {
    // Not JSON: an older Claude Code, or a plain line. Show it as said.
    if (!event) return line.trim() ? { text: line, kind: 'message' } : {};
    if (event.type === 'system' && typeof event.session_id === 'string') return { sessionId: event.session_id };
    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      const blocks = event.message.content as Array<Record<string, any>>;
      const text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim();
      if (text) return { text, kind: 'message' };
      const tool = blocks.find(block => block.type === 'tool_use' && typeof block.name === 'string');
      if (tool) return { text: describeTool(tool.name, tool.input), kind: 'action' };
      return {};
    }
    // The closing result repeats the last message; only a failure adds anything.
    if (event.type === 'result' && event.is_error) return { text: `error: ${typeof event.result === 'string' ? event.result : event.subtype ?? 'failed'}`, kind: 'error' };
    return {};
  }

  // Not JSON: a tool printed a plain line. Show it rather than lose it.
  if (!event) return line.trim() ? { text: line, kind: 'action' } : {};

  if (agent === 'codex') {
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') return { sessionId: event.thread_id };
    if (event.type === 'item.completed' && event.item) {
      if (event.item.type === 'agent_message' && typeof event.item.text === 'string') return { text: event.item.text, kind: 'message' };
      if (event.item.type === 'command_execution' && typeof event.item.command === 'string') return { text: commandProgram(event.item.command), kind: 'action' };
      if (event.item.type === 'file_change' && Array.isArray(event.item.changes)) {
        const changes = (event.item.changes as Array<Record<string, unknown>>).filter(change => typeof change.path === 'string').map(change => `[${change.kind ?? 'edit'}] ${change.path}`);
        if (changes.length) return { text: changes.join(', '), kind: 'action' };
      }
      if (event.item.type === 'mcp_tool_call' && typeof event.item.tool === 'string') return { text: `[${event.item.server ? `${event.item.server}.` : ''}${event.item.tool}]`, kind: 'action' };
      if (event.item.type === 'web_search' && typeof event.item.query === 'string') return { text: `[search] ${event.item.query}`, kind: 'action' };
    }
    if (event.type === 'turn.failed' || event.type === 'error') {
      const message = event.error?.message ?? event.message;
      if (typeof message === 'string') return { text: `error: ${message}`, kind: 'error' };
    }
    return {};
  }

  // OpenCode
  const result: AgentLine = typeof event.sessionID === 'string' ? { sessionId: event.sessionID } : {};
  if (event.type === 'text' && typeof event.part?.text === 'string') return { ...result, text: event.part.text, kind: 'message' };
  if (event.type === 'tool_use' && typeof event.part?.tool === 'string') return { ...result, text: `[${event.part.tool}]`, kind: 'action' };
  if (event.type === 'error') {
    const message = event.error?.data?.message ?? event.error?.name;
    if (typeof message === 'string') return { ...result, text: `error: ${message}`, kind: 'error' };
  }
  return result;
}

/** Only a known model-selection diagnostic is useful to persist; other stderr stays private. */
export function agentErrorDetail(agent: AgentId, stderr: string): string | undefined {
  if (agent !== 'opencode') return undefined;
  for (const line of stderr.split('\n')) {
    if (!/\blevel=ERROR\b/.test(line)) continue;
    const raw = line.match(/\berror="((?:\\.|[^"\\])*)"/)?.[1];
    if (!raw) continue;
    const type = raw.match(/^([A-Za-z][A-Za-z0-9]*Error):/)?.[1];
    if (!type) return 'OpenCode error (details kept in its own log)';
    const detail = raw.slice(type.length + 1).trim();
    if (type === 'ProviderModelNotFoundError' && detail.startsWith('Model not found: ') && !findSecrets(detail).length && /^[A-Za-z0-9_ .,:/?-]+$/.test(detail)) return detail.slice(0, 500);
    return type + ' (details kept in OpenCode’s own log)';
  }
  return undefined;
}
