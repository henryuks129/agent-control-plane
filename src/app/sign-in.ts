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

export interface SignIns {
  start(agent: AgentDefinition): SignInProgress;
  state(id: string): SignInProgress;
  cancel(id: string): SignInProgress;
}

export function signIns(deps: { open?: ProgramOpener; run: CommandRunner; onChange(): void; limitMs?: number }): SignIns {
  const jobs = new Map<string, { progress: SignInProgress; program?: OpenProgram; timer?: NodeJS.Timeout }>();
  const IDLE: SignInProgress = { state: 'idle', message: null };
  const failed = (message: string): SignInProgress => ({ state: 'failed', message });
  const state = (id: string) => jobs.get(id)?.progress ?? IDLE;

  const close = (id: string, progress: SignInProgress) => {
    const job = jobs.get(id);
    if (job?.progress.state !== 'waiting') return state(id);
    clearTimeout(job.timer);
    job.progress = progress;
    job.program?.stop();
    return progress;
  };

  return {
    state,
    cancel: id => close(id, IDLE),
    start(agent) {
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
