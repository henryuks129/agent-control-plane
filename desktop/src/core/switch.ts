/**
 * The order of a project switch. The old page is unloaded before the new
 * server becomes current: the new one may reuse the old port, and the
 * page's requests would then carry the new server's token and reach the
 * new project.
 *
 * Every step has a time limit. A step that never finishes would otherwise
 * leave a blank window and hold every later switch, which waits its turn;
 * the error names the step and goes to the dialog that offers Try Again.
 */
export interface SwitchLimits { stop: number; unload: number; start: number; load: number }
export type SwitchStep = keyof SwitchLimits;

/** A switch step that failed or ran out of time, so the dialog can say which. */
export class SwitchStepError extends Error {
  constructor(readonly step: SwitchStep, message: string) { super(message); }
}

/** The dialog's headline for a failed switch. */
export function switchFailure(error: unknown): string {
  switch (error instanceof SwitchStepError ? error.step : 'start') {
    case 'stop': return "acp could not stop the previous project's server";
    case 'unload': return 'acp could not close the previous page';
    case 'load': return 'acp could not show this project';
    default: return "acp's server could not start";
  }
}

// Longer than the step's own limits where it has them: stopServer ends the
// server within 15 s, and waitForHealth gives a new one 20 s.
export const switchLimits: SwitchLimits = { stop: 20_000, unload: 10_000, start: 40_000, load: 30_000 };

export async function replaceServer(
  steps: { stop(): Promise<void>; unload(): Promise<void>; start(): Promise<void>; load?(): Promise<void> },
  hasPage: boolean,
  limits: SwitchLimits = switchLimits,
): Promise<void> {
  await within(steps.stop, limits, 'stop', 'The old server did not stop');
  if (hasPage) await within(steps.unload, limits, 'unload', 'The old page did not close');
  await within(steps.start, limits, 'start', 'The new server did not start');
  if (steps.load) await within(steps.load, limits, 'load', 'The new page did not load');
}

async function within(run: () => Promise<void>, limits: SwitchLimits, step: SwitchStep, what: string): Promise<void> {
  const ms = limits[step];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SwitchStepError(step, `${what} within ${ms >= 1000 ? `${Math.round(ms / 1000)} seconds` : `${ms} ms`}`)), ms); });
  try {
    await Promise.race([run().catch(error => { throw error instanceof SwitchStepError ? error : new SwitchStepError(step, error instanceof Error ? error.message : String(error)); }), late]);
  } finally { clearTimeout(timer); }
}
