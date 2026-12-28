# Agent Control Plane (ACP)

**All your coding agents. One memory.**

ACP is a free, open-source workspace for the coding agents you already use:
Claude Code, Codex, Gemini CLI, Antigravity, GitHub Copilot CLI, OpenCode and
more, including free or local models.
They share one memory, work in parallel in their own Git worktrees, and hand
off to each other without losing the thread. Nothing in your project changes
until you approve it.

Website: <https://henryuks129.github.io/agent-control-plane/> ·
License: [MIT](LICENSE)

## How it works

1. **Connect what you have.** Sign in to each agent in its own app or
   command. ACP delegates subscription sign-in to the agent's own tool.
   For API-key agents, prefer credentials in the process environment. If you
   use a `.env` in the current working directory, first verify that the target
   repository ignores it and does not already track it; ACP loads that file
   before starting an agent. ACP does not search parent folders for `.env`.
   `acp agents` shows which are installed and signed in, and what to fix. No
   paid plan? Use free or local models through OpenCode.
2. **Hand out the work.** Send a request to one agent with `acp run`, or
   start named sessions with `acp new` that work in the background. Planned:
   star one or two agents as orchestrators that split a goal into tasks and
   hand each to the agent best suited to it.
3. **Work runs in parallel.** Each task runs in its own Git worktree. If a
   session stops or times out, it is marked as needing you and its worktree
   is kept, so you can send a follow-up with `acp send`. If Claude's first turn
   stopped or timed out before ACP recorded its conversation ID, that follow-up
   starts a fresh conversation with earlier requests and shared project memory;
   the original conversation's full context is not restored. Planned: another agent
   takes over from the latest checkpoint, not the whole chat.
4. **You approve every change.** Each change arrives for review with a
   report: a secret scan, whether it applies cleanly to your project, and
   the files it touches. Tool results are evidence; AI comments are marked
   as opinion.

## What makes ACP different

- **One memory for every agent, owned by you.** Project memory lives in your
  repository as plain files, in layers. The narrower layer wins.

  | Layer | Holds | Where |
  |---|---|---|
  | You | Preferences for every project | ACP's own storage |
  | Project | Goals, rules, decisions | `.acp/knowledge.md` |
  | Folder rules | "In `src/api`, always…" | `.acp/rules/*.md`, matched by path |
  | Task | Checkpoints and `handoff.md` | `.acp/local/` (not committed) |

  ACP also writes a short summary into the `AGENTS.md` and `CLAUDE.md` files
  your agents already read, without touching your own text in them.
- **A guard against repeated mistakes.** When a fix is approved as a rule,
  ACP shows it to the next agent that works on the same files, before it
  starts.
- **Design skills built in.** Front-end tasks get high-end design skills
  attached automatically; nobody has to call a skill by name.
- **Evidence-first review.** Every change passes the same checks, whichever
  model wrote it, and merges one at a time.

## Run acp

acp has three faces that share one server: the **web app** in your browser,
the **desktop app**, and the **`acp` command**. Install once, then use
whichever you like.

You need Git and Node.js 22.15 or newer on the 22.x line, or 23.10 and newer.

### Install

```bash
git clone https://github.com/henryuks129/agent-control-plane.git
cd agent-control-plane
npm install
npm run build   # builds the server, the command and the web app
npm link        # once: makes the `acp` command available everywhere
```

Without `npm link`, run the command by its full path from the project you
are working on, for example
`node /path/to/agent-control-plane/dist/src/cli/main.js <word>`, instead of
`acp <word>`. acp treats the folder you run it from as the project.

### The web app

From the project you want to work on:

```bash
acp start
```

acp prints the address it listens on, `http://127.0.0.1:4317` unless you
change it. Open it in your browser. A browser run by your own user account connects automatically. Where acp cannot show that (Windows for now, or Docker), click the link `acp start` prints (in Docker, `docker compose logs acp` shows it); it works once. `acp open` gives a new one. Public and proxied instances open a read-only sample workspace without access to the host’s agents. `acp doctor` shows the settings in use, such as the data folder
and host.

To run it in Docker instead, see [docs/guides/docker.md](docs/guides/docker.md):

```bash
docker compose up -d
# open http://127.0.0.1:4317
```

### The desktop app

The desktop app is the same web app in its own window, with acp's server
running inside it. It lives in `desktop/`; its installers are unsigned for
now. Run it from the repository root after the install steps above:

```bash
(cd desktop && npm ci && npm start)
```

It asks for a project folder the first time, and uses the agents installed
and signed in on your computer. On Ubuntu 24.04 and later it can exit at
start-up, because Chromium's sandbox needs a permission Ubuntu restricts;
[desktop/README.md](desktop/README.md#ubuntu-2404-and-later) gives the
options. That file also explains how to build and check the installers for
each operating system.

### The `acp` command

Everyday commands are one word after `acp`; `acp help` lists them all.

| Command | What it does |
|---|---|
| `acp agents` | Each agent: installed, signed in, its models, what to fix |
| `acp connect <agent> [--again]` | Open the agent's own sign-in and check its connection |
| `acp run [agent] [--edit] "<request>"` | Run a request in its own worktree, on a model sized to it (`--size S\|M\|L`, `--why`). Without `--edit` the agent only answers; with it, it may edit files in that worktree. Agents with no read-only mode (Antigravity CLI, Amp, Cline CLI, Goose) need `--edit`. acp cannot start Grok Build yet, with or without it |
| `acp new <agent> [--edit] "<request>"` | Start a named session that works in the background. Sessions work with Claude, Codex and OpenCode; for other agents use `acp run` |
| `acp sessions` / `acp send` / `acp follow` / `acp stop` | List sessions, send a follow-up (in the same agent conversation once acp has recorded it; otherwise in a new one given the earlier requests; `--queue` lets it wait while the agent works, `--resume` starts a paused queue again), stream a session's output, stop one (its worktree is kept) |
| `acp usage` | How much of each agent's plan is left |
| `acp runs` / `acp clean` / `acp remove` | Runs still on this computer; remove ones that changed nothing, or one by name |
| `acp init` / `acp memory <files>` / `acp sync` | Start project memory, see what an agent would be told, copy the summary into `AGENTS.md` and `CLAUDE.md` |
| `acp proposals` / `acp accept <name>` | Rules agents have proposed, and accepting one |
| `acp import` / `acp import <name> --yes` | List the skills, commands and MCP servers your other agents have; import the ones you name |
| `acp skills` / `acp check <files>` | Design skills a request would get; look for design mistakes |
| `acp start` / `acp open` / `acp mcp` / `acp doctor` | Start ACP and print its URL, open it in your browser, run it as an MCP server, show settings |

In the app, typing `/` in the message box opens a menu of these words and
your agents' skills and commands. Picking one only adds it to your message
for the agent; the app does not run it as an `acp` command. Use the terminal
for that.

### Settings

Settings are optional. Set them in your shell before starting acp. A
`.env` in the folder you start acp from may set only `ACP_UI_PORT`,
`ACP_SESSION_LIMIT`, `ACP_OLLAMA_URL` and `ACP_LMSTUDIO_URL`, since that
folder may be someone else's repository; acp names any other acp setting,
program setting or key it ignored there. Keys saved with `acp keys add` are
still read from it. The Docker guide lists the settings. Verify that your `.env` is ignored and
untracked before putting credentials in it.

### Coming from the old task engine

Earlier versions had a two-word task engine (`acp task`, `acp patch`,
`acp upgrade` and others). It is removed, and the web app and sessions do
not pick up its tasks. If you have unfinished engine tasks, finish them on
the version you have before you upgrade, or keep that version's build, its
`.data/` folder and its worktrees so you can go back to them. Upgrading
leaves the old task records in `.data/acp.sqlite`; the
[threat model](docs/security/threat-model.md) says how to remove them
safely.

## Guides

- [Agents](docs/guides/agents.md): connecting each agent and what it can do
- [Free models](docs/guides/free-models.md): free or local models through OpenCode
- [Memory](docs/guides/memory.md): the memory layers and how agents read them
- [Import](docs/guides/import.md): bringing in skills and MCP servers from your other agents
- [MCP](docs/guides/mcp.md): running acp as an MCP server for another agent
- [Design skills](docs/guides/design-skills.md): the built-in design skills
- [Docker](docs/guides/docker.md): running acp in Docker, and every setting

## More

- Decisions and their reasons are in [docs/decisions](docs/decisions);
  ADR-0008 holds the build order.
- To help, read [CONTRIBUTING.md](CONTRIBUTING.md).
