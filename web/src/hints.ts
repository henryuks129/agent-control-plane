// Every place the app would point at a terminal command, in one file. In the
// desktop app nobody is asked to type one: each hint there is plain words,
// and the page offers a button that does the step (the `action`). In a
// browser, which someone opened from a terminal, the command may stay.
// tests/no-terminal.test.ts holds the pages to that.

export type Action = 'git-init' | 'install-git' | 'first-commit' | 'init-memory' | 'accept' | 'show-output' | 'install-agent' | 'sign-in' | 'restart-server';

export interface Hint {
  text: string;
  /** A command to show; never set in the desktop app. */
  command?: string;
  /** The button that does the step instead, where the app has one. */
  action?: Action;
}

export const isDesktop = (): boolean => typeof window !== 'undefined' && 'acpDesktop' in window;

export const hints = {
  offline: (desktop: boolean): Hint => desktop
    ? { text: 'acp’s local server stopped. Restart it from the File menu (File › Restart acp Server), then try again.' }
    : { text: 'acp’s local server is not running, or this page lost it. Start it from your project folder, then try again.', command: 'acp ui' },

  memoryEmpty: (desktop: boolean): Hint => desktop
    ? { text: 'Set up .acp/ in this project: a knowledge file and a folder for rules.', action: 'init-memory' }
    : { text: 'Set up .acp/ in this project from your terminal.', command: 'acp init' },

  acceptProposal: (desktop: boolean, name: string): Hint => desktop
    ? { text: 'Accepting adds this rule to .acp/rules/.', action: 'accept' }
    : { text: 'Accept from your terminal:', command: `acp accept ${name}` },

  oldOutput: (desktop: boolean, thread: string): Hint => desktop
    ? { text: 'This thread ran before live events were recorded.', action: 'show-output' }
    : { text: 'This thread ran before live events were recorded. Its full output:', command: `acp follow ${thread}` },

  noMcp: (desktop: boolean): Hint => desktop
    ? { text: 'None yet. Servers set up for Claude Code or Codex in this project show here once acp brings them in.' }
    : { text: 'None yet. Bring them in with', command: 'acp import' },

  singleRuns: (desktop: boolean, agent: string): Hint => desktop
    ? { text: 'Ready for single runs. Threads work with Claude Code, Codex and OpenCode for now.' }
    : { text: 'Ready for single runs. Threads work with Claude Code, Codex and OpenCode for now.', command: `acp run ${agent}` },

  /** Installing an agent is that agent's own installer; the app runs it in a terminal window it opens. */
  install: (desktop: boolean, command: string): Hint => desktop
    ? { text: 'Not on this computer.', action: 'install-agent' }
    : { text: 'Install with', command },

  /** Signing in is the agent's own sign-in; the app opens it in a terminal window. */
  signIn: (desktop: boolean, agent: string, command: string): Hint => desktop
    ? { text: `This opens ${agent}'s own sign-in in a terminal window; acp never sees your password. Then press Check again.`, action: 'sign-in' }
    : { text: `Run this in your terminal. It opens ${agent}'s own sign-in; acp never sees your password. Then press Check again.`, command },

  usageNote: (desktop: boolean): Hint => desktop
    ? { text: 'Usage is each maker’s own reading of your plan. Codex reports it when asked; Claude Code reports it through its status line; OpenCode has no plan limits.' }
    : { text: 'Usage is each maker’s own reading of your plan. Codex reports it when asked; Claude Code reports it through its status line; OpenCode has no plan limits. Claude Code’s status line:', command: 'acp usage --statusline' },

  /** When the app could not open a terminal window: the owner's one exception, since no button can do it. */
  noTerminal: (command: string): Hint => ({ text: 'acp could not open a terminal window. Run this in one yourself:', command }),

  /** What a refusal's code lets the page do about it. */
  forCode: (desktop: boolean, code: string | undefined): Action | undefined => {
    if (!desktop) return undefined;
    return code === 'no-commits' ? 'first-commit' : code === 'not-signed-in' ? 'sign-in' : code === 'not-git' ? 'git-init' : code === 'git-missing' ? 'install-git' : undefined;
  },
};

/** The words on each button. */
export const ACTION_LABEL: Record<Action, string> = {
  'git-init': 'Make this folder a repository',
  'install-git': 'Install Git',
  'first-commit': 'Make a first commit',
  'init-memory': 'Set up memory',
  'accept': 'Accept',
  'show-output': 'Show full output',
  'install-agent': 'Install',
  'sign-in': 'Sign in',
  'restart-server': 'Restart acp Server',
};
