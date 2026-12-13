// Which model of which agent serves each tier of work.
//
// This is configuration, not logic (AGENTS.md rule 10): the router below
// never names a model. A project replaces the list with `.acp/routing.json`.

import fs from 'node:fs';
import path from 'node:path';
import { AGENTS, type AgentId } from '../providers/registry.js';
import type { SizeClass } from './size.js';

export type Tier = 'small' | 'standard' | 'strong';
export const TIERS: readonly Tier[] = ['small', 'standard', 'strong'];

/**
 * Who runs a model: an agent, or `api` for a model reached with an API key
 * (`acp keys`), named `<service>/<model>`.
 */
export type RouteAgent = AgentId | 'api';

export interface TierModel {
  agent: RouteAgent;
  /** The model as the agent's own `--model` option takes it; for `api`, `<service>/<model>`. */
  model: string;
  tier: Tier;
  /** Costs nothing against a paid plan. Free models are tried first in their tier. */
  free?: boolean;
}

export interface RoutingConfig {
  /** In order of preference within each tier, when nothing else decides. */
  models: TierModel[];
  /** The tiers to try for each size, in order. */
  fallback: Record<SizeClass, Tier[]>;
  /** A plan with less than this share left is skipped. */
  lowCapacity: number;
}

// Each name below was read from the agent itself or its maker's docs:
//   Claude Code: the `haiku`, `sonnet` and `opus` aliases from the model
//     configuration docs ("fast and efficient ... for simple tasks", "daily
//     coding tasks", "complex reasoning tasks"). `fable` is left out: the docs
//     say it can bill usage credits instead of the plan.
//   Codex 0.160: `codex debug models`, which describes gpt-6-luna as "for
//     easier tasks", gpt-6.1-sol as "for coding and everyday work" and
//     gpt-6-astra as "for complex coding and professional work".
//   OpenCode 1.19: `opencode models` lists opencode/nemotron-3.5-lightning-free
//     among its free models. Placing it in the small tier is a judgement
//     from its name, not a published fact.
export const DEFAULT_ROUTING: RoutingConfig = {
  models: [
    { agent: 'opencode', model: 'opencode/nemotron-3.5-lightning-free', tier: 'small', free: true },
    { agent: 'claude', model: 'haiku', tier: 'small' },
    { agent: 'codex', model: 'gpt-6-luna', tier: 'small' },
    { agent: 'claude', model: 'sonnet', tier: 'standard' },
    { agent: 'codex', model: 'gpt-6.1-sol', tier: 'standard' },
    { agent: 'claude', model: 'opus', tier: 'strong' },
    { agent: 'codex', model: 'gpt-6-astra', tier: 'strong' },
  ],
  // A small task may go one tier up, never to the strongest models: using
  // the same model for big and small work is what this routing prevents.
  // A large task may go one tier down rather than not run at all.
  fallback: { S: ['small', 'standard'], M: ['standard', 'strong'], L: ['strong', 'standard'] },
  lowCapacity: 0.15,
};

const FILE = path.join('.acp', 'routing.json');

function check(raw: unknown): RoutingConfig {
  const fail = (why: string): never => { throw new Error(`${FILE}: ${why}`); };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('must be a JSON object');
  const given = raw as Partial<RoutingConfig>;
  const agents = [...AGENTS.map(agent => agent.id), 'api'] as string[];

  const models = given.models ?? DEFAULT_ROUTING.models;
  if (!Array.isArray(models)) fail('"models" must be a list');
  for (const [index, entry] of models.entries()) {
    if (!entry || !agents.includes(entry.agent)) fail(`models[${index}].agent must be one of ${agents.join(', ')}`);
    if (typeof entry.model !== 'string' || !entry.model.trim()) fail(`models[${index}].model must be a model name`);
    if (!TIERS.includes(entry.tier)) fail(`models[${index}].tier must be one of ${TIERS.join(', ')}`);
    // A string such as "false" would read as true and lift the plan limit.
    if (entry.free !== undefined && typeof entry.free !== 'boolean') fail(`models[${index}].free must be true or false`);
  }

  const fallback = { ...DEFAULT_ROUTING.fallback, ...(given.fallback ?? {}) };
  for (const [size, tiers] of Object.entries(fallback)) {
    if (!['S', 'M', 'L'].includes(size)) fail(`fallback has an unknown size "${size}"; use S, M or L`);
    if (!Array.isArray(tiers) || tiers.length === 0 || !tiers.every(tier => TIERS.includes(tier))) fail(`fallback.${size} must list tiers from ${TIERS.join(', ')}`);
  }

  const lowCapacity = given.lowCapacity ?? DEFAULT_ROUTING.lowCapacity;
  if (typeof lowCapacity !== 'number' || lowCapacity < 0 || lowCapacity > 1) fail('"lowCapacity" must be a number from 0 to 1');

  return { models, fallback, lowCapacity };
}

/** The project's routing, or the built-in one when the project has none. */
export function loadRouting(root: string): RoutingConfig {
  const file = path.join(root, FILE);
  if (!fs.existsSync(file)) return DEFAULT_ROUTING;
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`${FILE}: not valid JSON (${error instanceof Error ? error.message : String(error)})`); }
  return check(raw);
}
