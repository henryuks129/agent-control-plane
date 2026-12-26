// What the app says about an agent: whether a thread can use it, and if not,
// why and what to do about it. Kept free of Node and browser code, so the web
// app uses it and the tests check it.

import type { AgentInfo, ModelInfo } from './contracts.js';

export interface AgentState {
  usable: boolean;
  /** A few words, shown beside the agent. */
  label: string;
  /** What the person can do. Set when the agent is not usable. */
  fix?: string;
  /** The command that does it, when there is one. The app never runs it. */
  command?: string;
}

/** `needs` is the mode of the thread the agent would take over. A new thread needs none: its mode follows the agent. */
export function agentState(agent: AgentInfo, needs?: 'ask' | 'edit'): AgentState {
  if (!agent.installed) return { usable: false, label: 'Not installed', fix: 'Install it:', command: agent.install };
  if (agent.readiness === 'signed-out') return { usable: false, label: 'Signed out', fix: 'Sign in from your terminal:', command: agent.connectCommand };
  if (!agent.canStartThreads) {
    return agent.threadModes.length
      ? { usable: false, label: 'Cannot be started', fix: agent.detail }
      : { usable: false, label: 'Single runs only', fix: 'Threads do not work with this agent yet. Use it from your terminal:', command: `acp run ${agent.id}` };
  }
  if (needs && !agent.threadModes.includes(needs)) return { usable: false, label: 'Edits only', fix: 'It has no read-only mode, and this thread is read-only. Start a new thread to use it.' };
  return { usable: true, label: agent.readiness === 'unchecked' ? 'Sign-in not checked' : 'Ready' };
}

export interface ModelGroup { title: string; models: ModelInfo[] }

/** Models that match the search, the ones that cost nothing first. */
export function groupModels(models: ModelInfo[], search: string): ModelGroup[] {
  const wanted = search.trim().toLowerCase();
  const found = models.filter(model => model.id.toLowerCase().includes(wanted));
  return [
    { title: 'On this computer', models: found.filter(model => model.local) },
    { title: 'Free', models: found.filter(model => model.free && !model.local) },
    { title: 'Other models', models: found.filter(model => !model.free && !model.local) },
  ].filter(group => group.models.length > 0);
}
