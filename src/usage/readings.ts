// One shape for "how much of a plan is used", whichever agent it came from
// (ADR-0007 §2: plan limits drive routing).
//
// Every number is the vendor's own reading of the user's whole account: the
// same figure the person would see in that tool, whether the work ran
// through ACP or not. ACP never counts or guesses usage itself; an agent that
// reports nothing has no readings, and its capacity is unknown.

export type UsageSource = 'reported';

export interface UsageReading {
  agentId: string;
  /** `5h`, `week`, `day`, or minutes for any other length. */
  window: string;
  windowMinutes: number;
  used: number;
  /** 100: every vendor reading so far is a percentage of the plan. */
  limit: number;
  unit: 'percent';
  /** When the window starts again, ISO time. */
  resetsAt?: string;
  source: UsageSource;
  /** Where the number came from, in words a person can check. */
  from: string;
  /** When the agent reported the number. */
  checkedAt: string;
  /** The plan's name when the agent gives it, for example `plus`. */
  plan?: string;
}

export interface Capacity {
  agentId: string;
  /** Percent of the plan left in its fullest window; null when no agent reported one. */
  remainingPercent: number | null;
  /** The window that limits the agent now. */
  window?: string;
  resetsAt?: string;
  /** `none`: the agent has reported nothing, so nothing is known. */
  source: UsageSource | 'none';
  checkedAt?: string;
}

export function windowName(minutes: number): string {
  if (minutes === 10080) return 'week';
  if (minutes === 1440) return 'day';
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

// Codex's log is read from the end on every refresh, so one date that cannot
// be read must not throw: it would block every older reading behind it.
const isoDate = (date: Date): string | undefined => (Number.isNaN(date.getTime()) ? undefined : date.toISOString());
const isoFromSeconds = (seconds: unknown) => (typeof seconds === 'number' && Number.isFinite(seconds) ? isoDate(new Date(seconds * 1000)) : undefined);
const object = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

function percentReading(agentId: string, used: unknown, minutes: unknown, resetsAt: unknown, from: string, checkedAt: string, plan?: unknown): UsageReading | undefined {
  if (typeof used !== 'number' || typeof minutes !== 'number' || minutes <= 0) return undefined;
  const reading: UsageReading = { agentId, window: windowName(minutes), windowMinutes: minutes, used, limit: 100, unit: 'percent', resetsAt: isoFromSeconds(resetsAt), source: 'reported', from, checkedAt };
  if (typeof plan === 'string') reading.plan = plan;
  return reading;
}

/**
 * The result of `account/rateLimits/read` from `codex app-server`.
 * Only the windows and the plan name are copied: the same answer carries the
 * account id, which ACP has no use for and does not keep.
 */
export function codexReadings(result: unknown, now: Date, from: string): UsageReading[] {
  const limits = object(object(result)?.rateLimits);
  if (!limits) return [];
  const checkedAt = now.toISOString();
  return [limits.primary, limits.secondary]
    .map(object)
    .map(window => window && percentReading('codex', window.usedPercent, window.windowDurationMins, window.resetsAt, from, checkedAt, limits.planType))
    .filter((reading): reading is UsageReading => Boolean(reading));
}

/**
 * One line of a Codex session log. After each turn Codex writes a
 * `token_count` event that carries the plan's windows. Other lines in the same
 * file hold account ids; only `payload.rate_limits` is read.
 */
export function codexLogReadings(line: string): UsageReading[] {
  let event: Record<string, unknown> | undefined;
  try { event = object(JSON.parse(line)); } catch { return []; }
  const payload = object(event?.payload);
  const limits = object(payload?.rate_limits);
  if (!limits || payload?.type !== 'token_count' || typeof event?.timestamp !== 'string') return [];
  const checkedAt = isoDate(new Date(event.timestamp));
  if (!checkedAt) return [];
  return [limits.primary, limits.secondary]
    .map(object)
    .map(window => window && percentReading('codex', window.used_percent, window.window_minutes, window.resets_at, 'Codex session log', checkedAt, limits.plan_type))
    .filter((reading): reading is UsageReading => Boolean(reading));
}

/**
 * The JSON Claude Code gives a status-line command. `rate_limits` appears
 * only for subscription plans and only after the session's first answer, and
 * each window may be missing (code.claude.com/docs/en/statusline).
 */
export function claudeStatusLineReadings(input: unknown, now: Date): UsageReading[] {
  const limits = object(object(input)?.rate_limits);
  if (!limits) return [];
  const checkedAt = now.toISOString();
  const windows: Array<[key: string, minutes: number]> = [['five_hour', 300], ['seven_day', 10080]];
  return windows
    .map(([key, minutes]) => {
      const window = object(limits[key]);
      return window && percentReading('claude', window.used_percentage, minutes, window.resets_at, 'Claude Code status line', checkedAt);
    })
    .filter((reading): reading is UsageReading => Boolean(reading));
}

/**
 * How much room an agent's plan has now. The fullest window decides: a plan
 * with room for five hours but none left this week has none. Unknown when no
 * window has a reading from since its last reset.
 */
export function capacityFrom(agentId: string, readings: UsageReading[], now: Date): Capacity {
  // A reading from before its window's reset says nothing about the new
  // window: the plan may have been used up again outside ACP since. It stays
  // in history but does not count here, so a stale row is never "100% free".
  const current = readings.filter(reading => reading.agentId === agentId && !(reading.resetsAt !== undefined && Date.parse(reading.resetsAt) <= now.getTime()));
  if (current.length === 0) return { agentId, remainingPercent: null, source: 'none' };
  let tightest: { left: number; reading: UsageReading } | undefined;
  for (const reading of current) {
    const left = Math.min(100, Math.max(0, 100 - reading.used));
    if (!tightest || left < tightest.left) tightest = { left, reading };
  }
  const { left, reading } = tightest!;
  return { agentId, remainingPercent: Math.round(left * 10) / 10, window: reading.window, resetsAt: reading.resetsAt, source: 'reported', checkedAt: reading.checkedAt };
}
