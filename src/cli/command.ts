// Turns what the user typed into the command name the rest of ACP uses.
//
// The everyday commands are one word, so they are easy to remember. In a
// terminal they follow `acp` (`acp memory`). The app's message box lists the
// same words in its `/` menu, but picking one only puts it into the message
// for the agent; the app does not run it as an acp command.
// The internal names (`memory:show`) are never shown to the user, so the
// words can change without touching the code that carries each one out.

export interface Word {
  /** What the user types: `acp <word>` or `/<word>`. */
  word: string;
  /** The internal command it runs. */
  name: string;
  /** The arguments it takes, for help. */
  hint: string;
  /** One short line for help and for the slash menu. */
  about: string;
}

export const WORDS: readonly Word[] = [
  { word: 'run', name: 'agents:run', hint: '[agent] [--edit] [--files a,b] [--model name] [--size S|M|L] [--why] [--timeout minutes] "<request>"', about: 'Run a request in its own worktree, on a model sized to it' },
  { word: 'agents', name: 'agents:list', hint: '', about: 'Each agent: installed, signed in, models, what to fix' },
  { word: 'connect', name: 'agents:connect', hint: '<agent> [--again]', about: "Open an agent's own sign-in, then check it again" },
  { word: 'keys', name: 'keys:list', hint: '[add|remove|test|allow|deny] [<service>]', about: 'API keys for model services, and which projects may use them' },
  { word: 'models', name: 'models:list', hint: '[<service>] [--refresh]', about: 'The models each saved API key can use' },
  { word: 'usage', name: 'usage:show', hint: '[--json] [--cached] [--statusline]', about: 'How much of each agent\'s plan is used and left' },
  { word: 'runs', name: 'runs:list', hint: '', about: 'Agent runs still on this computer and what each holds' },
  { word: 'clean', name: 'runs:clean', hint: '', about: 'Remove runs that changed nothing' },
  { word: 'remove', name: 'runs:remove', hint: '<run> [--force]', about: 'Remove one run (--force when it holds work)' },
  { word: 'new', name: 'sessions:new', hint: '<agent> [--name n] [--edit] [--model name] [--files a,b] [--timeout minutes] "<request>"', about: 'Start a session: an agent works in the background' },
  { word: 'sessions', name: 'sessions:list', hint: '[<session>] [--all]', about: 'Sessions in this project, or one with its checkpoint' },
  { word: 'send', name: 'sessions:send', hint: '<session> [--queue] "<message>" | <session> --resume', about: 'A follow-up; a new conversation if none was recorded' },
  { word: 'follow', name: 'sessions:follow', hint: '<session>', about: "Print a session's output as the agent works" },
  { word: 'stop', name: 'sessions:stop', hint: '<session>', about: 'Stop a session; its worktree and branch are kept' },
  { word: 'chats', name: 'chats:list', hint: '[<chat>] [--import <chat...>|all] [--search "<text>"]', about: 'Past agent chats in this project: list, import, search' },
  { word: 'memory', name: 'memory:show', hint: '[--request "<text>"] <files...>', about: 'What an agent working on these files would be told' },
  { word: 'init', name: 'memory:init', hint: '', about: 'Start project memory in .acp/' },
  { word: 'sync', name: 'memory:sync', hint: '[--check]', about: 'Copy the memory summary into AGENTS.md and CLAUDE.md' },
  { word: 'proposals', name: 'memory:proposals', hint: '', about: 'Rules agents have proposed, waiting for you' },
  { word: 'accept', name: 'memory:accept', hint: '<name>', about: 'Accept a proposed rule' },
  { word: 'skills', name: 'skills:list', hint: '["<request>"]', about: 'Design skills, or which ones a request would get' },
  { word: 'import', name: 'import:scan', hint: '[<name or id>...] [--link] [--yes]', about: 'Bring in skills and MCP servers from your other agents' },
  { word: 'check', name: 'design:check', hint: '<files...>', about: 'Look for design mistakes in these files' },
  { word: 'start', name: 'ui', hint: '', about: 'Start ACP and print its URL' },
  { word: 'open', name: 'open', hint: '', about: 'Open the running ACP in your browser' },
  { word: 'mcp', name: 'mcp', hint: '', about: 'Run ACP as an MCP server for another agent' },
  { word: 'doctor', name: 'doctor', hint: '', about: 'Show ACP settings and what is configured' },
  { word: 'help', name: 'help', hint: '', about: 'List the commands' },
];


const byWord = new Map(WORDS.map(entry => [entry.word, entry]));
const byName = new Map(WORDS.map(entry => [entry.name, entry]));

/** A command as it is typed in a terminal, for help and messages: `acp accept`. */
export function shown(name: string): string {
  return `acp ${byName.get(name)?.word ?? name.replaceAll(':', ' ')}`;
}

/** The entries the app's message box lists when the user types `/`. */
export function slashMenu(): Array<{ label: string; about: string }> {
  return WORDS.filter(entry => entry.word !== 'mcp' && entry.word !== 'open').map(entry => ({ label: `/${entry.word}`, about: entry.about }));
}

/** The list printed by `acp help`. */
export function usage(version: string): string {
  const width = Math.max(...WORDS.map(entry => entry.word.length));
  const lines = WORDS.map(entry => `  acp ${entry.word.padEnd(width)}  ${entry.about}${entry.hint ? `\n  ${' '.repeat(width + 6)}${entry.word} ${entry.hint}` : ''}`);
  return `ACP v${version}\n\nCommands:\n${lines.join('\n')}\n`;
}

export function resolveCommand(argv: string[]): { command: string; args: string[] } {
  const [first, ...rest] = argv;
  if (first === undefined || first === '--help' || first === '-h') return { command: 'help', args: [] };
  // In a terminal the word follows `acp`; a slash copied from the app is ignored.
  const word = first.startsWith('/') ? first.slice(1) : first;

  // One word asks two things: with a request it says which skills that request would get.
  if (word === 'skills' && rest.length > 0) return { command: 'skills:check', args: rest };
  // `acp keys add xai`: the second word picks what to do; without one, the list.
  if (word === 'keys' && ['add', 'remove', 'test', 'list', 'allow', 'deny'].includes(rest[0] ?? '')) return { command: `keys:${rest[0]}`, args: rest.slice(1) };
  const entry = byWord.get(word);
  if (entry) return { command: entry.name, args: rest };

  // Internal names (`memory:show`) pass through as they are, so scripts written for them keep running.
  return { command: word, args: rest };
}
