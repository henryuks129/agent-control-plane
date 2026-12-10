/** Summary events do not include turn bodies, so compare with the loaded history. */
export const needsThreadDetail = (loadedTurns: number | null, summaryTurns: number): boolean => loadedTurns === null || loadedTurns !== summaryTurns;

export function mergeThreadSummary<T extends object>(current: T | null, summary: Partial<T>): T | null {
 return current ? {...current, ...summary} : current;
}
