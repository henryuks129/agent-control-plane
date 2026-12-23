// `acp import`. With no names it only shows what it found. With names it
// shows what it would write and changes nothing. Only with --yes does it
// write. Typing the names and then --yes is the person's confirmation; ACP
// never imports anything it was not told to by name.

import { AGENT_NAMES, scanAgents, type Agent, type FoundItem, type Kind, type Where } from './scan.js';
import { cleanServer } from './mcp.js';
import { importItems, loadMcp, loadRecord, planImport, withImportLocks, type Mode } from './import.js';
import { disableHook, enableHook, hookScripts, loadPluginRecord } from './plugins.js';

export const IMPORT_USAGE = `acp import                          show the skills, commands, MCP servers, subagents and hooks your agents have
acp import <name or id>... [--link]  show what importing them would write (changes nothing)
acp import <name or id>... --yes     import them: skills into .acp/skills/, MCP servers into .acp/mcp.json
acp import --enable-hook <name>      turn on an imported plugin hook (Claude Code runs it from then on)
acp import --disable-hook <name>     turn it off again
  --link  link a skill to where it is instead of copying it (this computer only; kept out of Git)`;

const KINDS: Array<[Kind, string]> = [
  ['skill', 'Skills'], ['command', 'Commands (imported as skills)'], ['mcp', 'MCP servers'],
  ['agent', 'Subagents (Claude Code only)'], ['hook', 'Hooks (imported off; Claude Code only)'],
];

function showScan(where: Where): string {
  const scan = scanAgents(where);
  const record = loadRecord(where.root);
  const servers = loadMcp(where.root);
  const plugins = loadPluginRecord(where.root);
  const imported = (item: FoundItem): string => {
    if (item.kind === 'hook') {
      const hook = plugins.hooks[item.name];
      return hook?.id === item.id ? (hook.enabled ? '  [imported, on]' : '  [imported, off]') : '';
    }
    const done = item.kind === 'agent' ? plugins.agents[item.name]?.id === item.id
      : item.kind === 'mcp' ? (item.plugin ? plugins.servers : servers)[item.name]?.from === item.from
        : record.skills[item.name]?.id === item.id;
    return done ? '  [imported]' : '';
  };
  const lines: string[] = [];
  if (scan.items.length === 0) lines.push('No skills, commands or MCP servers were found in Claude Code, Codex or OpenCode.');
  for (const agent of Object.keys(AGENT_NAMES) as Agent[]) {
    const mine = scan.items.filter(item => item.agent === agent);
    if (mine.length === 0) continue;
    lines.push(`${AGENT_NAMES[agent]}`);
    for (const [kind, title] of KINDS) {
      const items = mine.filter(item => item.kind === kind);
      if (items.length === 0) continue;
      lines.push(`  ${title}`);
      const width = Math.max(...items.map(item => item.id.length));
      for (const item of items) {
        lines.push(`    ${item.id.padEnd(width)}  ${item.summary.slice(0, 70)}${imported(item)}`);
        lines.push(`    ${' '.repeat(width)}  from ${item.from}`);
      }
    }
    lines.push('');
  }
  if (scan.cannotMove.length) {
    lines.push('Cannot be moved');
    for (const entry of scan.cannotMove) lines.push(`  ${AGENT_NAMES[entry.agent]}: ${entry.name}: ${entry.reason}`);
    lines.push('');
  }
  if (scan.problems.length) lines.push('Could not read', ...scan.problems.map(problem => `  ${problem}`), '');
  lines.push(IMPORT_USAGE);
  return lines.join('\n');
}

function previewLine(item: FoundItem, mode: Mode): string {
  if (item.kind === 'mcp') {
    const { removed } = cleanServer(item.server!, item.from);
    const to = item.plugin ? '.acp/local/plugins.json (this computer only, kept out of Git)' : '.acp/mcp.json';
    return `  ${item.id} -> ${to}${removed.length ? `\n    removed: ${removed.join('; ')}` : ''}`;
  }
  if (item.kind === 'agent') return `  ${item.id} -> .claude/agents/${item.name}.md (Claude Code only; this computer only, kept out of Git)`;
  if (item.kind === 'hook') {
    // The command is shown in full: it is what Claude Code would run once the hook is turned on.
    const { scripts } = hookScripts(item.hook!.command);
    return [
      `  ${item.id} -> recorded in .acp/local/plugins.json, off (Claude Code only)`,
      `    runs on: ${item.hook!.event}${item.hook!.matcher ? ` (${item.hook!.matcher})` : ''}`,
      `    command: ${item.hook!.command}`,
      ...(scripts.length ? [`    plugin files it runs: ${scripts.join(', ')}`] : []),
      `    it stays off until: acp import --enable-hook ${item.name}`,
    ].join('\n');
  }
  const how = item.kind === 'command' ? 'as a skill' : mode === 'link' ? 'as a link' : 'copied';
  return `  ${item.id} -> .acp/skills/${item.name}/ (${how})`;
}

export function runImportCommand(args: string[], where: Where): { output: string; exitCode: number } {
  // Turning a hook on is its own step, never part of an import, so that
  // nothing an import brings in runs before the person says so by name.
  for (const [flag, run] of [['--enable-hook', enableHook], ['--disable-hook', disableHook]] as const) {
    const at = args.indexOf(flag);
    if (at < 0) continue;
    const name = args[at + 1];
    if (!name || name.startsWith('--')) return { output: `Name the hook: acp import ${flag} <name>\n${IMPORT_USAGE}`, exitCode: 1 };
    // Under the import lock, so two changes at once cannot each write the
    // record and settings from what they read before the other wrote.
    try {
      const result = withImportLocks(where.root, () => run(where.root, name));
      return { output: result.message, exitCode: result.ok ? 0 : 1 };
    } catch (error) {
      return { output: `Could not complete the change to ${name}: ${error instanceof Error ? error.message : error}`, exitCode: 1 };
    }
  }
  const yes = args.includes('--yes');
  const mode: Mode = args.includes('--link') ? 'link' : 'copy';
  const picks = args.filter(arg => !arg.startsWith('--'));
  if (picks.length === 0) {
    if (yes) return { output: `Name what to import.\n${IMPORT_USAGE}`, exitCode: 1 };
    return { output: showScan(where), exitCode: 0 };
  }

  const scan = scanAgents(where);
  const { picked, problems } = planImport(scan, picks);
  // An unknown or unclear name stops everything, so a typo never leaves a
  // half-finished import.
  if (problems.length) return { output: `${problems.join('\n')}\nNothing was changed.`, exitCode: 1 };

  if (!yes) {
    const lines = [`acp import would write:`, ...picked.map(item => previewLine(item, mode))];
    if (picked.some(item => !item.plugin)) lines.push('and list them in .acp/knowledge.md.');
    lines.push('', `Nothing has been changed. To import, run: acp import ${picks.join(' ')}${mode === 'link' ? ' --link' : ''} --yes`);
    return { output: lines.join('\n'), exitCode: 0 };
  }

  const report = importItems(scan, picks, { root: where.root, mode });
  const lines: string[] = [];
  if (report.imported.length) lines.push(`Imported ${report.imported.length}: ${report.imported.join(', ')}`);
  if (report.refused.length) lines.push('Not imported:', ...report.refused.map(line => `  ${line}`));
  if (report.notes.length) lines.push('Notes:', ...report.notes.map(line => `  ${line}`));
  const shared = picked.filter(item => !item.plugin).map(item => item.id);
  if (report.imported.some(id => shared.includes(id))) lines.push('Recorded in .acp/knowledge.md. Run acp sync to copy it into AGENTS.md and CLAUDE.md.');
  return { output: lines.join('\n'), exitCode: report.refused.length ? 1 : 0 };
}
