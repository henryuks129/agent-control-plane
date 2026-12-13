// `acp import`. With no names it only shows what it found. With names it
// shows what it would write and changes nothing. Only with --yes does it
// write. Typing the names and then --yes is the person's confirmation; ACP
// never imports anything it was not told to by name.

import { AGENT_NAMES, scanAgents, type Agent, type Kind, type Where } from './scan.js';
import { cleanServer } from './mcp.js';
import { importItems, loadMcp, loadRecord, planImport, type Mode } from './import.js';

export const IMPORT_USAGE = `acp import                          show the skills, commands and MCP servers your agents have
acp import <name or id>... [--link]  show what importing them would write (changes nothing)
acp import <name or id>... --yes     import them: skills into .acp/skills/, MCP servers into .acp/mcp.json
  --link  link a skill to where it is instead of copying it (this computer only; kept out of Git)`;

const KINDS: Array<[Kind, string]> = [['skill', 'Skills'], ['command', 'Commands (imported as skills)'], ['mcp', 'MCP servers']];

function showScan(where: Where): string {
  const scan = scanAgents(where);
  const record = loadRecord(where.root);
  const servers = loadMcp(where.root);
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
        const done = kind === 'mcp' ? servers[item.name]?.from === item.from : record.skills[item.name]?.id === item.id;
        lines.push(`    ${item.id.padEnd(width)}  ${item.summary.slice(0, 70)}${done ? '  [imported]' : ''}`);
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

export function runImportCommand(args: string[], where: Where): { output: string; exitCode: number } {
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
    const lines = [`acp import would write:`];
    for (const item of picked) {
      if (item.kind === 'mcp') {
        const { removed } = cleanServer(item.server!, item.from);
        lines.push(`  ${item.id} -> .acp/mcp.json${removed.length ? `\n    removed: ${removed.join('; ')}` : ''}`);
      } else {
        const how = item.kind === 'command' ? 'as a skill' : mode === 'link' ? 'as a link' : 'copied';
        lines.push(`  ${item.id} -> .acp/skills/${item.name}/ (${how})`);
      }
    }
    lines.push('and list them in .acp/knowledge.md.', '', `Nothing has been changed. To import, run: acp import ${picks.join(' ')}${mode === 'link' ? ' --link' : ''} --yes`);
    return { output: lines.join('\n'), exitCode: 0 };
  }

  const report = importItems(scan, picks, { root: where.root, mode });
  const lines: string[] = [];
  if (report.imported.length) lines.push(`Imported ${report.imported.length}: ${report.imported.join(', ')}`);
  if (report.refused.length) lines.push('Not imported:', ...report.refused.map(line => `  ${line}`));
  if (report.notes.length) lines.push('Notes:', ...report.notes.map(line => `  ${line}`));
  if (report.imported.length) lines.push('Recorded in .acp/knowledge.md. Run acp sync to copy it into AGENTS.md and CLAUDE.md.');
  return { output: lines.join('\n'), exitCode: report.refused.length ? 1 : 0 };
}
