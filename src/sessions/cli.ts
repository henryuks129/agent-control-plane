// The session commands: `acp new`, `acp sessions`, `acp send`, `acp follow`
// and `acp stop`. Like the other commands they return text and an exit code,
// so tests, the app and the MCP server can call them the same way.

import { agentById } from '../providers/registry.js';
import { renderCheckpoint } from './checkpoint.js';
import type { QueuePause } from '../app/contracts.js';
import { answerQuestion, goAhead, readQueue, resumeQueue, sendOrQueue, startQueued } from './queue.js';
import { followSession, listSessions, sendFollowUp, showSession, startSession, stopSession, type SessionDeps, type Where } from './service.js';
import type { Session } from './store.js';
import { runTurn } from './worker.js';

export const SESSIONS_USAGE = `Session commands:
  acp new <agent> [--name n] [--edit | --plan] [--model m] [--files a,b] [--timeout min] "<request>"
                                  start a session: the agent works in the background in its own worktree
                                  (--plan: it writes a plan first and edits after your go-ahead)
  acp sessions [--all]            this project's sessions (--all: every project's)
  acp sessions <session>          one session: its turns and its checkpoint
  acp send <session> "<message>"  a follow-up, in the same agent conversation once ACP has recorded it;
                                  otherwise a new one, given the earlier requests
  acp send <session> --queue "<message>"
                                  the same, but wait in the session's queue while the agent works
  acp send <session> --resume     start a paused queue again
  acp follow <session>            print the session's output as the agent works
  acp answer <session> "<answer>"...
                                  answer what the agent asked: one answer for each question,
                                  as the number of a choice or in your own words
  acp go <session>                let the agent carry out the plan it wrote
  acp stop <session>              stop the agent, or cancel its question; the worktree and branch are kept`;

type Result = { output: string; exitCode: number };
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** Why a queue is paused, as words after "Queue paused: ". */
const PAUSED = {
  failed: 'the last turn needs you',
  stopped: 'you stopped the agent',
  // Also true of a queue made in the terminal before the app was opened.
  restarted: 'this was queued before acp or this computer last started',
  'not-started': 'the next message could not start',
};
const pausedLine = (session: Session, paused: QueuePause) => `Queue paused: ${PAUSED[paused.why]}${paused.detail ? ` (${paused.detail})` : ''}. Carry on with: acp send ${session.name} --resume`;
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

/** What the agent asked, and how to answer, as lines. */
function asked(session: Session): string[] {
  const questions = session.question?.questions ?? [];
  if (questions.length === 0) return [];
  return [
    ...questions.flatMap(({ question, choices }) => [question, ...choices.map((choice, i) => `  ${i + 1}. ${choice}`)]),
    `Answer with: acp answer ${session.name} ${questions.map(() => '"<answer>"').join(' ')}`,
  ];
}

/** What the person can do with a finished plan. */
const planned = (session: Session) => `Go ahead with: acp go ${session.name}, or say what to change with: acp send ${session.name} "<message>"`;

function ended(session: Session): string {
  if (session.plan === 'ready') return `${session.name}'s plan is ready. ${planned(session)}`;
  if (session.question && session.status === 'needs you') return [`${session.name} needs your answer: ${session.reason}.`, ...asked(session)].join('\n');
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
    let planFirst = false;
    let files: string[] = [];
    let timeoutMinutes: number | undefined;
    const words: string[] = [];
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--edit') mode = 'edit';
      else if (args[i] === '--plan') planFirst = true;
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
    const session = await startSession(where, { agent, request, name, mode, model, files, timeoutMinutes, planFirst }, deps);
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
    // This look may be what records a lost worker's turn as done. With the app
    // closed nothing else would then start what waited behind it. Waited for,
    // although it includes asking the agent whether it is ready: the list then
    // shows what started, and only a thread with a message to start costs it.
    // Only what was asked about: a look at one project starts no agent in another.
    const start = (sessions: Session[]) => startQueued(where, deps, undefined, sessions.map(session => session.id)).catch(() => {});
    const ref = args.find(arg => !arg.startsWith('--'));
    if (ref) {
      await start([(await showSession(where, ref, deps)).session]);
      const { session, turns } = await showSession(where, ref, deps);
      const queue = readQueue(where, session.id);
      return {
        output: [
          `${session.name} (${session.id}) · ${agentName(session)}${session.model ? ` · ${session.model}` : ''} · ${session.mode === 'edit' ? 'may edit' : 'read only'}`,
          `status    ${session.status}${session.reason ? `: ${session.reason}` : ''}`,
          `worktree  ${session.worktree}`,
          `branch    ${session.branch}`,
          '',
          'Turns:',
          ...turns.map(turn => `  ${turn.n}. ${turn.request.split('\n')[0]}${turn.outcome ? `  (${turn.outcome})` : '  (working)'}`),
          ...(session.question && session.status !== 'working' ? ['', 'Needs your answer:', ...asked(session)] : []),
          ...(session.plan === 'ready' ? ['', planned(session)] : []),
          ...(queue.messages.length ? ['', 'Queued:', ...queue.messages.map((message, i) => `  ${i + 1}. ${message.text.split('\n')[0]}`)] : []),
          ...(queue.paused ? [pausedLine(session, queue.paused)] : []),
          ...(session.checkpoint ? ['', renderCheckpoint(session.checkpoint)] : []),
        ].join('\n'),
        exitCode: 0,
      };
    }
    await start(await listSessions(where, deps, { all }));
    const list = await listSessions(where, deps, { all });
    if (list.length === 0) return { output: all ? 'No sessions.' : 'No sessions in this project. Start one with: acp new <agent> "<request>"', exitCode: 0 };
    return { output: table(list, all), exitCode: 0 };
  }

  if (command === 'sessions:send') {
    // An option counts only before the message, so a message may contain the same words.
    const option = ['--queue', '--resume'].find(candidate => args[0] === candidate || args[1] === candidate);
    const [ref, ...words] = option ? args.filter((_, i) => i !== args.indexOf(option)) : args;
    const message = words.join(' ').trim();
    if (!ref || Boolean(message) === (option === '--resume')) return { output: SESSIONS_USAGE, exitCode: 1 };
    if (option === '--resume') {
      const queue = await resumeQueue(where, ref, deps);
      if (queue.paused) return { output: `${ref}'s queue is still paused: ${PAUSED[queue.paused.why]}${queue.paused.detail ? ` (${queue.paused.detail})` : ''}`, exitCode: 1 };
      return { output: `${ref}'s queue goes on. ${plural(queue.messages.length, 'message')} still waiting. Follow it with: acp follow ${ref}`, exitCode: 0 };
    }
    const sent = option ? await sendOrQueue(where, ref, { text: message }, deps) : { session: await sendFollowUp(where, ref, message, deps), queued: false };
    const { session } = sent;
    if (sent.queued) {
      const { messages, paused } = readQueue(where, session.id);
      return { output: `Queued for ${session.name} (${plural(messages.length, 'message')} waiting).${paused ? ` The queue is paused: ${PAUSED[paused.why]}. Carry on with: acp send ${session.name} --resume` : ' It starts when the agent has finished what is before it.'}`, exitCode: 0 };
    }
    if (session.status === 'needs you') return { output: notStarted(session), exitCode: 1 };
    // No conversation recorded (the first turn ended before ACP saw it, or
    // the thread moved to another agent): the worker starts a new one.
    const recovery = !session.agentSessionId && session.turns > 1
      ? `A new ${agentName(session)} conversation will start with the earlier requests and ACP memory; the earlier replies are not restored.\n` : '';
    return { output: `${recovery}Sent to ${session.name} (turn ${session.turns}). Follow it with: acp follow ${session.name}`, exitCode: 0 };
  }

  if (command === 'sessions:answer') {
    const [ref, ...words] = args;
    if (!ref || words.length === 0) return { output: SESSIONS_USAGE, exitCode: 1 };
    const { session: current } = await showSession(where, ref, deps);
    if (!current.question || current.status === 'working') return { output: `${current.name} has no question to answer.`, exitCode: 1 };
    const { id, questions } = current.question;
    const answers = words.map((word, i) => questions[i]?.choices[Number(word) - 1] ?? word);
    const session = await answerQuestion(where, ref, { question: id, answers }, deps);
    return { output: `Answered ${session.name} (turn ${session.turns}). Follow it with: acp follow ${session.name}`, exitCode: 0 };
  }

  if (command === 'sessions:go') {
    if (args.length !== 1) return { output: SESSIONS_USAGE, exitCode: 1 };
    const { session: current } = await showSession(where, args[0], deps);
    const session = await goAhead(where, args[0], current.turns, deps);
    if (session.status === 'needs you') return { output: notStarted(session), exitCode: 1 };
    return { output: `${session.name} carries out its plan (turn ${session.turns}). Follow it with: acp follow ${session.name}`, exitCode: 0 };
  }

  if (command === 'sessions:follow') {
    if (!args[0]) return { output: SESSIONS_USAGE, exitCode: 1 };
    const session = await followSession(where, args[0], deps.write, { ...deps, startNext: () => startQueued(where, deps) });
    // The turn may have ended well and what waited behind it still not start.
    const { messages, paused } = readQueue(where, session.id);
    const left = paused ? `\n${plural(messages.length, 'message')} still waiting. ${pausedLine(session, paused)}` : '';
    return { output: `\n${ended(session)}${left}`, exitCode: session.status === 'needs you' && session.plan !== 'ready' ? 1 : 0 };
  }

  if (command === 'sessions:stop') {
    if (!args[0]) return { output: SESSIONS_USAGE, exitCode: 1 };
    const session = await stopSession(where, args[0], deps);
    // The stop freed a slot another thread's queue may be waiting for. The stop itself stands either way.
    await startQueued(where, deps).catch(() => {});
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
    await runTurn(where, args[0], deps, turn, args[2]);
    await startQueued(where, deps);
    return { output: '', exitCode: 0 };
  }

  return { output: SESSIONS_USAGE, exitCode: 1 };
}
