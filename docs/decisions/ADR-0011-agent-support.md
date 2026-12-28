# ADR-0011 — Conversations with every agent, through one adapter

**Status:** Proposed
**Deciders:** henryuks (maintainer)

"ACP" in this repository means Agent Control Plane. The Agent Client Protocol
is a separate open standard, written out in full or called "the protocol" here.

## Context

The registry knows 14 agents, and all but Grok Build can do a one-off
`acp run`. A session (ADR-0009) can hold a conversation with three: Claude
Code, Codex and OpenCode. Those three are a hard-coded list, and how each
resumes and reports is an `if` branch. Provider choice should be configuration
(AGENTS.md rule 10), so adding an agent should mean adding a definition.

ADR-0007 planned to reach more agents through the Agent Client Protocol:
JSON-RPC, one message per line, over the agent's standard input and output.
The client starts the agent, agrees on a version (`initialize`), opens a
conversation (`session/new`) or returns to one (`session/resume` or
`session/load`), sends a request (`session/prompt`), and reads progress
(`session/update`) until the turn ends.

## What each agent supports

How sure each row is:

- **Handshake**: started on the maintainer's Mac; it answered `initialize` and
  `session/new`. No request was sent.
- **Probe**: the protocol's public registry starts each agent and publishes
  what it answered. Its report lists the version and capabilities.
- **Docs**: the maker's own documentation or source.

### Agents that speak the protocol

"Return" is how a later turn reaches the same conversation. "Ask mode" is the
mode documented as making no changes; without one, acp offers edit only.

| Agent | Start | Return | Ask mode | Edit mode | Signed in? | Evidence |
|---|---|---|---|---|---|---|
| OpenCode | `opencode acp` | resume, load | `plan` | `build` | `opencode auth list`; free models need none | Real conversations, asks and edits |
| Kilo Code (new) | `kilo acp` | resume, load | `ask` | `code` | `kilo auth list`, which still lists an expired sign-in | Real conversations, asks and edits, on a free model of a provider set up in it. Kilo's own sign-in on this computer had expired |
| Gemini CLI | `gemini --acp` | load | `plan`, when enabled | `autoEdit` | no command; `session/new` refuses | Probe, docs |
| Qwen Code | `qwen --acp` | resume, load | none over the protocol: its source offers no `plan` there | `acceptEdits` | no command; `session/new` refuses | Probe, source |
| Kimi Code (new) | `kimi acp` | resume, load | `plan`: "Read-only planning; no tool execution" | `default`, which asks | no command found; `session/new` refuses | Probe, docs, source |
| Mistral Vibe (new) | `vibe-acp` | resume, load | none | `accept-edits` | no command found | Probe, docs, source |
| Cline | `cline --acp` | load | `plan` | `act` | no command found | Probe, docs |
| Goose | `goose acp` | load | none | `approve`, which asks before every tool | no command found | Probe, docs, source |
| GitHub Copilot CLI | `copilot --acp --stdio` | load | not confirmed over the protocol | its own default, which asks | no command | Probe, docs (public preview) |
| Kiro CLI | `kiro-cli acp` | load in docs; the probe saw no capability | not documented | not documented | `kiro-cli whoami` | Docs and probe disagree |
| Antigravity CLI | `agy acp` | resume, load | `plan`, not promised | `accept-edits` (ID not confirmed) | `agy login --status` | Probe, docs |
| Grok Build | `grok agent stdio` | resume, load | `ask` exists, but is not documented as read-only | its own default, which asks | no command found | Probe, docs, source |
| Factory Droid (new) | `droid exec --output-format acp-daemon` (registry), `acp` (its help) | resume, load | read-only is the default of `droid exec`; not confirmed over the protocol | `--auto low` | no command; `/login` inside it | Probe, docs |

For every agent in this table:

- **Progress** is `session/update`: message pieces, tool calls and plans.
- **Approval** is a `session/request_permission` request that the client answers.
- **Models** come from the `model` option returned by `session/new`, where the
  agent offers one, and are chosen with `session/set_config_option`. Seen for
  OpenCode and Kilo Code; documented for Kimi Code, Cline, Kiro CLI and Grok
  Build; to be read from the answer for the rest.
- **Stop** is `session/cancel`; the turn then ends with `cancelled`.
- **Not signed in** is error `-32000`, or the agent's own status command.

### Agents with their own resumable output

| Agent | First turn | Later turns | Notes |
|---|---|---|---|
| Claude Code | `claude -p --output-format stream-json --session-id <id>` | `--resume <id>` | Works today. Reaches the protocol only through a separate adapter program |
| Codex | `codex exec --json -` | `codex exec resume --json <id> -` | Works today. Same |
| Pi | `pi --mode json` or `--mode rpc` | `--session <id>` | Documented, but whether JSON mode reads the request from standard input is not. Off until that is confirmed. Its protocol adapter is a separate program |

### One-off runs only

| Agent | Why |
|---|---|
| Amp | `amp -x --stream-json` exists, but returning to a conversation by ID without a terminal was not found in its docs. A community program adds the protocol |
| Aider | Reads its request from a file and documents no conversation ID |

### Names

The Cursor CLI's documentation now redirects permanently to Grok Build's, so
the registry keeps "Grok Build, formerly Cursor CLI". The protocol's registry
still lists `cursor-agent acp` separately. Without documentation from its
maker, acp does not add that program.

## Decision

### 1. One adapter interface

Each agent that can hold a conversation has one definition: how it starts, its
ask and edit modes, and whether it has been tried here. Two adapters read it:

- **protocol**: the client below, for every agent in the first table;
- **lines**: a process per turn that prints JSON, for Claude Code and Codex.

`SESSION_AGENTS` becomes "the agents with a definition". The worker, the store
and the event log do not change: an adapter gives the worker the same events
(message, action, error) and result it reads now.

### 2. A process per turn, as today

The worker starts the agent, returns to the conversation, sends one request
and closes it. Nothing has to survive a restart of the server or the computer:
the conversation ID is in the database, and the agent keeps the conversation.
The cost is the agent's start on every turn, about 14 seconds for OpenCode and
20 for Kilo Code in the handshakes here. `acp stop` ends the worker and the
agent together, as today; `session/cancel` is sent when a turn runs out of
time or breaks its limits.

`session/resume` is used where offered, since it does not replay the history;
`session/load` otherwise, with the replay ignored. An agent offering neither
gets no follow-up: the turn says so, and never starts a new conversation as if
it were the old one.

### 3. Permission limits stay as they are

- **Ask** is offered only with a mode the maker documents as read-only. The
  client selects it and checks that it took effect before sending the request;
  if it cannot, the turn ends without one. It refuses every approval except
  reading and searching. If the agent leaves the mode, the turn is stopped.
- **Edit** selects the agent's documented edit mode. An agent documented to ask
  before it acts may stay in its own default mode instead. acp then approves
  changes to files inside the session's worktree, and refuses commands and
  anything outside it, as Claude Code's edit mode does now.
- **These rules answer an agent that asks. They do not limit one that acts
  without asking**, which is up to the agent and the person's settings for it.
- The client offers no file or terminal access of its own, and never picks an
  "always allow" answer.
- A request is judged by what it would do, not by its title or the kind it
  claims: a command inside an "edit" is a command. One that names no path, or
  is of a kind acp does not know, is refused.
- "Inside the worktree" means the real path, with links followed even when what
  they point at does not exist yet. A `..` after a link is read both ways an
  agent could, and both must be inside. Git's own data, hook folders, agents'
  settings files, and reading `.env` files are refused inside it as well.
- Every request goes to one decision function, `Decide` in
  `src/sessions/protocol/permission.ts`. Its default answers from these rules,
  since nobody is there to ask while a turn runs in the background. Permission
  modes and answering in the app replace that function and nothing else.
- Each question and answer is recorded in the thread, without a command's
  arguments. A refused command says that it was not run.
- A turn that ends on a refusal is not done, whatever the agent reports: some
  end their turn there. It needs the person, and messages queued behind it
  wait. A turn that goes on after a refusal ends as it would have.
- Once a turn is being stopped, nothing more is approved, however long the
  agent takes to stop.

### 4. Nothing an agent sends is trusted

A line has a size limit. Lines that are not valid messages are counted, not
stored. An agent that exits, stalls past the turn's limit or floods its output
ends the turn as `needs you`, with the reason. So does a turn that ends
normally with nothing said or done: some agents hide a failed model that way.
Requests go only through standard input. Only a tool's kind and a path inside the worktree reach the
event log: titles, commands and arguments can carry secrets. So can an
agent's error messages: the thread says only what kind of error it was.

### 5. "Not yet tried"

An agent that has never completed a real turn on the maintainer's computer is
labelled "not yet tried" in the app and the docs. The label goes when one has.

## Order

1. This plan.
2. The adapter interface and the protocol client, tested against a fake agent
   and proven with OpenCode in a real two-turn conversation.
3. Each agent that qualifies: Kilo Code, Gemini CLI, Qwen Code, Kimi Code,
   Mistral Vibe, Cline, Goose, GitHub Copilot CLI and Grok Build. All start as
   "not yet tried", except Kilo Code, which has been. Kiro CLI, Antigravity CLI, Factory Droid and Pi stay off
   until what is marked unconfirmed above is confirmed.
4. The web app: choosing any ready agent and model, with the reason and the
   fix when one cannot be used.

## What a person would install to try the rest

Gemini CLI, Qwen Code, Kimi Code, Mistral Vibe, Cline, Goose, GitHub Copilot
CLI, Kiro CLI, Antigravity CLI, Grok Build, Factory Droid and Pi. Each needs its
own sign-in or key. acp installs none of them and signs in to none.

## Consequences

- One client covers most agents, and a new one is a definition and a test.
- The protocol changes. The client asks for version 1, which nearly every
  probed agent answers, and refuses any other.
- Mode IDs belong to each maker and can change. Checking the mode before the
  request turns such a change into a clear refusal, not extra power.
- A separate finding: Grok Build documents `--prompt-file`, so a one-off run
  could use the private request file Aider uses. Its `cannotRun` can go.

## Sources

- Protocol: <https://agentclientprotocol.com>; agent registry and probe report:
  <https://github.com/agentclientprotocol/registry>
- Kilo Code: <https://github.com/Kilo-Org/kilocode>
- Gemini CLI: `docs/cli/acp-mode.md` in <https://github.com/google-gemini/gemini-cli>
- Qwen Code: `docs/users/features/approval-mode.md` in <https://github.com/QwenLM/qwen-code>
- Kimi Code: `docs/en/reference/kimi-acp.md` in <https://github.com/MoonshotAI/kimi-code>
- Mistral Vibe: `docs/acp-setup.md` in <https://github.com/mistralai/mistral-vibe>
- Cline: `docs/usage/acp.mdx` in <https://github.com/cline/cline>
- Goose: `goose-cli-commands.md`, `goose-permissions.md` in <https://github.com/aaif-goose/goose>
- GitHub Copilot CLI: `acp-server.md` in <https://github.com/github/docs>
- Kiro CLI: <https://kiro.dev/docs/cli/acp/>
- Antigravity CLI: <https://antigravity.google/docs/cli/headless>, <https://antigravity.google/docs/ide/extensions/acp/>
- Grok Build: `15-agent-mode.md` in <https://github.com/xai-org/grok-build>
- Factory Droid: <https://docs.factory.com/cli/droid-exec/overview>
- Pi: `packages/coding-agent/docs/cli.md` in <https://github.com/earendil-works/pi>
- Amp: <https://ampcode.com/docs/cli/execute-mode>
