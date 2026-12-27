// What the app shows when the folder it was opened on is not a project it
// can use. The server says why (Git missing, or not a repository); the way
// out depends on where acp runs. The desktop app offers a button, never a
// command (web/src/hints.ts).

import type { Action } from './hints.js';

export interface NoProjectPage { title: string; text: string; command?: string; action?: Action }

export function noProjectPage(problem: string | undefined, desktop: boolean, platform: string = 'darwin'): NoProjectPage {
  if (problem && /Git is not installed/.test(problem)) {
    if (!desktop) return { title: 'acp needs Git', text: problem };
    // macOS and Windows have an installer acp can start; on Linux Git comes from the system's own software app.
    if (platform === 'linux') return { title: 'acp needs Git', text: 'Git is not installed, and acp needs it to keep each thread in its own worktree. Install Git from your system’s software app, then open the project again.' };
    return { title: 'acp needs Git', text: 'Git is not installed, and acp needs it to keep each thread in its own worktree. Install it, then open the project again.', action: 'install-git' };
  }
  const why = 'acp keeps each thread in its own Git worktree, so it needs a Git repository.';
  if (desktop) return { title: 'That folder isn’t a Git project', text: `${why} Make this folder a repository, or choose File › Open Project.`, action: 'git-init' };
  return { title: 'That folder isn’t a Git project', text: `${why} Open a project folder, or make this folder a repository. Then start acp ui from your project folder.`, command: 'git init' };
}
