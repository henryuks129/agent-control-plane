// The desktop app's hold on its server while it installs an update: no
// worker starts, so no turn begins between the app's last check that no
// agent works and its restart. The app lets go if it waits instead.

import { timingSafeEqual } from 'node:crypto';
import type { SessionDeps } from '../sessions/service.js';

export function holdable() {
  let on = false;
  return {
    held: () => on,
    set: (value: boolean) => { on = value; },
    /** `deps` with a startWorker that refuses while held; every way a turn starts goes through it. */
    wrap<T extends Pick<SessionDeps, 'startWorker'>>(deps: T): T {
      return { ...deps, startWorker: (...args: Parameters<SessionDeps['startWorker']>) => {
        if (on) throw new Error('acp is installing an update and starts again in a moment; send this again then');
        return deps.startWorker(...args);
      } };
    },
  };
}

/** The hold is the desktop app's alone: its bearer token, not a browser's session cookie. */
export function holdAllowed(authorization: string | undefined, token: string): boolean {
  if (!token || !authorization) return false;
  const given = Buffer.from(authorization);
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** POSTs that start a turn, refused while held before anything is recorded. */
export const STARTS_TURN = /^\/api\/(?:app\/threads|sessions)(?:\/[^/]+\/(?:messages|queue\/resume))?\/?$/;
