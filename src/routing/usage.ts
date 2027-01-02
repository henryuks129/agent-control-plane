// How much of each agent's plan is left, as routing needs it.
//
// Usage tracking is its own module. Routing depends only on this one
// question, so either side can change without the other, and tests can give
// any reading they need.

import type { AgentId } from '../providers/registry.js';

export interface UsageSource {
  /**
   * The share of the agent's tightest usage window that is still free, from
   * 0 (used up) to 1 (untouched). `undefined` when ACP has no reading.
   */
  remainingCapacity(agentId: AgentId): number | undefined;
}

/** Used until real readings exist: every plan is "not known". */
export const unknownUsage: UsageSource = { remainingCapacity: () => undefined };
