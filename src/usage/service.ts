// The usage report for people and for the planner.
//
// `refreshUsage` asks the agents and stores what they say. `usageReport` and
// `remainingCapacity` only read what is stored, so the planner can call them
// before every routing decision without starting a single tool.

import { AGENTS } from '../providers/registry.js';
import type { UsageSource } from '../routing/usage.js';
import { UsageLedger } from './ledger.js';
import { defaultCodexHome, probeCodex, readCodexLog, type RpcSession } from './probes.js';
import { capacityFrom, type Capacity, type UsageReading } from './readings.js';

export interface UsageDeps { rpc: RpcSession; now: () => Date }
export interface AgentUsage { id: string; name: string; readings: UsageReading[]; capacity: Capacity }
export interface UsageReport { checkedAt: string; agents: AgentUsage[] }

export async function refreshUsage(where: { dataDir: string; codexHome?: string; lockWaitMs?: number }, deps: UsageDeps): Promise<UsageReading[]> {
  // Claude Code has no command that reports its plan; its readings arrive
  // through the status line (`acp usage --statusline`). OpenCode reports no
  // plan limits at all. So only Codex is asked here.
  let codex = await probeCodex(deps);
  if (!codex.length) codex = readCodexLog(where.codexHome ?? defaultCodexHome());
  // The ledger stores a log reading it already holds only once.
  const ledger = new UsageLedger(where.dataDir, deps.now, { lockWaitMs: where.lockWaitMs });
  try {
    ledger.save(codex);
  } finally {
    ledger.close();
  }
  return codex;
}

export function usageReport(where: { dataDir: string; now?: Date }): UsageReport {
  const now = where.now ?? new Date();
  const ledger = new UsageLedger(where.dataDir, () => now, { mode: 'read' });
  try {
    return {
      checkedAt: now.toISOString(),
      agents: AGENTS.map(agent => {
        const readings = ledger.latest(agent.id);
        return { id: agent.id, name: agent.name, readings, capacity: capacityFrom(agent.id, readings, now) };
      }),
    };
  } finally {
    ledger.close();
  }
}

/**
 * How much of an agent's plan is left, for routing. Reads stored readings
 * only; `remainingPercent` is null when the agent has reported nothing, and
 * `checkedAt` says how old the reading is so the caller can judge it.
 */
export function remainingCapacity(agentId: string, where: { dataDir: string; now?: Date }): Capacity {
  const now = where.now ?? new Date();
  const ledger = new UsageLedger(where.dataDir, () => now, { mode: 'read' });
  try {
    return capacityFrom(agentId, ledger.latest(agentId), now);
  } finally {
    ledger.close();
  }
}


/**
 * The stored readings in the shape routing asks for (`src/routing/usage.ts`):
 * the share of the tightest window still free, from 0 to 1, or undefined
 * when the agent has reported nothing. Reads only; starts no tool, and
 * changes nothing in the store.
 */
export function storedUsage(dataDir: string, now: () => Date = () => new Date()): UsageSource {
  return {
    remainingCapacity(agentId) {
      try {
        // A lookup: routing runs before every run and for every --why, and
        // must not create the store or prune it. `acp usage` keeps it tidy.
        const when = now();
        const ledger = new UsageLedger(dataDir, () => when, { lookup: true });
        try {
          const left = capacityFrom(agentId, ledger.latest(agentId), when).remainingPercent;
          return left === null ? undefined : left / 100;
        } finally {
          ledger.close();
        }
      } catch {
        // An unreadable store means "not known": routing must still choose.
        return undefined;
      }
    },
  };
}
