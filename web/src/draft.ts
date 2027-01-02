// Drafts of messages, saved as they are typed, so a restart (an update, or
// the server restarting) does not lose them. acp- keys are the ones the
// desktop app carries over a restart (desktop/src/core/update/restore.ts).

interface Storage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

/** Enough for any message; a larger paste is kept only to here. */
const LIMIT = 200_000;

export const draftKey = (project: string | null, place: string) => `acp-draft:${project ?? 'here'}:${place}`;

export function loadDraft(store: Storage, key: string): string {
  try { return store.getItem(key) ?? ''; } catch { return ''; }
}

export function saveDraft(store: Storage, key: string, text: string): void {
  try {
    if (text.trim()) store.setItem(key, text.slice(0, LIMIT));
    else store.removeItem(key);
  } catch {
    // Storage full or turned off: typing goes on without a saved draft.
  }
}

/** What a composer shows: its text, the key it is saved under, and the starting text it was given. */
export interface DraftState { key: string | null; text: string; initial: string }

export const draftState = (key: string | null, initial: string, store: Storage): DraftState =>
  ({ key, initial, text: initial || (key ? loadDraft(store, key) : '') });

/**
 * The state for this render. Moving to another key loads that key's own draft
 * before anything is saved under it; a new starting text replaces the text.
 * The same key and starting text again return the same state, so a render
 * or an effect that runs twice changes nothing.
 */
export function followDraft(state: DraftState, key: string | null, initial: string, store: Storage): DraftState {
  if (key !== state.key) return draftState(key, initial, store);
  if (initial !== state.initial) return { key, initial, text: initial };
  return state;
}
