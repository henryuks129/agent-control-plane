// `acp usage`. Like the other commands it returns text and an exit code, so
// tests, the server and the MCP server can all call it.

import { UsageLedger } from './ledger.js';
import { claudeStatusLineReadings, type UsageReading } from './readings.js';
import { refreshUsage, usageReport, type UsageDeps, type UsageReport } from './service.js';

export const USAGE_HELP = `Usage commands:
  acp usage                 how much of each agent's plan is used, asking the agents first
  acp usage --cached        the same, from what ACP last stored, without starting any agent
  acp usage --json          the same as JSON, for the planner and scripts
  acp usage --statusline    for Claude Code's status line: stores its plan readings and prints them`;

function relative(fromMs: number, toMs: number): string {
  const minutes = Math.max(0, Math.floor((toMs - fromMs) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

const percent = (value: number) => `${Math.round(value)}%`;

function row(name: string, reading: UsageReading, now: Date): string[] {
  const reset = reading.resetsAt !== undefined && Date.parse(reading.resetsAt) <= now.getTime();
  const used = reset ? '0%' : percent(reading.used);
  // From the rounded figure, so used and left always add up to 100.
  const left = reset ? '100%' : percent(Math.max(0, 100 - Math.round(reading.used)));
  const resets = reading.resetsAt === undefined ? '-' : reset ? 'reset since' : `in ${relative(now.getTime(), Date.parse(reading.resetsAt))}`;
  const age = relative(Date.parse(reading.checkedAt), now.getTime());
  return [name, reading.window, used, left, resets, `reported by ${name} (${reading.from}), checked ${age === '0m' ? 'just now' : `${age} ago`}`];
}

// What to say for an agent with no reading. ACP shows no number it did not
// get from the agent, so the row says why there is none and how to get one.
// Agents not named here have no known way to report their plan, so they are
// listed as "not reported" rather than left out or guessed.
const NO_READING: Record<string, string> = {
  claude: "no reading yet: Claude Code reports its plan only to its status line; set Claude Code's statusLine command to: acp usage --statusline",
  codex: 'no reading yet: Codex did not answer; check it is signed in with: codex login status',
  opencode: 'OpenCode does not report plan limits',
};

export function renderTable(report: UsageReport, now: Date): string {
  const rows = [['AGENT', 'WINDOW', 'USED', 'LEFT', 'RESETS', 'SOURCE'], ...report.agents.flatMap(agent => agent.readings.length
    ? agent.readings.map(reading => row(agent.name, reading, now))
    : [[agent.name, '-', '-', '-', '-', NO_READING[agent.id] ?? 'not reported']])];
  const widths = rows[0].map((_, column) => Math.max(...rows.map(cells => cells[column].length)));
  return rows.map(cells => cells.map((cell, column) => (column < cells.length - 1 ? cell.padEnd(widths[column] + 2) : cell)).join('').trimEnd()).join('\n');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function runUsageCommand(
  command: string,
  args: string[],
  where: { dataDir: string; codexHome?: string },
  deps: UsageDeps & { stdin?: () => Promise<string> },
): Promise<{ output: string; exitCode: number }> {
  if (command !== 'usage:show') return { output: USAGE_HELP, exitCode: 1 };
  const now = deps.now();

  if (args.includes('--statusline')) {
    // Claude Code documents its plan windows only in the JSON it gives a
    // status-line command, so this command is that status line. It must
    // never fail: a broken status line is worse than an empty one.
    let readings: UsageReading[] = [];
    try { readings = claudeStatusLineReadings(JSON.parse(await (deps.stdin ?? readStdin)()), now); } catch { /* not JSON */ }
    if (!readings.length) return { output: '', exitCode: 0 };
    try {
      const ledger = new UsageLedger(where.dataDir, () => now);
      try { ledger.save(readings); } finally { ledger.close(); }
    } catch {
      // Storage failing (a full disk, a data folder that is not a folder)
      // loses this reading, but the status line still shows it.
    }
    return { output: `Claude ${readings.map(reading => `${reading.window} ${percent(reading.used)}`).join(' · ')}`, exitCode: 0 };
  }

  const unknown = args.filter(arg => !['--json', '--cached'].includes(arg));
  if (unknown.length) return { output: USAGE_HELP, exitCode: 1 };

  if (!args.includes('--cached')) await refreshUsage(where, deps);
  const report = usageReport({ dataDir: where.dataDir, now });
  return { output: args.includes('--json') ? JSON.stringify(report, null, 2) : renderTable(report, now), exitCode: 0 };
}
