// The session commands: `acp new`, `acp sessions`, `acp send`, `acp follow`
// and `acp stop`. Like the other commands they return text and an exit code,
// so tests, the app and the MCP server can call them the same way.

import { agentById } from '../providers/registry.js';
import { renderCheckpoint } from './checkpoint.js';
import { followSession, listSessions, sendFollowUp, showSession, startSession, stopSession, type SessionDeps, type Where } from './service.js';
import type { Session } from './store.js';
import { runTurn } from './worker.js';

export const SESSIONS_USAGE = `Session commands:
  acp new <agent> [--name n] [--edit] [--model m] [--files a,b] [--timeout min] "<request>"
                                  start a session: the agent works in the background in its own worktree
  acp sessions [--all]            this project's sessions (--all: every project's)
  acp sessions <session>          one session: its turns and its checkpoint
  acp send <session> "<message>"  a follow-up, in the same agent conversation once ACP has recorded it;
                                  otherwise a new one, given the earlier requests
  acp follow <session>            print the session's output as the agent works
  acp stop <session>              stop the agent; the worktree and branch are kept`;

type Result = { output: string; exitCode: number };
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const agentName = (session: Session) => agentById(session.agent)?.name ?? session.agent;

function table(sessions: Session[], showProject: boolean): string {
  const rows = sessions.map(session => [
    session.name,
    session.id,
    session.agent,
    session.status,
    plural(session.turns, 'turn'),
    session.status === 'needs you' && session.reason ? session.reason : showProject ? session.project : session.branch,
  ]);
  const widths = [0, 1, 2, 3, 4].map(column => Math.max(...rows.map(row => row[column].length)));
  return rows.map(row => row.map((cell, column) => (column < 5 ? cell.padEnd(widths[column] + 2) : cell)).join('').trimEnd()).join('\n');
}

/**
 * The command that shows everything the session changed, to paste into a
 * shell: the path is quoted so a folder with spaces stays one argument, and
 * the diff runs from the commit the session began at, so changes the agent
 * committed show as well as those it left uncommitted.
 */
export function reviewCommand(session: Pick<Session, 'worktree' | 'base'>, platform: NodeJS.Platform = process.platform): string {
  const folder = platform === 'win32'
    ? `"${session.worktree.replace(/"/g, '""')}"`
    : `'${session.worktree.replace(/'/g, `'\\''`)}'`;
  // The diff leaves out files the agent made and did not add to Git; the
  // status lists them.
  return `git -C ${folder} diff ${session.base} && git -C ${folder} status --short --untracked-files=all`;
}

/** Said when a session's worker did not start, instead of how to follow it. */
const notStarted = (session: Session) => `${session.name} could not start: ${session.reason ?? 'ACP could not start its background worker'}. Its worktree is kept: ${session.worktree}`;

function ended(session: Session): string {
  if (session.status === 'done') return `${session.name} is done. Review with: ${reviewCommand(session)}, or send a follow-up with: acp send ${session.name} "<message>"`;
  if (session.status === 'needs you') return `${session.name} needs you: ${session.reason ?? 'the last turn did not finish'}.`;
  return `${session.name} is ${session.status}.`;
}

export async function runSessionsCommand(command: string, args: string[], where: Where, deps: SessionDeps & { write: (text: string) => void; pollMs?: number }): Promise<Result> {
  try {
    return await sessions(command, args, where, deps);
  } catch (error) {
    return { output: error instanceof Error ? error.message : String(error), exitCode: 1 };
  }
}

async function sessions(command: string, args: string[], where: Where, deps: SessionDeps & { write: (text: string) => void; pollMs?: number }): Promise<Result> {
  if (command === 'sessions:new') {
    const agent = args[0];
    let name: string | undefined;
    let model: string | undefined;
    let mode: 'ask' | 'edit' = 'ask'; // the safe choice unless the person asks for edits
    let files: string[] = [];
    let timeoutMinutes: number | undefined;
    const words: string[] = [];
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--edit') mode = 'edit';
      else if (args[i] === '--name') name = args[++i];
      else if (args[i] === '--model') model = args[++i];
      else if (args[i] === '--files') files = (args[++i] ?? '').split(',').map(file => file.trim()).filter(Boolean);
      else if (args[i] === '--timeout') {
        timeoutMinutes = Number(args[++i]);
        if (!(timeoutMinutes > 0)) return { output: '--timeout needs a number of minutes, for example --timeout 45', exitCode: 1 };
      } else words.push(args[i]);
    }
    const request = words.join(' ').trim();
    if (!agent || !request) return { output: SESSIONS_USAGE, exitCode: 1 };
    const session = await startSession(where, { agent, request, name, mode, model, files, timeoutMinutes }, deps);
    if (session.status === 'needs you') return { output: notStarted(session), exitCode: 1 };
    return {
      output: [
        `Started ${session.name} (${session.id}) with ${agentName(session)} in its own worktree.`,
        `Worktree:  ${session.worktree}`,
        `Branch:    ${session.branch}`,
        `Follow it: acp follow ${session.name}`,
        `Send more: acp send ${session.name} "<message>"`,
        `Stop it:   acp stop ${session.name}`,
      ].join('\n'),
      exitCode: 0,
    };
  }

  if (command === 'sessions:list') {
    const all = args.includes('--all');
    const ref = args.find(arg => !arg.startsWith('--'));
    if (ref) {
      const { session, turns } = await showSession(where, ref, deps);
      return {
        output: [
          `${session.name} (${session.id}) · ${agentName(session)}${session.model ? ` · ${session.model}` : ''} · ${session.mode === 'edit' ? 'may edit' : 'read only'}`,
          `status    ${session.status}${session.reason ? `: ${session.reason}` : ''}`,
          `worktree  ${session.worktree}`,
          `branch    ${session.branch}`,
          '',
          'Turns:',
          ...turns.map(turn => `  ${turn.n}. ${turn.request.split('\n')[0]}${turn.outcome ? `  (${turn.outcome})` : '  (working)'}`),
          ...(session.checkpoint ? ['', renderCheckpoint(session.checkpoint)] : []),
        ].join('\n'),
        exitCode: 0,
      };
    }
    const list = await listSessions(where, deps, { all });
    if (list.length === 0) return { output: all ? 'No sessions.' : 'No sessions in this project. Start one with: acp new <agent> "<request>"', exitCode: 0 };
    return { output: table(list, all), exitCode: 0 };
  }

  if (command === 'sessions:send') {
    const [ref, ...words] = args;
    const message = words.join(' ').trim();
    if (!ref || !message) return { output: SESSIONS_USAGE, exitCode: 1 };
    const session = await sendFollowUp(where, ref, message, deps);
    if (session.status === 'needs you') return { output: notStarted(session), exitCode: 1 };
    // No conversation recorded (the first turn ended before ACP saw it, or
    // the thread moved to another agent): the worker starts a new one.
    const recovery = !session.agentSessionId && session.turns > 1
      ? `A new ${agentName(session)} conversation will start with the earlier requests and ACP memory; the earlier replies are not restored.\n` : '';
    return { output: `${recovery}Sent to ${session.name} (turn ${session.turns}). Follow it with: acp follow ${session.name}`, exitCode: 0 };
  }

  if (command === 'sessions:follow') {
    if (!args[0]) return { output: SESSIONS_USAGE, exitCode: 1 };
    const session = await followSession(where, args[0], deps.write, deps);
    return { output: `\n${ended(session)}`, exitCode: session.status === 'needs you' ? 1 : 0 };
  }

  if (command === 'sessions:stop') {
    if (!args[0]) return { output: SESSIONS_USAGE, exitCode: 1 };
    const session = await stopSession(where, args[0], deps);
    // While stop waited for the worker to end, a follow-up may have started
    // a newer turn in the same worktree: say so rather than "Stopped".
    if (session.stop.outcome !== 'stopped') return { output: `${session.name}'s turn ${session.stop.turn} ended as ${session.stop.outcome ?? 'working'} before its stop was confirmed.`, exitCode: 1 };
    if (session.turns > session.stop.turn) return { output: `${session.name}'s turn was stopped, but a newer turn (turn ${session.turns}) started meanwhile and is ${session.status}.`, exitCode: 1 };
    return { output: `Stopped ${session.name}. Its worktree and branch are kept: ${session.worktree}`, exitCode: 0 };
  }

  // Started by `new` and `send`, never typed by a person.
  if (command === 'sessions:work') {
    if (!args[0]) return { output: SESSIONS_USAGE, exitCode: 1 };
    const turn = args[1] === undefined ? undefined : Number(args[1]);
    if (turn !== undefined && (!Number.isInteger(turn) || turn < 1)) throw new Error('A worker turn must be a positive integer');
    await runTurn(where, args[0], deps, turn);
    return { output: '', exitCode: 0 };
  }

  return { output: SESSIONS_USAGE, exitCode: 1 };
}
