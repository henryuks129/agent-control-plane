// The `runs`, `clean` and `remove` commands: see and clear what agent runs leave behind.

import { cleanRuns, holdsWork, listRuns, removeRun, type RunInfo } from './runs.js';

export const RUNS_USAGE = `Run commands:
  acp runs                        show every agent run still on this computer and what it holds
  acp clean                       remove the runs that are over and changed nothing (working runs and runs that hold work are kept)
  acp remove <run> [--force]      remove one run; --force is needed when it holds work`;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function describe(run: RunInfo): string {
  const parts: string[] = [];
  if (run.commits) parts.push(plural(run.commits, 'commit'));
  if (run.uncommitted) parts.push(`${plural(run.uncommitted, 'changed file')}, not committed`);
  if (run.ignored) parts.push(plural(run.ignored, 'ignored file'));
  return parts.join(' and ') || 'no changes';
}

export async function runRunsCommand(command: string, args: string[], where: { root: string }): Promise<{ output: string; exitCode: number }> {
  try {
    return await runs(command, args, where);
  } catch (error) {
    // Runs are Git worktrees, so outside a repository there is nothing to list.
    // Say that plainly instead of printing Git's error and a stack trace.
    if (error instanceof Error && /not a git repository/i.test(error.message)) {
      return { output: 'This folder is not a Git repository, so it has no runs. Run this from your project folder.', exitCode: 1 };
    }
    throw error;
  }
}

async function runs(command: string, args: string[], where: { root: string }): Promise<{ output: string; exitCode: number }> {
  if (command === 'runs:list') {
    const runs = await listRuns(where.root);
    if (runs.length === 0) return { output: 'No runs.', exitCode: 0 };
    const rows = runs.map(run => [run.id, describe(run), run.state === 'working' ? 'working' : run.state === 'unknown' ? 'may still be working' : holdsWork(run) ? 'to review' : 'safe to remove', run.worktree ?? '(folder already deleted)']);
    const widths = [0, 1, 2].map(column => Math.max(...rows.map(row => row[column].length)));
    return { output: rows.map(row => row.map((cell, column) => (column < 3 ? cell.padEnd(widths[column] + 2) : cell)).join('')).join('\n'), exitCode: 0 };
  }

  if (command === 'runs:clean') {
    const { removed, kept } = await cleanRuns(where.root);
    const lines = [removed.length ? `Removed ${plural(removed.length, 'run')} with no changes: ${removed.join(', ')}` : 'No runs without changes to remove.'];
    const busy = kept.filter(run => run.state !== 'finished');
    const work = kept.filter(run => run.state === 'finished');
    if (work.length) lines.push(`Kept ${plural(work.length, 'run')} that hold${work.length === 1 ? 's' : ''} work: ${work.map(run => run.id).join(', ')}`);
    for (const run of busy) lines.push(`Kept ${run.id}: ${run.state === 'working' ? 'still working' : 'may still be working'} (${run.why}).`);
    return { output: lines.join('\n'), exitCode: 0 };
  }

  if (command === 'runs:remove') {
    const id = args.find(arg => !arg.startsWith('--'));
    if (!id) return { output: RUNS_USAGE, exitCode: 1 };
    const runs = await listRuns(where.root);
    const run = runs.find(candidate => candidate.id === id);
    if (!run) return { output: `No run called "${id}". Runs: ${runs.map(candidate => candidate.id).join(', ') || 'none'}`, exitCode: 1 };
    // A running agent's folder is never removed, even with --force.
    if (run.state === 'working') return { output: `${run.id} is still working: ${run.why}. Stop it first.`, exitCode: 1 };
    const force = args.includes('--force');
    if (run.state === 'unknown' && !force) return { output: `${run.id} may still be working: ${run.why}. Add --force to delete it anyway.`, exitCode: 1 };
    // Deleting work cannot be undone, so it takes a second, explicit word.
    if (holdsWork(run) && !force) return { output: `${run.id} holds work (${describe(run)}). Add --force to delete it.`, exitCode: 1 };
    await removeRun(where.root, run);
    const warning = run.state === 'unknown' ? `Warning: ${run.id} may still be working (${run.why}).\n` : '';
    return { output: `${warning}Removed ${run.id}.`, exitCode: 0 };
  }

  return { output: RUNS_USAGE, exitCode: 1 };
}
