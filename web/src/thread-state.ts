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
