// What the app says about an agent: whether a thread can use it, and if not,
// why and what to do about it. Kept free of Node and browser code, so the web
// app uses it and the tests check it.

import type { AgentInfo, ModelInfo } from './contracts.js';

export interface AgentState {
  /** It can be picked. */
  usable: boolean;
  /** It can be picked, but works only once the person signs in. */
  signIn?: true;
  /** A few words, shown beside the agent. */
  label: string;
  /** What the person can do. Set when the agent is not usable. */
  fix?: string;
  /** The command that does it, when there is one. The app never runs it. */
  command?: string;
}

/** `needs` is the thread's mode. In a new thread the person can still change it. */
export function agentState(agent: AgentInfo, needs?: 'ask' | 'edit', isNew = false): AgentState {
  if (!agent.installed) return { usable: false, label: 'Not installed', fix: 'Install it:', command: agent.install };
  const signedOut = agent.readiness === 'signed-out';
  if (!agent.canStartThreads && !(signedOut && agent.threadModes.length)) {
    return agent.threadModes.length
      ? { usable: false, label: 'Cannot be started', fix: agent.detail }
      : { usable: false, label: 'Single runs only', fix: 'Threads do not work with this agent yet. Use it from your terminal:', command: `acp run ${agent.id}` };
  }
  if (needs && !agent.threadModes.includes(needs)) return { usable: false, label: 'Edits only', fix: isNew ? 'It has no read-only mode. Switch to “Can edit” to use it.' : 'It has no read-only mode, and this thread is read-only. Start a new thread to use it.' };
  if (signedOut) return { usable: true, signIn: true, label: 'Not signed in' };
  return { usable: true, label: agent.readiness === 'unchecked' ? 'Sign-in not checked' : 'Ready' };
}

/** The agent a new thread starts with: the one wanted, or else the first that can work in this mode, signed in if any is. The mode is the person's choice, so it never follows the agent. */
export function agentForNewThread(agents: AgentInfo[], wanted: string | null, mode: 'ask' | 'edit'): AgentInfo | undefined {
  const usable = agents.filter(agent => agentState(agent, mode, true).usable);
  return usable.find(agent => agent.id === wanted) ?? usable.find(agent => !agentState(agent, mode, true).signIn) ?? usable[0];
}

/** The agent and model a thread has once the messages waiting in its queue have run. */
export function afterQueue(thread: { agent: string; model: string | null }, waiting: Array<{ agent: string; model: string | null }>): { agent: string; model: string | null } {
  // Another agent has its own model names, so it starts from its default.
  return waiting.reduce((last, next) => ({ agent: next.agent, model: next.model ?? (next.agent === last.agent ? last.model : null) }), { agent: thread.agent, model: thread.model });
}

/** The model a thread starts with: the last one picked for this agent, or else the one the agent uses on its own. */
export function startingModel(agent: AgentInfo, kept: string | null): string | null {
  if (!agent.models) return kept;
  return [kept, agent.models.find(model => model.current)?.id].find(id => agent.models!.some(model => model.id === id)) ?? null;
}

/** A model as its maker names it, or as the agent takes it when the agent gives no name. */
export const modelName = (agent: AgentInfo | undefined, id: string): string => agent?.models?.find(model => model.id === id)?.name ?? id;

/** "Opus 5.6", "opus-5-6" and "Opus5.6" are the same search. */
const plain = (text: string) => text.toLowerCase().replace(/[\s._-]+/g, '');

/** The model the person picked, for the agent they picked it for: another agent has its own model names. */
export const modelFor = (picked: { agent: string; model: string } | null, agent: string): string | null => (picked?.agent === agent ? picked.model : null);

export interface ModelGroup { title: string; models: ModelInfo[] }

/** Models that match the search: the ones that cost nothing first, and in each group the one in use first. */
export function groupModels(models: ModelInfo[], search: string): ModelGroup[] {
  const wanted = plain(search);
  const found = models.filter(model => [model.id, model.name ?? ''].some(name => plain(name).includes(wanted))).sort((a, b) => Number(b.current ?? false) - Number(a.current ?? false));
  return [
    { title: 'On this computer', models: found.filter(model => model.local) },
    { title: 'Free', models: found.filter(model => model.free && !model.local) },
    { title: 'Other models', models: found.filter(model => !model.free && !model.local) },
  ].filter(group => group.models.length > 0);
}
