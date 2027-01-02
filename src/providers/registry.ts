// What ACP knows about each coding agent it can start (ADR-0007 §4).
//
// ACP never signs anyone in and never reads a token. Each agent is its
// maker's own command-line tool, signed in by the user. ACP only asks the
// tool "are you signed in?", opens the tool's own sign-in when the user asks
// (`acp connect`), and starts it with a request.
//
// Everything specific to one tool lives in this file, so supporting another
// agent means adding one entry here (AGENTS.md rule 10: provider choice is
// configuration, not logic spread through the code). Every command below was
// checked against the maker's own documentation or the tool's real output;
// the source is in each entry's `docs`.

export type AgentId = 'claude' | 'codex' | 'opencode' | 'antigravity' | 'gemini' | 'qwen' | 'amp' | 'kiro' | 'copilot' | 'cline' | 'goose' | 'pi' | 'aider' | 'grok' | 'kilo' | 'kimi' | 'vibe';

/**
 * How much the agent may do on one run.
 * - `ask`:  read and answer. It cannot change files.
 * - `edit`: it may change files. It starts in the run's own worktree, but
 *   only an agent's own sandbox (Codex's) limits writes, and Codex's still
 *   allows `$TMPDIR`, `/tmp` and writable roots from its own settings.
 */
export type RunMode = 'ask' | 'edit';

export interface SignIn {
  signedIn: boolean;
  /** Safe to show: a plan or provider name. Never an email, organisation or key. */
  detail: string;
}

export interface Model {
  /** The name the agent takes with --model. */
  id: string;
  /** What its maker calls it, such as "Opus 5.6", when the agent says. */
  name?: string;
  /** True when the tool's own price list says it costs nothing. */
  free: boolean;
  /** True when the model runs on this computer, false when it is known not to. */
  local?: boolean;
  /** True for the one the agent uses when none is asked for. */
  current?: boolean;
}

/** One line an agent printed in a conversation of JSON lines. */
type Answer = Record<string, any>;

/** For a tool that gives its models in a conversation, not from a command that prints them. */
export interface ModelQuestion {
  args: string[];
  requests: object[];
  /** Undefined while answers are missing. `last` is true when no more will come. */
  read(answers: Answer[], last: boolean): Model[] | undefined;
}

export interface AgentDefinition {
  id: AgentId;
  name: string;
  /** The program to start. Looked up on the user's PATH. */
  binary: string;
  /** Arguments that print the version and exit. */
  versionArgs: string[];
  /** The maker's own install command, shown and never run by ACP. */
  install: string;
  /** Where the commands in this entry are documented. */
  docs: string;
  /**
   * Arguments that print the sign-in status and exit. Missing when the tool
   * has no such command: its sign-in is then shown as "not checked", and a
   * run that is refused says how to sign in.
   */
  statusArgs?: string[];
  parseStatus?(output: string): SignIn;
  /** Arguments that list the models the tool can use now, and how to read them. */
  modelsArgs?: string[];
  parseModels?(output: string): Model[];
  askModels?: ModelQuestion;
  /**
   * What `acp connect` starts: the tool's own sign-in, in the user's terminal.
   * Missing when the tool has none (it reads API keys only): `signInSteps`
   * then says what to set.
   */
  signInArgs?: string[];
  /** True when that sign-in happens in the browser and needs nothing typed in a terminal, so the app can open it. */
  signInByBrowser?: boolean;
  /** What the user does once the sign-in opens, when it is not obvious. */
  signInSteps?: string;
  /** True when the tool has a documented mode that reads without changing files. */
  readOnly: boolean;
  /** Set when ACP cannot start this tool for a single run yet, and why. Sessions have their own way to start it; see sessions/adapters.ts. */
  cannotRun?: string;
  /**
   * Arguments for one non-interactive run in `cwd`.
   * `model` is optional: without it the tool uses its own default.
   *
   * The request is never among them. Arguments show in the process list to
   * every user of the computer, so ACP sends the request on standard input,
   * which each of these tools reads when no prompt argument is given. A tool
   * that reads its request only from a file sets `requestFile`, and gets the
   * path of a private file holding the request as `requestFile` here.
   */
  runArgs(mode: RunMode, cwd: string, model?: string, requestFile?: string): string[];
  /** True when the request goes in a file instead of on standard input. */
  requestFile?: boolean;
  /** How the request is written to standard input, when not as plain text. */
  encodeInput?(prompt: string): string;
}

/** The command the user would type to sign in, for messages. */
export function signInCommand(agent: AgentDefinition): string {
  return [agent.binary, ...(agent.signInArgs ?? [])].join(' ');
}

const stripColour = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * Refuses a model name that an agent could read as something else. Names
 * reach here from the API and the command line, and after `--model` a name
 * starting with "-" would be taken as another flag, such as one that turns
 * off the agent's permission checks.
 */
export function checkModelName(model: string): string {
  // Claude Code documents a `[1m]` suffix for its long-context models.
  if (!/^[A-Za-z0-9][\w.:/@+-]*(?:\[1m\])?$/.test(model)) throw new Error(`"${model}" is not a model name. Use letters, digits and . _ - : / @ +, starting with a letter or digit.`);
  return model;
}

/** Ollama also lists models that run on its own servers, under names such as `gpt-oss:120b-cloud`. */
export const isOllamaCloud = (name: string) => /[:-]cloud$/.test(name);

/** Undefined when OpenCode gives no address, as for a provider from its settings file: its name alone does not say where it is. */
function runsLocally(id: string, address: string | undefined): boolean | undefined {
  if (isOllamaCloud(id)) return false;
  if (!address) return undefined;
  return URL.canParse(address) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname);
}

const withModel = (model?: string) => (model ? ['--model', checkModelName(model)] : []);

const isModelName = (value: unknown): value is string => {
  try { return typeof value === 'string' && Boolean(checkModelName(value)); } catch { return false; }
};

/** Marks the model in use. One the tool does not list is added, so it can still be seen and kept. */
function withCurrent(models: Model[], current: unknown): Model[] {
  if (!isModelName(current)) return models;
  if (!models.some(model => model.id === current)) return [...models, { id: current, free: false, current: true }];
  return models.map(model => (model.id === current ? { ...model, current: true } : model));
}

// Its answers also hold the account and the person's settings. Only the
// models and the name of the one in use are read from them.
const claudeModels: ModelQuestion = {
  // Hooks and MCP servers are the person's own programs; asking for a list
  // must not start them, nor leave a saved conversation behind.
  args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'],
  requests: [
    { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } },
    { type: 'control_request', request_id: 'settings', request: { subtype: 'get_settings' } },
  ],
  read(answers, last) {
    const reply = (id: string) => answers.find(answer => answer.type === 'control_response' && answer.response?.request_id === id)?.response;
    const listed = reply('models')?.response?.models;
    const settings = reply('settings');
    if (!Array.isArray(listed) || (!settings && !last)) return undefined;
    const models = new Map<string, Model>();
    let suggested: string | undefined;
    for (const entry of listed) {
      // "opus" means another model after an update; the full name does not.
      const id = [entry?.resolvedModel, entry?.value].find(isModelName);
      if (!id) continue;
      const isDefault = entry.value === 'default';
      if (isDefault) suggested = id;
      // The default's own name is only "Default"; its description opens with the model's.
      const name = isDefault ? String(entry.description ?? '').split(' · ')[0] : entry.displayName;
      if (!models.has(id) || !isDefault) models.set(id, { id, ...(typeof name === 'string' && name ? { name } : {}), free: false });
    }
    const applied = settings?.response?.applied?.model;
    const byAlias = listed.find(entry => entry?.value === applied)?.resolvedModel;
    return withCurrent([...models.values()], byAlias ?? applied ?? suggested);
  },
};

const codexModels: ModelQuestion = {
  args: ['app-server'],
  requests: [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'acp', title: 'ACP', version: '0.3.1' } } },
    { method: 'initialized' },
    { id: 2, method: 'model/list', params: { limit: 100 } },
    { id: 3, method: 'config/read', params: { includeLayers: false } },
  ],
  read(answers, last) {
    const listed = answers.find(answer => answer.id === 2)?.result?.data;
    const config = answers.find(answer => answer.id === 3);
    if (!Array.isArray(listed) || (!config && !last)) return undefined;
    const shown = listed.filter(entry => !entry?.hidden && isModelName(entry?.model));
    const models = shown.map((entry): Model => ({ id: entry.model, ...(typeof entry.displayName === 'string' && entry.displayName ? { name: entry.displayName } : {}), free: false }));
    const { model, model_provider: provider } = config?.result?.config ?? {};
    // Codex lists what the account can use. A model in its settings that is
    // not there would only fail, unless it comes from a provider of the
    // person's own, which Codex does not list.
    const usable = models.some(known => known.id === model) || (provider && provider !== 'openai');
    return withCurrent(models, usable ? model : shown.find(entry => entry.isDefault)?.model);
  },
};

const claude: AgentDefinition = {
  id: 'claude',
  name: 'Claude Code',
  binary: 'claude',
  versionArgs: ['--version'],
  install: 'curl -fsSL https://claude.ai/install.sh | bash',
  docs: 'https://code.claude.com/docs/en/setup',
  statusArgs: ['auth', 'status'],
  signInArgs: ['auth', 'login'],
  signInByBrowser: true,
  askModels: claudeModels,
  readOnly: true,
  parseStatus(output) {
    try {
      const status = JSON.parse(output) as { loggedIn?: boolean; subscriptionType?: string; authMethod?: string };
      if (!status.loggedIn) return { signedIn: false, detail: 'Not signed in' };
      // The status also holds the account email and organisation. They are
      // deliberately not copied: ACP stores and shows the plan name only.
      const detail = status.subscriptionType ? `Claude ${capitalise(status.subscriptionType)} plan` : 'Signed in';
      return { signedIn: true, detail };
    } catch {
      // Older or newer versions may print plain text instead of JSON.
      const signedIn = /logged in/i.test(output) && !/not logged in/i.test(output);
      return { signedIn, detail: signedIn ? 'Signed in' : 'Not signed in' };
    }
  },
  runArgs(mode, _cwd, model) {
    // `plan` lets Claude read and reason but not edit. `acceptEdits` allows
    // file edits; shell commands still need an approval that a
    // non-interactive run cannot give, so they are refused.
    return ['-p', '--permission-mode', mode === 'edit' ? 'acceptEdits' : 'plan', ...withModel(model)];
  },
};

const codex: AgentDefinition = {
  id: 'codex',
  name: 'Codex',
  binary: 'codex',
  versionArgs: ['--version'],
  install: 'npm install -g @openai/codex',
  docs: 'https://github.com/openai/codex',
  statusArgs: ['login', 'status'],
  signInArgs: ['login'],
  signInByBrowser: true,
  askModels: codexModels,
  readOnly: true,
  parseStatus(output) {
    const using = /logged in using (.+)/i.exec(output);
    if (/not logged in/i.test(output) || !using) return { signedIn: false, detail: 'Not signed in' };
    return { signedIn: true, detail: `with ${using[1].trim()}` };
  },
  runArgs(mode, cwd, model) {
    // Codex enforces these with its own sandbox: `read-only` cannot write at
    // all, and `workspace-write` can write inside the folder given by -C, plus
    // `$TMPDIR`, `/tmp` and any writable roots in the user's Codex settings.
    return ['exec', '--sandbox', mode === 'edit' ? 'workspace-write' : 'read-only', '-C', cwd, ...withModel(model), '-']; // `-` tells Codex to read the prompt from standard input
  },
};

const opencode: AgentDefinition = {
  id: 'opencode',
  name: 'OpenCode',
  binary: 'opencode',
  versionArgs: ['--version'],
  // The command OpenCode's own docs list first. It installs the 2.x line;
  // the 1.x line came from the `opencode-ai` npm package.
  install: 'curl -fsSL https://opencode.ai/v2/install | bash',
  docs: 'https://opencode.ai/docs',
  statusArgs: ['auth', 'list'],
  // OpenCode's free models need no key, so a saved key is not what makes it
  // ready: the model list is. `--verbose` adds each model's price.
  modelsArgs: ['models', '--verbose'],
  signInArgs: ['auth', 'login'],
  signInSteps: 'Choose a provider and paste its key. OpenCode keeps the key; acp never sees it.',
  readOnly: true,
  parseStatus(output) {
    // Older OpenCode prints "<provider>   <kind>   stored"; 1.19 and later print
    // "●  <provider> <kind>" between a header and a count. On Windows the
    // bullet is "•" instead of "●". Only the name is kept.
    const providers = stripColour(output)
      .split('\n')
      .map(line => line.trim())
      .map(line => /^[●•]\s+(.+?)\s+\S+$/.exec(line)?.[1] ?? /^(.+?)\s{2,}.+?\s{2,}stored$/.exec(line)?.[1])
      .filter((name): name is string => Boolean(name));
    if (providers.length === 0) return { signedIn: false, detail: 'no provider key saved' };
    return { signedIn: true, detail: `${providers.length} provider${providers.length === 1 ? '' : 's'}: ${providers.join(', ')}` };
  },
  parseModels(output) {
    // Each model is its "<provider>/<model>" line followed by a JSON object
    // that ends with a closing brace at the start of a line. On Windows the
    // model lines and closing braces end in "\r\n", so line ends are made
    // plain first.
    const models: Model[] = [];
    for (const match of stripColour(output).replace(/\r\n/g, '\n').matchAll(/^(\S+\/\S+)\n(\{[\s\S]*?\n\})$/gm)) {
      try {
        const { cost, api } = JSON.parse(match[2]) as { cost?: { input?: number; output?: number }; api?: { url?: string } };
        const id = match[1];
        // A model with no price listed is not assumed to be free. OpenCode
        // shows zero for a provider from its settings, whatever it costs, so
        // that says nothing about a model on Ollama's servers.
        const free = cost?.input === 0 && cost?.output === 0 && !(id.startsWith('ollama/') && isOllamaCloud(id));
        const local = runsLocally(id, api?.url);
        // "No" is worth saying only for Ollama, whose models markLocal still looks at.
        models.push({ id, free, ...(local || (local === false && id.startsWith('ollama/') && !isOllamaCloud(id)) ? { local } : {}) });
      } catch {
        // One entry OpenCode printed differently must not hide the others.
      }
    }
    return models;
  },
  runArgs(mode, _cwd, model) {
    // OpenCode's built-in `plan` agent reads without editing; `build` edits.
    // `--auto` approves the edits a non-interactive run could not confirm.
    return mode === 'edit' ? ['run', '--agent', 'build', '--auto', ...withModel(model)] : ['run', '--agent', 'plan', ...withModel(model)];
  },
};

// Google moved free individual use from Gemini CLI to the Antigravity CLI.
// Antigravity's print mode documents no read-only mode (`plan` still writes
// once its plan is accepted), so it runs only for edits, in a worktree.
const antigravity: AgentDefinition = {
  id: 'antigravity',
  name: 'Antigravity CLI',
  binary: 'agy',
  versionArgs: ['--version'],
  install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
  docs: 'https://antigravity.google/docs/cli/headless',
  // Signing in happens inside an interactive `agy` session; there is no
  // command that reports it.
  signInArgs: [],
  signInSteps: 'Antigravity opens. Sign in with Google in the browser it opens, then close it.',
  readOnly: false,
  runArgs(_mode, _cwd, model) {
    // `--input-format stream-json` is the documented way to give a request
    // on standard input. `accept-edits` approves edits inside the workspace;
    // anything else needing approval is refused in a run with no one to ask.
    return ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'accept-edits', ...withModel(model)];
  },
  encodeInput(prompt) {
    // Closing standard input after this one line ends the session.
    return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
  },
};

const gemini: AgentDefinition = {
  id: 'gemini',
  name: 'Gemini CLI',
  binary: 'gemini',
  versionArgs: ['--version'],
  install: 'npm install -g @google/gemini-cli',
  docs: 'https://www.geminicli.com/docs/cli/headless/',
  signInArgs: [],
  signInSteps: 'Gemini CLI opens. Choose "Sign in with Google" and finish in the browser, then quit it.',
  readOnly: true,
  runArgs(mode, _cwd, model) {
    // Gemini CLI runs headless when standard input is not a terminal, and
    // reads the request from it. `plan` is documented as read-only.
    return ['--approval-mode', mode === 'edit' ? 'auto_edit' : 'plan', ...withModel(model)];
  },
};

const qwen: AgentDefinition = {
  id: 'qwen',
  name: 'Qwen Code',
  binary: 'qwen',
  versionArgs: ['--version'],
  install: 'npm install -g @qwen-code/qwen-code@latest',
  docs: 'https://qwenlm.github.io/qwen-code-docs/en/users/features/headless/',
  // `qwen auth` was removed; signing in is `/auth` inside a session.
  signInArgs: [],
  signInSteps: 'Qwen Code opens. Type /auth and follow it, then quit it.',
  readOnly: true,
  runArgs(mode, _cwd, model) {
    // `plan` is documented as read-only; `auto-edit` approves file edits
    // and still asks before shell commands, which a run cannot answer.
    return ['--approval-mode', mode === 'edit' ? 'auto-edit' : 'plan', ...withModel(model)];
  },
};

// Amp runs every tool without asking by default and documents no read-only
// flag, so it runs only for edits, in a worktree.
const amp: AgentDefinition = {
  id: 'amp',
  name: 'Amp',
  binary: 'amp',
  versionArgs: ['version'],
  install: 'curl -fsSL https://ampcode.com/install.sh | bash',
  docs: 'https://ampcode.com/docs/cli/execute-mode',
  signInArgs: ['login'],
  readOnly: false,
  runArgs(_mode, _cwd, model) {
    // Execute mode reads the request piped to it and exits after one turn.
    return ['-x', ...withModel(model)];
  },
};

// The Cursor CLI became Grok Build. A single run does not read its request
// from standard input, and an argument can be read by every user of the
// computer, so ACP starts it only for sessions.
const grok: AgentDefinition = {
  id: 'grok',
  name: 'Grok Build, formerly Cursor CLI',
  binary: 'grok',
  versionArgs: ['version'],
  install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
  docs: 'https://docs.grok.com/build/cli/headless-scripting',
  signInArgs: ['login'],
  readOnly: false,
  cannotRun: 'it does not read a single request from standard input, and acp never puts a request on the command line, where other users of this computer could read it',
  runArgs(_mode, cwd, model) {
    return ['--cwd', cwd, '--no-auto-update', ...withModel(model)];
  },
};

const kiro: AgentDefinition = {
  id: 'kiro',
  name: 'Kiro CLI',
  binary: 'kiro-cli',
  versionArgs: ['--version'],
  install: 'curl -fsSL https://cli.kiro.dev/install | bash',
  docs: 'https://kiro.dev/docs/cli/headless/',
  statusArgs: ['whoami'],
  signInArgs: ['login'],
  readOnly: true,
  parseStatus(output) {
    // "Logged in with Builder ID" then "Profile: <name>". Only the method is
    // kept: the profile names the person, and the Identity Center line
    // carries the organisation's address in brackets.
    const method = /logged in with ([^(\n]+)/i.exec(output);
    if (!method || /not logged in/i.test(output)) return { signedIn: false, detail: 'Not signed in' };
    return { signedIn: true, detail: `with ${method[1].trim()}` };
  },
  runArgs(mode, _cwd, model) {
    // With no positional prompt, Kiro reads the request from standard input.
    // `--v3` is named because a run that names no harness gets the older one.
    // A question trusts only reading tools; anything else needs an approval
    // that a run with no one to ask cannot give, so it is denied.
    const trust = mode === 'edit' ? '--trust-all-tools' : '--trust-tools=read_file,grep_search';
    return ['chat', '--no-interactive', '--v3', trust, ...withModel(model)];
  },
};

const copilot: AgentDefinition = {
  id: 'copilot',
  name: 'GitHub Copilot CLI',
  binary: 'copilot',
  versionArgs: ['version'],
  install: 'npm install -g @github/copilot',
  docs: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference',
  // Sign-in is checked inside a session (`/user`); there is no command for it.
  signInArgs: ['login'],
  readOnly: true,
  runArgs(mode, _cwd, model) {
    // A prompt piped to `copilot` runs it without a session. Without
    // permission flags, anything that needs approval is denied; a question
    // also denies writing outright, and an edit allows it.
    return ['--no-ask-user', mode === 'edit' ? '--allow-tool=write' : '--deny-tool=write', ...withModel(model)];
  },
};

// Cline's plan mode is not documented to block edits, so it runs only for
// edits, in a worktree.
const cline: AgentDefinition = {
  id: 'cline',
  name: 'Cline CLI',
  binary: 'cline',
  versionArgs: ['--version'],
  install: 'npm install -g cline',
  docs: 'https://docs.cline.bot/cli/cli-reference',
  signInArgs: ['auth'],
  readOnly: false,
  runArgs(_mode, _cwd, model) {
    // Piped standard input makes Cline run headless with it as the request.
    return ['--auto-approve', 'true', ...withModel(model)];
  },
};

// Goose's mode (auto, approve, smart_approve) is set in its own settings,
// not per run, so no run can promise to be read-only.
const goose: AgentDefinition = {
  id: 'goose',
  name: 'Goose',
  binary: 'goose',
  versionArgs: ['--version'],
  install: 'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash',
  docs: 'https://goose-docs.ai/docs/guides/running-tasks',
  signInArgs: ['configure'],
  signInSteps: 'Choose "Configure Providers" and pick a provider. Goose keeps the key; acp never sees it.',
  readOnly: false,
  runArgs(_mode, _cwd, model) {
    // `-i -` reads the instructions from standard input; `--quiet` prints only the answer.
    return ['run', '-i', '-', '--quiet', ...withModel(model)];
  },
};

// Pi puts piped input before its first prompt. The prompt argument is a
// fixed sentence, so the request itself stays on standard input.
const PI_PROMPT = 'Do what the text above asks.';

const pi: AgentDefinition = {
  id: 'pi',
  name: 'Pi',
  binary: 'pi',
  versionArgs: ['--version'],
  install: 'curl -fsSL https://pi.dev/install.sh | sh',
  docs: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md',
  // `pi auth check` needs a provider named, and ACP does not know which one
  // the user set up, so sign-in is not checked.
  signInArgs: [],
  signInSteps: 'Pi opens. Type /login and choose a subscription or an API key, then quit it.',
  readOnly: true,
  runArgs(mode, _cwd, model) {
    // A question gets only Pi's reading tools: no edit, write or shell.
    return ['--print', ...(mode === 'edit' ? [] : ['--tools', 'read,grep,find,ls']), ...withModel(model), PI_PROMPT];
  },
};

const aider: AgentDefinition = {
  id: 'aider',
  name: 'Aider',
  binary: 'aider',
  versionArgs: ['--version'],
  install: 'curl -LsSf https://aider.chat/install.sh | sh',
  docs: 'https://aider.chat/docs/scripting.html',
  // Aider reads API keys from the environment or a .env file. It has no
  // sign-in of its own to open.
  signInSteps: 'Set your model provider\'s API key, for example OPENAI_API_KEY or ANTHROPIC_API_KEY, in your shell or a .env file. See https://aider.chat/docs/config/api-keys.html',
  readOnly: true,
  requestFile: true,
  runArgs(mode, _cwd, model, requestFile) {
    // `--message-file` keeps the request off the command line.
    // `--no-auto-commits` leaves changes uncommitted, so acp can list them
    // and the person reviews them before anything is committed.
    // `ask` is Aider's mode that answers and "never makes changes".
    return ['--message-file', requestFile ?? '', '--yes-always', '--no-auto-commits', ...(mode === 'edit' ? [] : ['--chat-mode', 'ask']), ...withModel(model)];
  },
};

// Kilo Code's CLI is built from OpenCode, and prints its sign-ins and models
// in the same format.
const kilo: AgentDefinition = {
  ...opencode,
  id: 'kilo',
  name: 'Kilo Code',
  binary: 'kilo',
  install: 'npm install -g @kilocode/cli',
  docs: 'https://kilo.ai/docs/code-with-ai/platforms/cli',
  signInSteps: 'Choose Kilo Gateway or another provider and follow it. Kilo Code keeps the sign-in; acp never sees it.',
  runArgs(mode, _cwd, model) {
    // `ask` is the agent Kilo Code denies writes and changing commands.
    return ['run', '--agent', ...(mode === 'edit' ? ['code', '--auto'] : ['ask']), ...withModel(model)];
  },
};

// Kimi Code's print mode approves its tools by itself and cannot be combined
// with plan mode, so a single run is only for edits. Its sessions can ask.
const kimi: AgentDefinition = {
  id: 'kimi',
  name: 'Kimi Code',
  binary: 'kimi',
  versionArgs: ['--version'],
  install: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
  docs: 'https://moonshotai.github.io/kimi-code/en/reference/kimi-command',
  signInArgs: ['login'],
  readOnly: false,
  runArgs(_mode, _cwd, model) {
    return [...withModel(model), '--output-format', 'text', '--prompt', '--stdin'];
  },
};

const vibe: AgentDefinition = {
  id: 'vibe',
  name: 'Mistral Vibe',
  binary: 'vibe',
  versionArgs: ['--version'],
  install: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash',
  docs: 'https://github.com/mistralai/mistral-vibe/blob/main/docs/programmatic-mode.md',
  signInArgs: [],
  signInSteps: 'Mistral Vibe opens. Sign in with your Mistral account or an API key, then quit it.',
  readOnly: true,
  runArgs(mode, _cwd, model) {
    // Naming tools turns off all others, so a question can only read. With
    // no text after it, `--prompt` reads the request from standard input; it
    // goes last so it cannot take the next argument as that text.
    const limits = mode === 'edit' ? ['--approval-policy', 'accept-edits'] : ['--enabled-tools', 'read_file', '--enabled-tools', 'grep'];
    return [...limits, ...withModel(model), '--prompt'];
  },
};

/** In the order they are shown to the user. */
export const AGENTS: AgentDefinition[] = [claude, codex, opencode, antigravity, gemini, qwen, amp, kiro, copilot, cline, goose, pi, aider, grok, kilo, kimi, vibe];

export function agentById(id: string): AgentDefinition | undefined {
  return AGENTS.find(agent => agent.id === id);
}
