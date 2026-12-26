// What an open page keeps of a thread's queue. Free of Node, as the web app
// runs it, and apart from the page so it can be tested.
import type { ThreadQueue } from './contracts.js';

/** Answers and the live stream can arrive in any order; the page shows the newest state it was given. */
export const newerQueue = (shown: ThreadQueue, next: ThreadQueue): ThreadQueue => (next.version < shown.version ? shown : next);

/** A queued message being edited. `revision` is the version it was edited from. */
export interface Draft { id: string; revision: number; text: string }

/**
 * What stays open once `sent` was saved: nothing, unless the person typed on
 * or opened another message meanwhile. Words typed on follow from the saved
 * version, so they can be saved next.
 */
export function savedDraft(draft: Draft | null, sent: Draft, queue: ThreadQueue): Draft | null {
  if (!draft || draft.id !== sent.id) return draft;
  if (draft.text === sent.text) return null;
  return { ...draft, revision: queue.messages.find(message => message.id === sent.id)?.revision ?? draft.revision };
}
