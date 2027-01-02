// Says in plain words what an agent's error means and what to do about it.
// The agent's own text is never thrown away: the app keeps it under Details.
// Free of Node and browser code, so the web app and the tests both use it.

import type { RunEvent } from './contracts.js';

export interface Explained {
  title: string;
  help: string;
  /** What puts it right, when the app can offer it. */
  action: 'sign-in' | 'model' | null;
}

export interface Problem extends Explained {
  /** What the agent and acp said, each once. */
  details: string[];
  /** The events (by `seq`) that only repeat the error as if the agent had said it. */
  repeated: number[];
}

// "Refresh token" is Codex: a sign-in it can no longer renew.
export const SIGN_IN_REFUSED = /\b401\b|failed to authenticate|authentication required|token has been revoked|refresh token|log out and sign in|unauthori[sz]ed|not logged in|sign-in was refused/i;

const MODEL_REFUSED = /model_not_found|unknown model|issue with the selected model|model\b[^\n]{0,80}\b(?:not (?:supported|found|available|exist)|no longer available)/i;
const MODEL_NAME = /(?:model:?\s+\\?['"`]([\w.:/@+-]+)\\?['"`])|(?:\\?['"`]([\w.:/@+-]+)\\?['"`]\s+model)/i;

/** Null when the text is nothing acp knows. */
export function explainFailure(texts: string[], agent: string): Explained | null {
  const all = texts.join('\n');
  if (MODEL_REFUSED.test(all)) {
    const found = MODEL_NAME.exec(all);
    const name = found?.[1] ?? found?.[2];
    return { title: `${agent} can’t use ${name ?? 'this model'}`, help: 'Your account doesn’t have this model, or its name has changed. Pick another model in the message box, then send your message again.', action: 'model' };
  }
  if (SIGN_IN_REFUSED.test(all)) return { title: `${agent} has signed out`, help: `Its saved sign-in is no longer accepted. Sign in again, then send your message again. Your work in this thread is kept.`, action: 'sign-in' };
  if (/usage limit|rate.?limit|\b429\b|quota|hit your [\w -]*limit|insufficient (?:credit|balance)|out of credits/i.test(all)) return { title: `You’ve reached ${agent}’s limit for now`, help: 'Wait until your plan resets, or pick another agent in the message box and carry on with that one.', action: null };
  if (/\b(?:500|502|503|504|529)\b|overloaded/i.test(all)) return { title: `${agent}’s service is busy`, help: 'This is a problem on its maker’s side, not in your project. Wait a minute, then send your message again.', action: null };
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|stream disconnected|unable to connect|connection (?:error|refused|reset)|network error/i.test(all)) return { title: `${agent} couldn’t reach its service`, help: 'Check your internet connection, then send your message again.', action: null };
  return null;
}

// How Claude Code opens a failure that it prints as an ordinary message.
const SAID_AS_MESSAGE = /^(?:API Error\b|Failed to authenticate\b)/;

/** What went wrong in a turn that failed, told once. Null when the turn did not fail, or acp's own reason already says it plainly. */
export function turnProblem(events: RunEvent[], agent: string): Problem | null {
  const end = events.find(event => event.kind === 'status');
  if (end?.status !== 'needs-you') return null;
  const errors = events.filter(isAgentError).map(event => event.text.replace(/^error: /, ''));
  const messages = events.filter(event => event.kind === 'message');
  const repeated = messages.filter(event => errors.includes(event.text) || (event === messages.at(-1) && SAID_AS_MESSAGE.test(event.text)));
  const reason = end.text.replace(/^needs you:\s*/, '');
  const details = [...new Set([...errors, ...repeated.map(event => event.text), reason])].filter(Boolean);
  const explained = explainFailure(details, agent);
  if (!explained && errors.length === 0 && repeated.length === 0) return null;
  return {
    ...(explained ?? { title: `${agent} stopped because of an error`, help: 'acp doesn’t know this error. Your work in this thread is kept. Send your message again; if it happens again, the details below say what went wrong.', action: null }),
    details,
    repeated: repeated.map(event => event.seq),
  };
}

/** An agent's own error. acp's notes about what it refused the agent are also of the kind "error", but are written for the person. */
export const isAgentError = (event: RunEvent): boolean => event.kind === 'error' && event.text.startsWith('error: ');

/**
 * Why a queue is paused, in plain words. Only the turn's own reason is
 * explained: what follows it warns about messages that may have run already,
 * and quotes them.
 */
export function pausedDetail(paused: { why: string; detail: string | null }, reason: string | null, agent: string): string | null {
  const { why, detail } = paused;
  if (why !== 'failed' || !detail || !reason || !detail.startsWith(reason)) return detail;
  return `${explainFailure([reason], agent)?.title ?? reason}${detail.slice(reason.length)}`;
}
