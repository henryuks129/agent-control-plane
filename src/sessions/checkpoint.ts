// A session's checkpoint: where the work stands, short enough that another
// agent can start from it (ADR-0009 §6, feeds Agent Exchange in ADR-0007 §3).
//
// Built only from recorded facts (the turns, Git, the agent's last message),
// never from a model's summary of the conversation, so it is the same every
// time it is built from the same state.

import type { AgentId } from '../providers/registry.js';
import type { SessionStatus } from './store.js';

export interface SessionCheckpoint {
  session: string;
  name: string;
  agent: AgentId;
  model?: string;
  agentSessionId?: string;
  turn: number;
  status: SessionStatus;
  /** The first request: what the session is for. */
  goal: string;
  lastRequest: string;
  worktree: string;
  branch: string;
  /** Files changed or added in the worktree and not committed. */
  changed: string[];
  /** Commits on the session's branch since it started. */
  commits: number;
  /** Whether Git actually measured each value; absent on older checkpoints. */
  gitInspection?: { changed: boolean; commits: boolean };
  /** The start of the agent's last message. */
  lastMessage: string;
  next: string;
  at: string;
}

/** Enough of the last message to know what it said; the full text is in the log. */
export const MESSAGE_LIMIT = 600;
const CHANGED_LIMIT = 20;

export function shorten(text: string, limit = MESSAGE_LIMIT): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * The agent's words for the checkpoint: every message of the turn, but when
 * they are too long the end is kept, because the final answer comes last
 * and the review page shows it as what the agent says.
 */
export function checkpointMessage(messages: string[], limit = MESSAGE_LIMIT): string {
  const flat = messages.join(' ').trim().replace(/\s+/g, ' ');
  return flat.length > limit ? `…${flat.slice(flat.length - limit + 1)}` : flat;
}

export function nextStep(status: SessionStatus, reason?: string): string {
  if (status === 'done') return 'Review the branch, or send a follow-up';
  if (status === 'stopped') return 'Stopped by you. Send a follow-up to carry on';
  if (status === 'needs you') return `${reason ?? 'The last turn did not finish'}. Then send a follow-up or stop it`;
  return 'Working';
}

export function renderCheckpoint(checkpoint: SessionCheckpoint): string {
  const changed = checkpoint.changed.length
    ? checkpoint.changed.slice(0, CHANGED_LIMIT).join(', ') + (checkpoint.changed.length > CHANGED_LIMIT ? ` and ${checkpoint.changed.length - CHANGED_LIMIT} more` : '')
    : 'nothing';
  return [
    '# Session checkpoint',
    `session   ${checkpoint.name} (${checkpoint.session}) · ${checkpoint.agent}${checkpoint.model ? ` · ${checkpoint.model}` : ''} · turn ${checkpoint.turn}`,
    `agent id  ${checkpoint.agentSessionId ?? 'not reported'}`,
    `status    ${checkpoint.status}`,
    `goal      ${shorten(checkpoint.goal, 200)}`,
    `last ask  ${shorten(checkpoint.lastRequest, 200)}`,
    `worktree  ${checkpoint.worktree} (branch ${checkpoint.branch})`,
    `changed   ${checkpoint.gitInspection?.changed === false ? (checkpoint.changed.length ? `${changed} (incomplete: Git inspection failed)` : 'unavailable (Git inspection failed)') : changed}`,
    `commits   ${checkpoint.gitInspection?.commits === false ? 'unavailable (Git inspection failed)' : checkpoint.commits + ' on the branch'}`,
    `last said ${checkpoint.lastMessage || '(nothing)'}`,
    `next      ${checkpoint.next}`,
  ].join('\n');
}
