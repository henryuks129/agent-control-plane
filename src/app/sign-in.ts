// Signing in from the app. acp opens the tool's own sign-in, which the person
// finishes in their browser, and waits for it to end. What the tool prints is
// dropped: it can hold a one-time sign-in address.

import os from 'node:os';
import { agentStatus, type CommandRunner } from '../providers/detect.js';
import type { OpenProgram, ProgramOpener } from '../providers/open.js';
import type { AgentDefinition } from '../providers/registry.js';
import type { SignInProgress } from './contracts.js';

/** Long enough to find a password; after it, a forgotten sign-in is closed. */
const LIMIT_MS = 10 * 60_000;
/** How long a closed sign-in gets to exit before it is forced. */
const GRACE_MS = 3000;

export interface SignIns {
  /** Waits for an earlier sign-in that is still closing: two at once would take each other's answer. */
  start(agent: AgentDefinition): Promise<SignInProgress>;
  state(id: string): SignInProgress;
  cancel(id: string): SignInProgress;
}

export function signIns(deps: { open?: ProgramOpener; run: CommandRunner; onChange(): void; limitMs?: number; graceMs?: number }): SignIns {
  const graceMs = deps.graceMs ?? GRACE_MS;
  /** `closing` settles once a closed program has gone: false when even force did not end it. */
  const jobs = new Map<string, { progress: SignInProgress; program?: OpenProgram; timer?: NodeJS.Timeout; closing?: Promise<boolean> }>();
  const IDLE: SignInProgress = { state: 'idle', message: null };
  const failed = (message: string): SignInProgress => ({ state: 'failed', message });
  const state = (id: string) => jobs.get(id)?.progress ?? IDLE;

  const end = async (program: OpenProgram): Promise<boolean> => {
    for (const force of [false, true]) {
      program.stop(force);
      if (await Promise.race([program.exited.then(() => true), new Promise<false>(resolve => setTimeout(resolve, graceMs, false))])) return true;
    }
    return false;
  };

  const close = (id: string, progress: SignInProgress) => {
    const job = jobs.get(id);
    if (job?.progress.state !== 'waiting') return state(id);
    clearTimeout(job.timer);
    job.progress = progress;
    if (job.program) job.closing = end(job.program);
    return progress;
  };

  return {
    state,
    cancel: id => close(id, IDLE),
    async start(agent) {
      const last = jobs.get(agent.id);
      if (last?.program && last.closing && !(await last.closing)) {
        last.progress = failed(`The last sign-in to ${agent.name} is still closing. Try again in a moment.`);
        last.closing = end(last.program);
        return last.progress;
      }
      if (state(agent.id).state === 'waiting') return state(agent.id);
      const refuse = (message: string) => { jobs.set(agent.id, { progress: failed(message) }); return state(agent.id); };
      if (!deps.open || !agent.signInByBrowser || !agent.signInArgs) return refuse(`${agent.name} signs in from a terminal.`);
      let program: OpenProgram;
      try {
        program = deps.open(agent.binary, agent.signInArgs, { cwd: os.homedir(), onStdout: () => {} });
      } catch (error) {
        return refuse(`${agent.name} could not be started: ${error instanceof Error ? error.message : String(error)}`);
      }
      const job = { progress: { state: 'waiting', message: null } as SignInProgress, program, timer: setTimeout(() => close(agent.id, failed('Nobody finished the sign-in, so acp closed it. Try again.')), deps.limitMs ?? LIMIT_MS) };
      job.timer.unref();
      jobs.set(agent.id, job);
      void program.exited.then(async exit => {
        // The tool may still hold the old, refused sign-in, so its exit counts as well as its status.
        const signedIn = exit.code === 0 && (await agentStatus(agent, deps.run)).signedIn === true;
        if (job.progress.state !== 'waiting') return;
        clearTimeout(job.timer);
        deps.onChange();
        job.progress = signedIn ? { state: 'signed-in', message: null } : failed(exit.missing ? `${agent.name} is not installed.` : 'The sign-in did not finish. Try again.');
      });
      return job.progress;
    },
  };
}
