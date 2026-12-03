// The `agents` and `run` commands. Like the memory commands, they return text and an
// exit code so tests, the web app and the MCP server can all call them.

import { listAgents, type CommandRunner } from './detect.js';
import { renderFindings } from '../design/check.js';
import { runAgent } from './run.js';
import { agentById, type AgentId } from './registry.js';
import { estimateSize, type SizeClass, type SizeEstimate } from '../routing/size.js';
import { loadRouting } from '../routing/tiers.js';
import { chooseModel, describeChoice, type Available } from '../routing/route.js';
import { unknownUsage, type UsageSource } from '../routing/usage.js';

export const AGENTS_USAGE = `Agent commands:
  acp agents                                           show the agents on this computer and whether each is signed in
  acp run [agent] [--edit] [--files a,b] "<request>"   run one request in its own worktree
                                                       (without --edit the agent can read and answer but not change files)
                                                       without an agent or model, ACP picks one by the size of the task:
                                                       small tasks to small or free models, large ones to the strongest
                                                       add --why to see which model would be chosen and why, without running
                                                       add --size S|M|L to set the size yourself
                                                       add --model <name> to use a specific model
                                                       add --timeout <minutes> to give a run longer (15 for a question, 30 for an edit)`;

export async function runAgentsCommand(
  command: string,
  args: string[],
  where: { root: string; worktreeDir: string; dataDir: string },
  deps: {
    run: CommandRunner;
    /** Plan readings for routing. Without it every plan counts as unknown. */
    usage?: UsageSource;
    /** Prints a line at once, before a long run starts. Without it the line goes in the output. */
    say?: (line: string) => void;
  },
): Promise<{ output: string; exitCode: number }> {
  if (command === 'agents:list') {
    const agents = await listAgents(deps.run);
    const rows = agents.map(agent => [
      agent.id,
      agent.name,
      agent.version ?? '-',
      !agent.installed ? 'not installed' : agent.signedIn ? 'ready' : 'signed out',
      // When something is missing, the fix is more useful than the status.
      agent.next ?? agent.detail,
    ]);
    const widths = [0, 1, 2, 3].map(column => Math.max(...rows.map(row => row[column].length)));
    const lines = rows.map(row => row.map((cell, column) => (column < 4 ? cell.padEnd(widths[column] + 2) : cell)).join('').trimEnd());
    return { output: lines.join('\n'), exitCode: 0 };
  }

  if (command === 'agents:run') {
    // The agent may still come first, as before: `acp run codex "..."`.
    let agentId: string | undefined = agentById(args[0] ?? '') ? args[0] : undefined;
    let mode: 'ask' | 'edit' = 'ask'; // the safe choice unless the user asks for edits
    let files: string[] = [];
    let model: string | undefined;
    let timeoutMinutes: number | undefined;
    let why = false;
    let size: SizeClass | undefined;
    const words: string[] = [];
    for (let i = agentId ? 1 : 0; i < args.length; i++) {
      if (args[i] === '--edit') mode = 'edit';
      else if (args[i] === '--model') model = args[++i];
      else if (args[i] === '--agent') agentId = args[++i];
      else if (args[i] === '--why') why = true;
      else if (args[i] === '--size') {
        const given = (args[++i] ?? '').toUpperCase();
        if (!['S', 'M', 'L'].includes(given)) return { output: '--size takes S, M or L, for example --size L', exitCode: 1 };
        size = given as SizeClass;
      }
      else if (args[i] === '--timeout') {
        timeoutMinutes = Number(args[++i]);
        if (!(timeoutMinutes > 0)) return { output: '--timeout needs a number of minutes, for example --timeout 45', exitCode: 1 };
      }
      else if (args[i] === '--files') files = (args[++i] ?? '').split(',').map(file => file.trim()).filter(Boolean);
      else words.push(args[i]);
    }
    const request = words.join(' ').trim();
    if (!request) return { output: AGENTS_USAGE, exitCode: 1 };
    if (agentId && !agentById(agentId)) return { output: `Unknown agent "${agentId}". Use one of: claude, codex, opencode`, exitCode: 1 };

    let routeLine: string | undefined;
    // An agent and a model together need no routing: run exactly what was named.
    if (!(agentId && model) || why) {
      try {
        const estimate: SizeEstimate = size ? { size, score: 0, reasons: [`you set the size to ${size}`] } : estimateSize({ request, mode, files });
        const available: Available = Object.fromEntries((await listAgents(deps.run)).map(agent => [agent.id, agent.installed && agent.signedIn]));
        const choice = chooseModel({
          size: estimate, config: loadRouting(where.root), available, usage: deps.usage ?? unknownUsage,
          agent: agentId as AgentId | undefined, model,
        });
        routeLine = describeChoice(choice);
        if (why) {
          return {
            output: [
              routeLine,
              `Size ${estimate.size} (score ${estimate.score}; 0 or less is S, 1 to 2 is M, 3 or more is L).`,
              ...(choice.skipped.length ? ['Passed over:', ...choice.skipped.map(line => `  ${line}`)] : []),
              'Nothing was run. Run the same command without --why to start it.',
            ].join('\n'),
            exitCode: 0,
          };
        }
        agentId = choice.agent;
        model = choice.model;
        if (deps.say) { deps.say(routeLine); routeLine = undefined; }
      } catch (error) {
        return { output: error instanceof Error ? error.message : String(error), exitCode: 1 };
      }
    }

    try {
      // Time-based, so two runs never share a worktree or a branch.
      const runId = `run-${Date.now().toString(36)}`;
      const result = await runAgent({ ...where, agentId: agentId!, request, mode, files, runId, model, timeoutMinutes }, deps);
      const changed = result.changed.length ? `Changed files:\n${result.changed.map(file => `  ${file}`).join('\n')}` : 'Changed files: none';
      return {
        output: [
          ...(routeLine ? [routeLine] : []),
          result.stoppedAfterMinutes
            ? `${result.agent} was stopped after ${result.stoppedAfterMinutes} minutes, before it finished.`
            : `${result.agent} finished (exit ${result.exitCode ?? 'none: it was stopped'}).`,
          `Worktree: ${result.worktree}`,
          `Branch:   ${result.branch}`,
          changed,
          ...(result.skills.length ? [`Design skills: ${result.skills.join(', ')}`] : []),
          ...renderFindings(result.designFindings),
          `Nothing has been merged. Review with: git -C ${result.worktree} diff`,
          ...(result.hint ? [result.hint] : []),
        ].join('\n'),
        exitCode: result.exitCode === 0 ? 0 : 1,
      };
    } catch (error) {
      return { output: error instanceof Error ? error.message : String(error), exitCode: 1 };
    }
  }

  return { output: AGENTS_USAGE, exitCode: 1 };
}
