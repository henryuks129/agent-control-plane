// What the app shows when the folder it was opened on is not a project it
// can use. The server says why (Git missing, or not a repository); the way
// out depends on where acp runs.

export interface NoProjectPage { title: string; text: string; command?: string }

export function noProjectPage(problem: string | undefined, desktop: boolean): NoProjectPage {
  const reopen = desktop ? 'Then choose File › Open Project.' : 'Then start acp ui from your project folder.';
  if (problem && /Git is not installed/.test(problem)) return { title: 'acp needs Git', text: problem };
  return {
    title: 'That folder isn’t a Git project',
    text: `acp keeps each thread in its own Git worktree, so it needs a Git repository. Open a project folder, or make this folder a repository. ${reopen}`,
    command: 'git init',
  };
}
