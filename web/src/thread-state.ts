/** Summary events do not include turn bodies, so compare with the loaded history. */
export const needsThreadDetail = (loadedTurns: number | null, summaryTurns: number): boolean => loadedTurns === null || loadedTurns !== summaryTurns;

export function mergeThreadSummary<T extends object>(current: T | null, summary: Partial<T>): T | null {
 return current ? {...current, ...summary} : current;
}

/** Each turn's events in order, requests left out. Appends in place: copying per event made long turns quadratic. */
export function groupByTurn<E extends { turn: number; kind: string }>(events: readonly E[]): Map<number, E[]> {
  const map = new Map<number, E[]>();
  for (const event of events) {
    if (event.kind === 'request') continue;
    const list = map.get(event.turn);
    if (list) list.push(event); else map.set(event.turn, [event]);
  }
  return map;
}

/**
 * Runs `run` one at a time. A call made while it runs does not start another;
 * once it finishes, it runs once more for all such calls, so the last result
 * reflects what was asked last. Two overlapping loads could finish out of
 * order and let a late failure hide a success.
 */
export function coalesced(run: () => Promise<void>, stillNeeded: () => boolean = () => true): () => Promise<void> {
  let current: Promise<void> | null = null;
  let again = false;
  const start = (): Promise<void> => {
    current = run().finally(() => {
      current = null;
      // Asked again meanwhile: run once more, unless what just loaded already answers it.
      if (again) { again = false; if (stillNeeded()) void start(); }
    });
    return current;
  };
  return () => {
    if (current) { again = true; return current; }
    return start();
  };
}
