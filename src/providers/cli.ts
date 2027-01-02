// The `agents` and `run` commands. Like the memory commands, they return text and an
// exit code so tests, the web app and the MCP server can all call them.

import { agentStatus, connectHint, listAgents, type AgentStatus, type CommandRunner, type InteractiveRunner } from './detect.js';
import { renderFindings } from '../design/check.js';
import { defaultTimeoutMinutes, runAgent } from './run.js';
import { AGENTS, agentById, signInCommand, type AgentDefinition, type AgentId } from './registry.js';
import { estimateSize, type SizeClass, type SizeEstimate } from '../routing/size.js';
import { DEFAULT_ROUTING, loadRouting } from '../routing/tiers.js';
import { routingAllowed } from '../keys/allow.js';
import { chooseModel, describeChoice, type Available } from '../routing/route.js';
import { unknownUsage, type UsageSource } from '../routing/usage.js';
import type { RouteAgent } from '../routing/tiers.js';
import type { FetchLike } from '../keys/client.js';
import { opencodeModel } from '../keys/opencode.js';
import { apiProviderById, splitApiModel } from '../keys/providers.js';
import { answerQuestion } from '../keys/run.js';
import { defaultKeyStore, type KeyStore } from '../keys/store.js';

export const AGENTS_USAGE = `Agent commands:
  acp agents                                           show each agent: installed, signed in, its models, and what to fix
  acp connect <agent> [--again]                        open that agent's own sign-in, then check it again
                                                       (--again signs in even when the tool says it already is)
  acp run [agent] [--edit] [--files a,b] "<request>"   run one request in its own worktree
                                                       the agent may be api, with --model <service/model> (see acp models):
                                                       acp answers a question itself; --edit runs it through OpenCode
                                                       (without --edit the agent can read and answer but not change files)
                                                       without an agent or model, ACP picks one by the size of the task:
                                                       small tasks to small or free models, large ones to the strongest
                                                       add --why to see which model would be chosen and why, without running
                                                       add --size S|M|L to set the size yourself
                                                       add --model <name> to use a specific model
                                                       add --timeout <minutes> to give a run longer (15 for a question, 30 for an edit)`;

// The free models are named because they are the ones a person can use
// without paying; paid ones are counted per provider, since a provider can
// list dozens.
const FREE_SHOWN = 12;

function describe(agent: AgentDefinition, status: AgentStatus): string[] {
  const label = (name: string, value: string) => `  ${name.padEnd(9)}  ${value}`;
  const lines = [`${agent.name} (${agent.id})${status.version ? ` ${status.version}` : ''}`];
  if (!status.installed) {
    lines.push(label('Installed', 'no'), label('To fix', status.next!));
    return lines;
  }
  lines.push(label('Installed', 'yes'));
  // A missing sign-in that does not matter (OpenCode's free models) is shown
  // as the tool's own words, not as a plain "no" that reads like a fault.
  const signedIn = status.signedIn === null ? status.detail : status.signedIn ? (/^signed in$/i.test(status.detail) ? 'yes' : `yes, ${status.detail}`) : status.ready ? status.detail : 'no';
  lines.push(label('Signed in', signedIn), label('Ready', status.ready ? 'yes' : 'no'));
  if (status.models) {
    const free = status.models.filter(model => model.free);
    const paid = status.models.filter(model => !model.free);
    lines.push(label('Models', `${free.length} free, ${paid.length} paid`));
    if (free.length) {
      const more = free.length > FREE_SHOWN ? `, and ${free.length - FREE_SHOWN} more` : '';
      lines.push(label('Free', free.slice(0, FREE_SHOWN).map(model => model.id).join(', ') + more));
    }
    if (paid.length) {
      const counts = new Map<string, number>();
      for (const model of paid) { const provider = model.id.split('/')[0]; counts.set(provider, (counts.get(provider) ?? 0) + 1); }
      lines.push(label('Paid', [...counts].map(([provider, count]) => `${provider} (${count})`).join(', ')));
    }
  }
  if (status.next) lines.push(label('To fix', status.next));
  else if (status.signedIn === null) lines.push(label('To fix', `nothing known; if a run says it is not signed in, ${connectHint(agent)}`));
  if (agent.cannotRun) lines.push(label('Note', `acp cannot start it yet: ${agent.cannotRun}`));
  else if (!agent.readOnly) lines.push(label('Note', 'it has no read-only mode, so it runs only with --edit'));
  return lines;
}

const CONNECT_USAGE = `Use: acp connect <agent>, where <agent> is one of: ${AGENTS.map(agent => agent.id).join(', ')}`;

async function connect(agentId: string | undefined, again: boolean, deps: { run: CommandRunner; interactive?: InteractiveRunner; say?: (line: string) => void }): Promise<{ output: string; exitCode: number }> {
  const agent = agentId ? agentById(agentId) : undefined;
  if (!agent) return { output: CONNECT_USAGE, exitCode: 1 };

  const before = await agentStatus(agent, deps.run);
  // ACP never installs a tool: that is the user's choice, from the maker's own command.
  if (!before.installed) return { output: `${agent.name} is not installed. To install it, run: ${agent.install}\nThen run acp connect ${agent.id}.`, exitCode: 1 };
  if (before.cannotStart) return { output: `${agent.name} cannot be started: ${before.cannotStart}`, exitCode: 1 };
  // A sign-in the tool already has is used as it is: no second sign-in.
  // `--again` is for the one case the status cannot see: a saved sign-in
  // the tool's service has since refused, which only a run reveals.
  if (before.signedIn === true && !again) return { output: `${agent.name} is already signed in (${before.detail}). Nothing to do.`, exitCode: 0 };

  if (!agent.signInArgs) return { output: `${agent.name} has no sign-in command. ${agent.signInSteps ?? ''}`.trim(), exitCode: 0 };
  const say = deps.say ?? (() => {});
  say(`Opening ${agent.name}'s own sign-in: ${signInCommand(agent)}`);
  if (agent.signInSteps) say(agent.signInSteps);
  const interactive = deps.interactive;
  if (!interactive) return { output: `Run ${signInCommand(agent)} in a terminal to sign in.`, exitCode: 1 };
  const opened = await interactive(agent.binary, agent.signInArgs);
  if (opened.missing) return { output: `${agent.name} could not be started. To install it, run: ${agent.install}`, exitCode: 1 };
  if (opened.refused) return { output: `${agent.name}'s sign-in was not opened: ${opened.refused}`, exitCode: 1 };

  const after = await agentStatus(agent, deps.run);
  if (after.cannotStart) return { output: `${agent.name} cannot be started: ${after.cannotStart}`, exitCode: 1 };
  if (after.signedIn === null) {
    return { output: `${agent.name} cannot report whether it is signed in. Try a run: acp run ${agent.id}${agent.readOnly ? '' : ' --edit'} "Say hi"`, exitCode: 0 };
  }
  if (after.signedIn) return { output: `${agent.name} is signed in (${after.detail}). acp will use it.`, exitCode: 0 };
  if (after.ready) return { output: `${agent.name} has no provider key saved, and its free models are ready to use.`, exitCode: 0 };
  return { output: `${agent.name} is still not signed in. Run acp connect ${agent.id} to try again.`, exitCode: 1 };
}

/** Why each listed API-key model cannot run now, read once before routing. */
async function apiProblems(models: string[], store: KeyStore, notAllowed = false): Promise<(model: string) => string | undefined> {
  const problems = new Map<string, string | undefined>();
  for (const model of new Set(models)) {
    // The routing file may be someone else's: it does not spend the person's
    // key until they allow this project. A model they name is not checked here.
    if (notAllowed) { problems.set(model, "this project's .acp/routing.json chose it, and you have not allowed this project to use API-key models. Allow it with: acp keys allow"); continue; }
    const found = splitApiModel(model);
    if (!found) { problems.set(model, 'not a <service>/<model> name'); continue; }
    const { provider } = found;
    const ready = !provider.keyRequired || Boolean(await store.read(provider.keyEnv));
    problems.set(model, ready ? undefined : `no key saved for ${provider.id} (acp keys add ${provider.id})`);
  }
  return model => problems.get(model);
}

export async function runAgentsCommand(
  command: string,
  args: string[],
  where: { root: string; worktreeDir: string; dataDir: string },
  deps: {
    run: CommandRunner;
    /** Starts a tool's own sign-in in the user's terminal, for `acp connect`. */
    interactive?: InteractiveRunner;
    /** Plan readings for routing. Without it every plan counts as unknown. */
    usage?: UsageSource;
    /** Prints a line at once, before a long run starts. Without it the line goes in the output. */
    say?: (line: string) => void;
    /** Where API keys are read. Without it: the system keychain, then the project's .env. */
    keys?: KeyStore;
    fetch?: FetchLike;
    /** Where the projects allowed to route to API-key models are kept. Defaults to ~/.acp. */
    stateDir?: string;
  },
): Promise<{ output: string; exitCode: number }> {
  if (command === 'agents:list') {
    const statuses = await listAgents(deps.run);
    const blocks = statuses.map(status => describe(agentById(status.id)!, status).join('\n'));
    return { output: blocks.join('\n\n'), exitCode: 0 };
  }

  if (command === 'agents:connect') return connect(args.find(arg => !arg.startsWith('--')), args.includes('--again'), deps);

  if (command === 'agents:run') {
    // The agent may still come first, as before: `acp run codex "..."`.
    let agentId: string | undefined = agentById(args[0] ?? '') || args[0] === 'api' ? args[0] : undefined;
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
        // Timers hold at most 2^31-1 milliseconds (about 24 days).
        if (!(timeoutMinutes > 0) || !Number.isFinite(timeoutMinutes) || timeoutMinutes * 60_000 > 2 ** 31 - 1) return { output: '--timeout needs a number of minutes, for example --timeout 45', exitCode: 1 };
      }
      else if (args[i] === '--files') files = (args[++i] ?? '').split(',').map(file => file.trim()).filter(Boolean);
      else words.push(args[i]);
    }
    const request = words.join(' ').trim();
    if (!request) return { output: AGENTS_USAGE, exitCode: 1 };
    if (agentId && agentId !== 'api' && !agentById(agentId)) return { output: `Unknown agent "${agentId}". Use one of: ${AGENTS.map(agent => agent.id).join(', ')}, api`, exitCode: 1 };
    if (agentId === 'api' && model && !splitApiModel(model)) return { output: `"${model}" is not an API-key model. Name it as <service>/<model>; see them with: acp models`, exitCode: 1 };
    const keys = () => (deps.keys ??= defaultKeyStore(where.root));

    let routeLine: string | undefined;
    // An agent and a model together need no routing: run exactly what was named.
    if (!(agentId && model) || why) {
      try {
        const estimate: SizeEstimate = size ? { size, score: 0, reasons: [`you set the size to ${size}`] } : estimateSize({ request, mode, files });
        const available: Available = { ...Object.fromEntries((await listAgents(deps.run)).map(agent => [agent.id, agent.ready])), api: true };
        const config = loadRouting(where.root);
        const choice = chooseModel({
          size: estimate, config, available, usage: deps.usage ?? unknownUsage,
          apiProblem: await apiProblems(config.models.filter(entry => entry.agent === 'api').map(entry => entry.model), keys(),
            // Only the project's own file lists API-key models; the built-in list has none.
            config !== DEFAULT_ROUTING && !routingAllowed(where.root, deps.stateDir)),
          agent: agentId as RouteAgent | undefined, model, mode,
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

    if (agentId === 'api') {
      if (!model) return { output: 'Name the model: acp run api --model <service/model> "<request>". See them with: acp models', exitCode: 1 };
      if (mode === 'ask') {
        // A question needs no tools and no worktree: acp asks the model itself.
        try {
          const answer = await answerQuestion({ root: where.root, dataDir: where.dataDir, model, request, files, timeoutMs: (timeoutMinutes ?? defaultTimeoutMinutes('ask')) * 60_000 }, { store: keys(), fetch: deps.fetch });
          return { output: [...(routeLine ? [routeLine] : []), `${apiProviderById(answer.provider)?.name ?? answer.provider} (${answer.model}):`, answer.text.trim(), '', 'Nothing was changed: this was a question.'].join('\n'), exitCode: 0 };
        } catch (error) {
          return { output: [...(routeLine ? [routeLine] : []), error instanceof Error ? error.message : String(error)].join('\n'), exitCode: 1 };
        }
      }
      // An edit needs tools, so it runs through an agent that takes API-key models.
      const editor = AGENTS.find(agent => agent.apiModels)!;
      agentId = editor.id;
      model = opencodeModel(model);
    }

    try {
      // Time-based, so two runs never share a worktree or a branch.
      const runId = `run-${Date.now().toString(36)}`;
      const result = await runAgent({ ...where, agentId: agentId!, request, mode, files, runId, model, timeoutMinutes }, { run: deps.run, keys: keys() });
      const changed = result.changed.length ? `Changed files:\n${result.changed.map(file => `  ${file}`).join('\n')}` : 'Changed files: none';
      return {
        output: [
          ...(routeLine ? [routeLine] : []),
          result.refused
            ? `${result.agent} was not started: ${result.refused}`
            : result.stoppedAfterMinutes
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
