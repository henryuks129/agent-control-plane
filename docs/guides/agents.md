# Connect and run your agents

ACP uses the coding agents already on your computer: Claude Code, Codex,
OpenCode, Antigravity CLI, Gemini CLI, Qwen Code, Amp, Kiro CLI, GitHub
Copilot CLI, Cline CLI, Goose, Pi, Aider, Grok Build (formerly Cursor CLI),
Kilo Code, Kimi Code and Mistral Vibe. You sign in to each one in its maker's own tool. If a tool is
already signed in, ACP uses that sign-in; there is no second one. ACP never asks for
a password, never reads a token, and never signs in for you. The reasons are
in ADR-0007 §4.

## See what is connected

```bash
acp agents
```

```text
Claude Code (claude) 2.1.190
  Installed  yes
  Signed in  yes, Claude Pro plan
  Ready      yes

OpenCode (opencode) 1.19.6
  Installed  yes
  Signed in  no provider key saved
  Ready      yes
  Models     13 free, 0 paid
  Free       opencode/big-pickle, opencode/deepseek-v4.1-flash-free, …

Qwen Code (qwen)
  Installed  no
  To fix     install it: npm install -g @qwen-code/qwen-code@latest
```

For each agent: whether it is installed, whether it is signed in, whether a
run can start, the models it can use (free and paid, where the tool can list
them) and what to do about anything missing. ACP shows a plan or provider name
only. It does not show or store your email, organisation or keys.

OpenCode is ready without any key: its own free models need none. A model is
counted as free when OpenCode's own price list gives it no cost. Models on a
coding plan you pay for show as free too, because using them costs nothing
extra.

Claude Code, Codex, OpenCode and Kiro CLI report their sign-in through their
own status command. The others have no such command (Pi's needs a provider
named, and Aider uses API keys only), so ACP shows it as "not checked". If a run is refused
for sign-in, ACP says so.

## Sign in

In the app, pick the agent and press **Sign in**. For Claude Code and Codex, ACP
opens the agent's own sign-in in your browser and waits for it to finish. That
button works only in a browser on the computer ACP runs on. The
other agents sign in from a terminal, so the app shows their command. A
signed-out agent can still be picked; ACP asks for the sign-in when you use it.
The button works when you are at the computer ACP runs on.

In a terminal, any agent:

```bash
acp connect codex
```

`acp connect <agent>` opens that agent's own sign-in in your terminal, then
checks again. If the agent is already signed in, it does nothing; add
`--again` when a run was refused even though the tool says it is signed in. If the agent
is not installed, it shows the maker's install command and installs nothing.

| Agent | `acp connect` opens |
|---|---|
| Claude Code | `claude auth login` |
| Codex | `codex login` |
| OpenCode | `opencode auth login` (to add a provider key; free models need none) |
| Antigravity CLI | `agy`; sign in with Google, then close it |
| Gemini CLI | `gemini`; choose "Sign in with Google", then quit it |
| Qwen Code | `qwen`; type `/auth`, then quit it |
| Amp | `amp login` |
| Kiro CLI | `kiro-cli login` |
| GitHub Copilot CLI | `copilot login` |
| Cline CLI | `cline auth` |
| Goose | `goose configure`; choose "Configure Providers" |
| Pi | `pi`; type `/login`, then quit it |
| Aider | nothing: set your provider's API key, such as `OPENAI_API_KEY` |
| Grok Build | `grok login` |
| Kilo Code | `kilo auth login` |
| Kimi Code | `kimi login` |
| Mistral Vibe | `vibe`; sign in, then quit it |

## Run a request

```bash
acp run codex "Explain how memory rules are matched"
```

| Option | What it does |
|---|---|
| (none) | **Ask.** The agent can read and answer but cannot change files. This is the default. |
| `--edit` | The agent may change files. It starts in the run's own worktree; whether it can reach files outside it depends on the agent (see below). |
| `--files a,b` | The files the request is about. They decide which memory rules the agent receives. |
| `--model <name>` | Use a specific model, in the agent's own naming. |
| `--timeout <minutes>` | How long the run may take. Default: 15 for a question, 30 with `--edit`. |

Every run:

1. Checks the agent is installed and signed in, and says what to do if not.
2. Creates a Git worktree and a branch `acp/run-…`. This step does not change
   your project folder. Some agents can still reach it during the run; see
   [how each agent is limited](#how-each-agent-is-limited).
3. Gives the agent ACP's memory for those files, then your request
   (see [memory](memory.md)).
4. If the request is design work, adds the built-in design skills
   (see [design skills](design-skills.md)).
5. Lists the files the agent changed. Nothing is merged; you review the
   branch and decide.

## How each agent is limited

This table is for single runs (`acp run`). For threads, see
[Agents in sessions](#agents-in-sessions).

| Agent | Ask | Edit |
|---|---|---|
| Claude Code | `plan` permission mode | `acceptEdits`: file edits allowed, shell commands refused |
| Codex | `read-only` sandbox | `workspace-write` sandbox: the worktree, plus `$TMPDIR`, `/tmp` and any writable roots in your Codex settings |
| OpenCode | its `plan` agent | its `build` agent with `--auto` |
| Gemini CLI | `--approval-mode plan` | `--approval-mode auto_edit` |
| Qwen Code | `--approval-mode plan` | `--approval-mode auto-edit`: shell commands refused |
| Antigravity CLI | not offered: no documented read-only mode | `--mode accept-edits`: shell commands refused |
| Amp | not offered: no documented read-only mode | execute mode (`-x`), which runs its tools without asking |
| Kiro CLI | trusts only `read_file` and `grep_search` | `--trust-all-tools` |
| GitHub Copilot CLI | `--deny-tool=write`; anything needing approval is denied | `--allow-tool=write` |
| Cline CLI | not offered: plan mode is not documented to block edits | `--auto-approve true` |
| Goose | not offered: its mode is set in its own settings, not per run | `goose run -i -` in the mode you set |
| Pi | only its `read,grep,find,ls` tools | its default tools |
| Aider | `--chat-mode ask` | its default code mode, with `--no-auto-commits` |
| Grok Build | not offered, in runs or sessions | sessions only (see below) |
| Kilo Code | its `ask` agent | its `code` agent with `--auto` |
| Kimi Code | not offered: its print mode cannot be combined with plan mode | print mode (`--prompt`), which runs its tools without asking |
| Mistral Vibe | only its `read_file` and `grep` tools | `--approval-policy accept-edits`: anything else needing approval is denied |

An agent with no read-only mode runs only with `--edit`. ACP starts every run
in its own worktree and merges nothing without you, but it only chooses the
folder the agent starts in. Of the edit modes above, only Codex's sandbox limits
where the agent writes, and it still allows `$TMPDIR`, `/tmp` and any writable
roots set in your Codex settings. Agents that may run shell commands with `--edit`,
such as Amp, Kiro CLI, Cline CLI, OpenCode and Kilo Code with `--auto`, Kimi Code, Pi and Goose, can
reach files outside it. Run them only on projects where you accept that.

A single Grok Build run does not read its request from standard input, and ACP
never puts a request on the command line. `acp run` therefore does not start
it yet; sessions do.

These limits are enforced by each tool, not by ACP.

## If a run fails

- **"sign-in was refused":** the tool reported it was signed in, but its
  service rejected the saved sign-in. Sign in again with
  `acp connect <agent> --again`.
- **A model is not available on your plan or in your country:** choose
  another with `--model`. `opencode models` lists OpenCode's.
- **"was stopped after N minutes":** the run reached its time limit. The
  work it did is kept in the worktree. Give the next run longer with
  `--timeout <minutes>`.
- **No output for a long time:** some models or providers hang, and the
  time limit ends the run.
- **"MCP tool call requires approval" in Codex's output:** Codex's own
  browser or other tools need an approval that a run with nobody watching
  cannot give. Codex carries on without them.

## Clean up runs

Every run keeps its worktree and branch so you can review it.

```bash
acp runs
acp clean
acp remove <run> --force
```

`acp clean` removes only runs that changed nothing. A run that holds work
is kept until you remove it by name with `--force`.

## Your request stays private

ACP sends the request to the agent on standard input, not as a
command-line argument, so other users of the same computer cannot read it
in the process list. Aider reads a request only from an argument or a file,
so ACP writes it to a file only you can read, outside the project, and
removes it when the run ends. Pi gets a fixed sentence as its prompt and
the request on standard input, which Pi puts before that sentence.

## Agents in sessions

A session (`acp new`, or a thread in the app) returns to the same conversation
on every turn. It works with the agents below. Use `acp run` for the others.

| Agent | Started as | Ask | Edit | Tried with the real agent |
|---|---|---|---|---|
| Claude Code | `claude -p` | `plan` | `acceptEdits` | yes |
| Codex | `codex exec` | `read-only` sandbox | `workspace-write` sandbox | yes |
| OpenCode | `opencode acp` | `plan` | `build` | yes |
| Gemini CLI | `gemini --acp` | `plan` | `autoEdit` | not yet |
| Qwen Code | `qwen --acp` | not offered | `acceptEdits` | not yet |
| GitHub Copilot CLI | `copilot --acp --stdio` | not offered | the mode it starts in | not yet |
| Cline CLI | `cline --acp` | `plan` | `act` | not yet |
| Goose | `goose acp` | not offered | `approve` | not yet |
| Grok Build | `grok agent stdio` | not offered | the mode it starts in | not yet |
| Kilo Code | `kilo acp` | `ask` | `code` | yes |
| Kimi Code | `kimi acp` | `plan` | `default` | not yet |
| Mistral Vibe | `vibe-acp` | not offered | `accept-edits` | not yet |

"Not yet" means acp follows the maker's documentation and is tested with a
stand-in, but has never finished a turn with the real agent. Kilo Code was tried with a
free model from another provider set up in it, not with Kilo's own sign-in.

Except for Claude Code and Codex, ACP talks to these agents through the Agent
Client Protocol, an open standard for driving coding agents. It selects the
mode in the table before sending the request, and sends nothing if that does
not take effect.

### When an agent asks before using a tool

Nobody is there to answer while a turn runs, so ACP does, and records the
question and its answer in the thread:

| The agent asks to | ACP's answer |
|---|---|
| read or search files in the worktree | allowed, except `.env` files |
| change files in the worktree | allowed with `--edit`, except Git's own data, hook folders such as `.husky`, and agents' settings such as `.claude` or `opencode.json` |
| do anything outside the worktree, also through a link | refused |
| run a command | refused, and the thread says it was not run |
| do something it does not describe | refused |

If the agent stops at a refusal, the thread needs you, and messages queued
behind that one wait until you choose Resume. Some agents, such as OpenCode,
stop there every time.

**This limits only an agent that asks.** One that acts without asking is not
stopped by it.

What that means for OpenCode with its default settings, tried with 1.19.6:

- **Runs without asking:** commands in the worktree, such as `npm test`,
  `node` and `git status`. Some commands that only list files outside it, such
  as `ls`, also run without asking.
- **Now refused:** commands such as `cat` or `touch` on a path outside the
  worktree, writing a file outside it, and reading `.env`. Sessions allowed
  these before, because OpenCode was started with `--auto`.

**Kilo Code asks before most commands, so in a thread it cannot run tests**
with its default settings: `npm test` was refused when tried with 7.4.5.
Commands that only read, and some such as `mkdir`, `cp` and `tsc`, run without
asking.

If an agent asks before a command you want it to run, allow that command in the
agent's own settings.

In the app, the message box has a menu for the agent and one for its model.
An agent that cannot take the thread is listed with the reason and the fix.
For an agent that does not list its models, type the model's name.

## Not built yet

- Threads with several tasks, live progress in a web app, and approving
  individual actions while an agent works.
- Orchestrators that hand tasks to other agents.
- Plan usage and limits.

### Upgrading while sessions are running

Stop every older ACP server, CLI worker and agent before upgrading or sharing
one data folder with a newer build. Older executables do not enforce the new
stop and process-group ownership rules. The current build retains worker IDs
independently of session status and refuses a follow-up while that worker group
is alive, including when an older writer marks the turn finished. It cannot
recover worker IDs already erased before the upgrade, or make an older
executable honor the new rules.

If ACP says another ACP is setting up its data folder, try again in a
moment. A waiting ACP never takes over from the other one.

Windows has no process groups, so ACP checks two moments separately:

- `acp stop` runs taskkill /T /F on the worker, waits for it, and confirms
  the worker's own process ID has exited.
- When an agent returns, whether it finished or ran out of time, the worker
  lists the processes descended from itself and from the agent, including
  helpers whose parent (the agent) has already exited. It ends what is left
  with taskkill and waits for each one. The worktree stays with the session
  until a listing shows nothing left. Until then the worker keeps checking,
  as it does on macOS and Linux; `acp stop` can end it.

A helper started by a process that has itself exited, other than the agent,
is not followed: Windows keeps only each process's direct parent. On macOS
and Linux the process-group check above covers every descendant. A missing
worker ID never becomes proof of exit merely because time has elapsed.

If ACP exits after it records a turn but before it starts that turn's
worker, the next `acp sessions`, `acp stop` or `acp send` finds the starting
process gone and releases the turn as needing you. A worker records itself
before it starts the agent, so a release and a late worker cannot both win.
If that turn came from the queue, its message goes back there instead, and
the queue is paused.

### Queue messages while an agent works

In the app, just send: the message waits above the message box, where you can
edit, move or remove it. In the terminal:

```bash
acp send fix-login --queue "Now add a test for it"
```

The next message starts when the agent finishes well. If the turn fails or
you stop it, the queue pauses and says why. It also pauses when the app opens or
the computer restarts, so that nothing queued earlier starts by surprise. Stop
cancels the message being worked on, even one that was only just starting; it
stays in the thread. Press Resume, or:

```bash
acp send fix-login --resume
```

If an agent does not exit when its turn ends, the thread stays "working" and
keeps its place in the limit on how many work at once. `acp stop` frees it.
