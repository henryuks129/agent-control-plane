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
