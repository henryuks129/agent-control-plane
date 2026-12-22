// Messages that wait for the agent to finish (ADR-0009 §9).
//
// Whoever ends a turn starts the next message: the background worker, right
// after its own turn, so a queue moves on with or without the app open. The
// server also looks now and then, for a slot freed by a stop or a lost
// worker. They may all try at once: the database lets one of them open the turn.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contextBlock, prepareTurnContext, resolveContext, toTurnContext } from '../app/context.js';
import type { MessageContext, ThreadQueue } from '../app/contracts.js';
import { agentById, checkModelName } from '../providers/registry.js';
import { NoRoom, NotNow, QueueChanged, type QueuedRef } from './queue-store.js';
import { checkOpen, checkReady, find, projectOf, reconcile, sendFollowUp, sessionAgent, withStore, type SessionDeps, type Where } from './service.js';
import type { Session } from './store.js';

const MAX_TRIES = 3;

/** One message as the person sent it. `context` is checked here, not by the caller. */
export interface Message {
  text: string;
  agent?: string;
  model?: string;
  context?: unknown;
}

/** Sends a message now, with what + added to it. */
export async function sendMessage(where: Where, ref: string, message: Message, deps: SessionDeps, queued?: QueuedRef): Promise<Session> {
  const words = message.text.trim();
  const context = resolveContext(await projectOf(where.root), where.dataDir, message.context);
  return sendFollowUp(where, ref, context && words ? `${words}${contextBlock(context)}` : words, deps, {
    agent: message.agent,
    model: message.model,
    queued,
    // Only once the turn is admitted: a refused follow-up leaves the worktree as it was.
    // Without context, sendFollowUp itself withdraws an earlier turn's chosen skills.
    prepare: context ? async (session, stopped) => {
      await prepareTurnContext(session.worktree, where.dataDir, session.id, session.turns, context, words, { agent: session.agent, stopped });
    } : undefined,
  });
}

/** Sends a message now if the agent is free, and otherwise adds it to the thread's queue. */
export async function sendOrQueue(where: Where, ref: string, message: Message, deps: SessionDeps): Promise<{ session: Session; queued: boolean }> {
  const text = message.text.trim();
  if (!text) throw new Error('A follow-up needs a message.');
  if (message.model) checkModelName(message.model);
  const project = await projectOf(where.root);
  // What is wrong already is said now, while the person is looking; it is
  // checked again when the message starts.
  const context = resolveContext(project, where.dataDir, message.context);
  const chosen = message.agent ? sessionAgent(message.agent) : undefined;
  const current = withStore(where, store => { reconcile(store, deps); return find(store, project, ref); });
  checkOpen(where.dataDir, current);
  if (chosen && chosen.id !== current.agent) await checkReady(chosen, deps.run);

  for (let tries = 1; ; tries++) {
    const waiting = withStore(where, store => {
      // Without a choice it goes to whoever has the thread by then: the agent of the last message before it.
      const agent = chosen?.id ?? store.queue.waiting(current.id).at(-1)?.agent ?? store.get(current.id)!.agent;
      const added = store.enqueue(current.id, { text, agent, model: message.model, context: context ? message.context as MessageContext : undefined, shown: context ? toTurnContext(context) : undefined });
      return added ? store.get(current.id)! : undefined;
    });
    if (waiting) {
      // An idle thread's queue waits for a slot, and one may be free by now.
      if (waiting.status !== 'working') await startQueued(where, deps);
      return { session: withStore(where, store => store.get(current.id)!), queued: true };
    }
    try {
      return { session: await sendMessage(where, ref, message, deps), queued: false };
    } catch (error) {
      // Another message took the thread in between, so this one waits after all.
      if (tries >= MAX_TRIES || !(error instanceof NotNow) || withStore(where, store => store.get(current.id)?.status) !== 'working') throw error;
    }
  }
}

export function readQueue(where: Pick<Where, 'dataDir' | 'busyMs'>, sessionId: string): ThreadQueue {
  return withStore(where, store => ({
    messages: store.queue.waiting(sessionId).map(row => ({
      id: row.id,
      revision: row.revision,
      text: row.text,
      context: row.shown ?? null,
      agent: row.agent,
      agentName: agentById(row.agent)?.name ?? row.agent,
      addedAt: row.addedAt,
    })),
    paused: store.queue.paused(sessionId),
  }));
}

async function change(where: Where, ref: string, work: (store: Parameters<Parameters<typeof withStore>[1]>[0], session: Session) => void): Promise<ThreadQueue> {
  const project = await projectOf(where.root);
  const id = withStore(where, store => {
    const session = find(store, project, ref);
    work(store, session);
    return session.id;
  });
  return readQueue(where, id);
}

export async function editQueued(where: Where, ref: string, id: string, edit: { text: string; revision: number }): Promise<ThreadQueue> {
  const text = edit.text.trim();
  if (!text) throw new Error('A follow-up needs a message. Remove it instead');
  return change(where, ref, (store, session) => store.queue.edit(session.id, { id, revision: edit.revision }, text));
}

export const removeQueued = (where: Where, ref: string, id: string) => change(where, ref, (store, session) => store.queue.remove(session.id, id));

export const moveQueued = (where: Where, ref: string, id: string, direction: 'up' | 'down') => change(where, ref, (store, session) => store.queue.move(session.id, id, direction));

/** The person's say to carry on after a pause. */
export async function resumeQueue(where: Where, ref: string, deps: SessionDeps): Promise<ThreadQueue> {
  let id = '';
  await change(where, ref, (store, session) => {
    checkOpen(where.dataDir, session);
    if (store.queue.waiting(session.id).length === 0) throw new Error(`Nothing is queued for ${session.name}.`);
    store.queue.resume(session.id);
    id = session.id;
  });
  await startQueued(where, deps);
  return readQueue(where, id);
}

/** Another process holds the database right now; what was asked can be tried again. */
const isLocked = (error: unknown) => (error as { errcode?: number }).errcode === 5;

/**
 * Starts the next message of every thread that may go on, in any project,
 * until the limit is reached. Each thread starts at most one: its next one
 * waits for that turn. Safe to call at any time and from several processes.
 */
export async function startQueued(where: Where, deps: SessionDeps): Promise<void> {
  const booted = deps.bootedAt?.() ?? Date.now() - os.uptime() * 1000;
  const tries = new Map<string, number>();
  for (;;) {
    const next = withStore(where, store => {
      reconcile(store, deps);
      const session = store.startable().find(candidate => (tries.get(candidate.id) ?? 0) < MAX_TRIES);
      const message = session && store.queue.next(session.id);
      return message && { session, message };
    });
    if (!next) return;
    const { session, message } = next;
    // The computer restarted since anyone looked at this queue or its thread
    // worked: that is a pause too, though no server was there to record it.
    if (Date.parse(message.touchedAt) < booted && Date.parse(session.updatedAt) < booted) {
      withStore(where, store => store.queue.pause(session.id, 'restarted', null, { keep: true }));
      continue;
    }
    const tried = (tries.get(session.id) ?? 0) + 1;
    tries.set(session.id, MAX_TRIES);
    try {
      await sendMessage({ ...where, root: session.project }, session.id, message, deps, { id: message.id, revision: message.revision });
    } catch (error) {
      if (error instanceof NoRoom) return;
      // Edited or moved while it was being started: look at the queue again.
      if (error instanceof QueueChanged) tries.set(session.id, tried);
      if (error instanceof NotNow || isLocked(error)) continue;
      withStore({ dataDir: where.dataDir }, store => store.queue.pause(session.id, 'not-started', error instanceof Error ? error.message : String(error), { keep: true }));
    }
  }
}

/** What waited through a restart of the server starts only when the person says so. */
export function pauseAfterRestart(where: Pick<Where, 'dataDir' | 'busyMs'>): void {
  // No database yet: nothing was ever queued, and starting the server does not make one.
  if (!fs.existsSync(path.join(where.dataDir, 'acp.sqlite'))) return;
  withStore(where, store => store.queue.pauseAll('restarted'));
}

/**
 * Looks every `everyMs` for a message that may start. Returns what ends the
 * watch. `restarted`: the server has just started, so every queue is paused
 * first. While another process holds the database that is tried again, and
 * nothing is started from here until it is done.
 */
export function watchQueues(where: Where, deps: SessionDeps, everyMs = 2000, options: { restarted?: boolean } = {}): () => void {
  let busy = false;
  let unpaused = Boolean(options.restarted);
  const pause = () => {
    try { pauseAfterRestart(where); unpaused = false; } catch { /* Tried again at the next look. */ }
  };
  if (unpaused) pause();
  const timer = setInterval(() => {
    if (unpaused) { pause(); return; }
    if (busy || !fs.existsSync(path.join(where.dataDir, 'acp.sqlite'))) return;
    busy = true;
    startQueued(where, deps).catch(() => { /* Tried again at the next look. */ }).finally(() => { busy = false; });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
