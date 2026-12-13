// Picks the agent and model for one request: size → tier → a model that can
// run now. Every step writes down why, so the choice can be shown before it
// is used (`acp run --why`).

import { AGENTS, agentById, type RunMode } from '../providers/registry.js';
import type { SizeEstimate } from './size.js';
import type { RouteAgent, RoutingConfig, Tier, TierModel } from './tiers.js';
import type { UsageSource } from './usage.js';

/** Which agents are installed and signed in. `api` is true when API-key models may be used at all. */
export type Available = Partial<Record<RouteAgent, boolean>>;

export interface RouteInput {
  size: SizeEstimate;
  config: RoutingConfig;
  available: Available;
  usage: UsageSource;
  /** A reason when the model is known not to work now, otherwise undefined. */
  unhealthy?: (agent: RouteAgent, model: string) => string | undefined;
  /**
   * For an API-key model (`<service>/<model>`): why it cannot run now, such
   * as a missing key, or undefined when it can.
   */
  apiProblem?: (model: string) => string | undefined;
  /** Set when the person named an agent. */
  agent?: RouteAgent;
  /** Set when the person named a model. It is used as given. */
  model?: string;
  /**
   * What the run may do. A question is only routed to agents that can
   * promise not to change files. Defaults to `ask`, the safe choice, as
   * `acp run` does.
   */
  mode?: RunMode;
}

export interface Choice {
  agent: RouteAgent;
  agentName: string;
  /** Undefined when the agent should use its own default model. */
  model?: string;
  /** `unlisted` when the person named a model the tier list does not hold. */
  tier: Tier | 'unlisted';
  size: SizeEstimate;
  /** Why this model, starting with why this size. */
  reasons: string[];
  /** Models passed over, each with its reason. */
  skipped: string[];
}

const nameOf = (agent: RouteAgent) => (agent === 'api' ? 'an API-key model' : agentById(agent)?.name ?? agent);

// Edits need tools, which acp's own API runner does not have, so they go
// through an agent that can run API-key models.
const apiEditors = AGENTS.filter(agent => agent.apiModels);
const percent = (share: number) => `${Math.round(share * 100)}%`;

// A plan with no reading sorts as half full: one known to have more room is
// preferred, one known to have less is not.
const UNKNOWN_ROOM = 0.5;

export function chooseModel(input: RouteInput): Choice {
  const { size, config, usage } = input;
  const reasons = [...size.reasons];
  const pick = (agent: RouteAgent, model: string | undefined, tier: Choice['tier'], skipped: string[] = []): Choice =>
    ({ agent, agentName: nameOf(agent), model, tier, size, reasons, skipped });

  if (input.model) {
    // The person's choice is not second-guessed: no room or health check.
    const listed = config.models.find(entry => entry.model === input.model && (!input.agent || entry.agent === input.agent));
    reasons.push('you chose the model');
    if (listed) return pick(listed.agent, listed.model, listed.tier);
    if (!input.agent) throw new Error(`"${input.model}" is not in the tier list, so ACP cannot tell which agent runs it. Add --agent <${Object.keys(input.available).join('|')}>.`);
    return pick(input.agent, input.model, 'unlisted');
  }
  if (input.agent) reasons.push(`you chose ${nameOf(input.agent)}`);

  const skipped: string[] = [];
  const mode = input.mode ?? 'ask';
  // The same checks `runAgent` makes before it starts anything, so routing
  // never picks an agent that would then be refused (and `--why` says why).
  const refused = (agent: RouteAgent, model?: string): string | undefined => {
    if (agent === 'api') {
      if (mode === 'edit' && !apiEditors.some(editor => input.available[editor.id])) return `an edit with an API-key model runs through ${apiEditors.map(editor => editor.name).join(' or ')}, which is not ready`;
      return model === undefined ? undefined : input.apiProblem?.(model);
    }
    const definition = agentById(agent);
    if (definition?.cannotRun) return `acp cannot start ${agent} yet`;
    if (mode === 'ask' && definition && !definition.readOnly) return `${agent} has no read-only mode, and this run only asks a question`;
    return undefined;
  };
  // One reading per agent for this decision: a refresh can land between
  // reads, and admission, sorting and the reason must all use the same figure.
  // API-key models are paid per request, not from a plan with a window.
  const readings = new Map<RouteAgent, number | undefined>();
  const remaining = (agent: RouteAgent): number | undefined => {
    if (agent === 'api') return undefined;
    if (!readings.has(agent)) readings.set(agent, usage.remainingCapacity(agent));
    return readings.get(agent);
  };
  const lowPlan = (agent: RouteAgent): string | undefined => {
    const left = remaining(agent);
    return left !== undefined && left < config.lowCapacity ? `the plan has ${percent(left)} left` : undefined;
  };
  const usable = (entry: TierModel): boolean => {
    const label = `${entry.agent}/${entry.model}`;
    if (!input.available[entry.agent]) { skipped.push(`${label}: ${entry.agent} is not ready (not installed or not signed in)`); return false; }
    const why = refused(entry.agent, entry.model) ?? input.unhealthy?.(entry.agent, entry.model) ?? (entry.free ? undefined : lowPlan(entry.agent));
    if (why) { skipped.push(`${label}: ${why}`); return false; }
    return true;
  };
  const room = (entry: TierModel) => (entry.free ? 2 : remaining(entry.agent) ?? UNKNOWN_ROOM);

  const tiers = config.fallback[size.size];
  for (const [step, tier] of tiers.entries()) {
    const found = config.models
      .filter(entry => entry.tier === tier && (!input.agent || entry.agent === input.agent))
      .filter(usable)
      // Free models first, so paid plans are kept for work that needs them;
      // then the plan with the most room. Sorting is stable, so ties keep the
      // configured order.
      .sort((a, b) => room(b) - room(a));
    const best = found[0];
    if (!best) continue;
    if (step > 0) reasons.push(`fell back to the ${tier} tier: no ${tiers.slice(0, step).join(' or ')} model could run`);
    if (best.free) reasons.push('a free model');
    else {
      const left = remaining(best.agent);
      if (left !== undefined) reasons.push(`the plan has ${percent(left)} left`);
    }
    return pick(best.agent, best.model, tier, skipped);
  }

  // An API-key model has no default: the person or the tier list names one.
  if (input.agent && input.agent !== 'api' && input.available[input.agent] && !config.models.some(entry => entry.agent === input.agent && tiers.includes(entry.tier))) {
    // The agent's own default model draws on the same plan, so the same
    // limits apply to it as to a listed model.
    const why = refused(input.agent) ?? lowPlan(input.agent);
    if (why) skipped.push(`${input.agent} (its default model): ${why}`);
    else {
      reasons.push(`no ${tiers.join(' or ')} model is listed for it, so it uses its own default`);
      return pick(input.agent, undefined, tiers[0], skipped);
    }
  }

  throw new Error([
    `No model can take a size ${size.size} task now (tried the ${tiers.join(' and ')} tiers). Choose one with --agent <name> --model <name>.`,
    ...skipped.map(line => `  skipped ${line}`),
  ].join('\n'));
}

/** One line for the terminal: which model, and why. */
export function describeChoice(choice: Choice): string {
  const model = choice.model ? `with ${choice.model}` : 'with its default model';
  const tier = choice.tier === 'unlisted' ? 'not in the tier list' : `${choice.tier} tier`;
  return `Using ${choice.agentName} ${model} (${tier}) for a size ${choice.size.size} task: ${choice.reasons.join('; ')}.`;
}
