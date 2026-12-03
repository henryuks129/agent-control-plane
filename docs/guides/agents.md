# Connect and run your agents

ACP uses the coding agents already on your computer: Claude Code, Codex,
OpenCode, Antigravity CLI, Gemini CLI, Qwen Code, Amp and Grok Build (formerly
Cursor CLI). You sign in to each one in its maker's own tool. If a tool is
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

Gemini CLI, Qwen Code, Antigravity CLI, Amp and Grok Build have no command
that reports sign-in, so ACP shows it as "not checked". If a run is refused
for sign-in, ACP says so.

## Sign in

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
| Grok Build | `grok login` |

## Run a request

```bash
acp run codex "Explain how memory rules are matched"
```

| Option | What it does |
|---|---|
| (none) | **Ask.** The agent can read and answer but cannot change files. This is the default. |
| `--edit` | The agent may change files, only inside the run's own worktree. |
| `--files a,b` | The files the request is about. They decide which memory rules the agent receives. |
| `--model <name>` | Use a specific model, in the agent's own naming. |
| `--timeout <minutes>` | How long the run may take. Default: 15 for a question, 30 with `--edit`. |

Every run:

1. Checks the agent is installed and signed in, and says what to do if not.
2. Creates a Git worktree and a branch `acp/run-…`. Your project folder is
   never touched.
3. Gives the agent ACP's memory for those files, then your request
   (see [memory](memory.md)).
4. If the request is design work, adds the built-in design skills
   (see [design skills](design-skills.md)).
5. Lists the files the agent changed. Nothing is merged; you review the
   branch and decide.

## How each agent is limited

| Agent | Ask | Edit |
|---|---|---|
| Claude Code | `plan` permission mode | `acceptEdits`: file edits allowed, shell commands refused |
| Codex | `read-only` sandbox | `workspace-write` sandbox, confined to the worktree |
| OpenCode | its `plan` agent | its `build` agent with `--auto` |
| Gemini CLI | `--approval-mode plan` | `--approval-mode auto_edit` |
| Qwen Code | `--approval-mode plan` | `--approval-mode auto-edit`: shell commands refused |
| Antigravity CLI | not offered: no documented read-only mode | `--mode accept-edits`: shell commands refused |
| Amp | not offered: no documented read-only mode | execute mode (`-x`), which runs its tools without asking |
| Grok Build | not started yet (see below) | not started yet |

An agent with no read-only mode runs only with `--edit`. It still works in its
own worktree, and nothing is merged without you.

Grok Build's documentation shows the request only as a command-line
argument. ACP never puts a request there, so it finds Grok Build and opens its
sign-in, but does not start it until it is confirmed to read standard input.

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
in the process list.

## Not built yet

- Threads with several tasks, live progress in a web app, and approving
  individual actions while an agent works.
- Orchestrators that hand tasks to other agents.
- Plan usage and limits.
