# ACP's MCP server

MCP (Model Context Protocol) is how coding agents call outside tools. ACP's
server gives any agent that speaks it the project's shared memory, whether
ACP started the agent or you did in a terminal. The reasons are in ADR-0008
§9e and §9n.

## Agents that acp starts

Claude Code and Codex threads that acp starts get acp's server for that run,
with nothing to set up. acp starts the server from the files it runs from,
so this works in the desktop app too, where there is no `acp` command.
Nothing is written to your agent's own settings: Claude Code gets it through
`--mcp-config`, Codex through `-c` settings for that run.

- The server works on the project, not on the thread's worktree: rules it
  proposes appear in `acp proposals`, and checkpoints are there for other
  threads. It sets up nothing in the worktree.
- A thread that only asks gets the server read-only: it can read memory and
  checkpoints, but is offered no tool that proposes a rule or writes a
  checkpoint.
- If you already added acp to that agent yourself (named `acp`, or started
  as `acp mcp` under any name), acp leaves your setup as it is and adds no
  second one. Only your own settings count (`~/.claude.json`, Codex's
  `config.toml`): a project's `.mcp.json` or `.codex/config.toml` comes with
  the repository, so it neither stops acp's server nor is approved as it.
  acp's server gets a new name each run, such as `acp_1f2e3d4c`, for that
  reason. A name kept per thread would let an agent learn it and switch the
  server off in the worktree's own settings, so it changes even though an
  agent may then reuse less of its prompt cache on a follow-up.
- A project can still turn MCP servers off for Claude Code in its own
  `.claude/settings.json` (for example `permissions.deny` with `mcp__*`, or
  an empty `allowedMcpServers`). acp's server is then off too; that is the
  project's choice, and acp does not override it.
- If acp's server fails to start, the thread runs without it. Codex waits
  for it at most 10 seconds, and for any one tool call at most 30. Claude
  Code uses its own limits for this.
- In the Windows desktop app acp attaches nothing yet: the app cannot pass
  a server's input and output there. Add the server yourself, as below
  (with Node and `npm link`). acp started from a terminal on Windows does
  attach it.
- Other agents, such as OpenCode, get nothing yet: acp has not found a way
  to give them a server for one run without changing their settings files.
  Add the server yourself, as below.

## Add it to an agent you start yourself

```bash
acp mcp
```

It reads requests on standard input and answers on standard output, so you
do not run it yourself: you tell your agent to. Run these from your project
folder (they need the `acp` command, which `npm link` in ACP's folder sets up):

| Agent | Command |
|---|---|
| Claude Code | `claude mcp add acp -- acp mcp` |
| Codex | `codex mcp add acp -- acp mcp` |

The server works on the folder the agent is started in. `acp mcp
--read-only` offers only the tools that read.

## What an agent can do

| Tool | What it does |
|---|---|
| `memory_get` | Reads the memory for the files and request at hand: your preferences, project rules, and the rules for those files, including past mistakes |
| `memory_search` | Finds a word or phrase in memory, with the file and line |
| `memory_propose_rule` | Suggests a rule. It is saved for you to review and does not apply until you accept it |
| `checkpoint_write` | Saves where a task stands (done, next, notes) so another agent can continue |
| `checkpoint_read` | Reads the latest checkpoint for a task |

## What an agent cannot do

- Change `.acp/knowledge.md` or `.acp/rules/`. Those change only when you
  accept a proposal:

  ```bash
  acp proposals
  acp accept <name>
  ```

- Save anything that looks like a key, password or token. The write is
  refused and the agent is told why.
- Save a checkpoint over 4 KB. Checkpoints are meant to be short.

Proposals and checkpoints live in `.acp/local/`, which Git ignores.

## Not built yet

- Attaching the server to other agents' threads, to `acp run`, and in the
  Windows desktop app.
- Handing a task to another agent, project activity, and the design library
  as tools.
- OpenCode setup has not been tried; it reads MCP servers from its own
  config file.
