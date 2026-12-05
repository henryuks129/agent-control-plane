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

> **Status: in development.** Working today, from the command line, on macOS,
> Linux and Windows: shared memory, 13 agents found and run in their own
> worktrees, named sessions running in parallel, each agent's plan usage,
> requests sent to a model sized to the task, skills and MCP servers imported
> from your other agents, built-in design skills, and an MCP server. The local
> dashboard and patch review run in Docker. The web and desktop apps are in
> review. See [Roadmap](#roadmap).

## How it works

1. **Connect what you have.** Sign in to each agent in its own app or
   command. ACP starts them for you and never sees your password or tokens.
   `acp agents` shows which are installed and signed in, and what to fix. No
   paid plan? Use free or local models through OpenCode.
2. **Pick an orchestrator.** Star one or two agents. They split your goal
   into tasks and hand each to the agent best suited to it.
3. **Work runs in parallel.** Each task runs in its own Git worktree. If an
   agent stops or its plan runs low, another picks up from the latest
   checkpoint, not the whole chat.
4. **You approve every change.** Each change is tested and scanned and
   arrives with a report. Tool results are evidence; AI comments are marked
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

## Roadmap

| # | Milestone | Status |
|---|---|---|
| 1 | Memory core: layers, folder rules, mistake guard, `AGENTS.md` summary | Works |
| 2 | ACP's MCP server, so any agent can read the memory, propose rules and leave checkpoints | Works |
| 3 | Agent runtime: 13 agents in worktrees, parallel sessions, plan usage, task-size routing, import | Works |
| 4 | Web app | In review |
| 5 | Terminal (`acp` command) | One-word commands work; full terminal app planned |
| 6 | Desktop app for macOS, Windows and Linux | In review |
| 7 | Forks, side chats, visual replies, screen captures as evidence | Planned |
| 8 | Remote access and phone | Later |

Decisions and their reasons are in [docs/decisions](docs/decisions). To help,
read [CONTRIBUTING.md](CONTRIBUTING.md).

## Quick start

With Docker (step by step in [docs/guides/docker.md](docs/guides/docker.md)):

```bash
git clone https://github.com/henryuks129/agent-control-plane.git
cd agent-control-plane
docker compose up -d
# open http://127.0.0.1:4317
```

From source (Node.js 22.5 or newer):

```bash
npm install
npm run build
npm link        # once: makes the `acp` command available everywhere
acp doctor
acp start
```

Everyday commands are one word after `acp`. `acp help` lists them all. In
the app's message box, type `/` and the same word. Without `npm link`,
`node dist/src/cli/main.js doctor` does the same.

| Command | What it does |
|---|---|
| `acp agents` | Each agent: installed, signed in, its models, what to fix |
| `acp run [agent] "<request>"` | Run a request in its own worktree, on a model sized to it (`--size S\|M\|L`, `--why`) |
| `acp new <agent> "<request>"` | Start a named session that works in the background |
| `acp sessions` / `acp send` / `acp stop` | List sessions, send a follow-up in the same conversation, stop one (its worktree is kept) |
| `acp usage` | How much of each agent's plan is left |
| `acp runs` / `acp clean` / `acp remove` | Runs still on this computer; remove ones that changed nothing, or one by name |
| `acp init` / `acp memory <files>` / `acp sync` | Start project memory, see what an agent would be told, copy the summary into `AGENTS.md` and `CLAUDE.md` |
| `acp proposals` / `acp accept <name>` | Rules agents have proposed, and accepting one |
| `acp import` | Bring in skills, commands and MCP servers from your other agents |
| `acp skills` / `acp check <files>` | Design skills a request would get; look for design mistakes |
| `acp start` / `acp mcp` / `acp doctor` | Open ACP in the browser, run it as an MCP server, show settings |

Guides: [agents](docs/guides/agents.md), [free models](docs/guides/free-models.md),
[memory](docs/guides/memory.md), [import](docs/guides/import.md),
[MCP](docs/guides/mcp.md), [design skills](docs/guides/design-skills.md),
[Docker](docs/guides/docker.md).

Settings are optional and go in a `.env` file you create; the Docker guide
lists them. `.env` is never committed.

## Older task engine

ACP began as a task engine with two-word commands (`acp task …`,
`acp patch …`). It still works and is described below. Its groups: task,
project, patch, review, upgrade, learning, model, media, worktree.

### Capabilities (v0.3–v0.5)

- dependency-graph task planning
- sequential, parallel and bounded swarm execution
- configurable low / medium / high / maximum effort budgets
- task/node token, request, duration and agent caps
- task-scoped context routing and compact checkpoints
- configurable model routing and retry/failover
- per-model + global concurrency control
- Git worktree isolation and patch artifacts
- deterministic tests/typecheck + optional Fallow review
- LLM review with structured findings
- recursive evidence-backed learning loop with bounded upgrade iterations; candidates never become canonical silently
- SQLite state + local artifact store
- governed design library with anti-AI-slop rules
- local operational UI

### Cost

ACP itself has no subscription requirement. NVIDIA/API usage and optional external tools are separate costs/limits.

### Command line

```bash
acp task create tasks/TASK-0001.json
acp task plan TASK-0001
```

The initial implementation deliberately uses Node built-ins for storage and the UI so ACP has no required runtime framework subscription or hosted service.

### Recursive learning and upgrade loop

ACP treats learning as a bounded feedback system:

```text
run → evidence → findings → lessons → candidate upgrade
  ↑                                      │
  └──── approved → applied → validated ──┘
```

A candidate upgrade is never promoted automatically. Use the CLI to inspect and gate an iteration:

```bash
acp learning propose-upgrade TASK-0001 1
acp upgrade list candidate
acp upgrade approve <UPGRADE-ID>
acp upgrade apply <UPGRADE-ID>
# make the bounded product/code change, then run deterministic + AI review
acp upgrade validate <UPGRADE-ID>
```

This is intentionally recursive but not unrestricted self-modification. ACP may generate the next improvement candidate from evidence, while safety boundaries, secret handling, and approval policy remain human-controlled.

### v0.4 patch gate

Builder output is stored as a patch artifact. ACP will not apply it automatically: validate it against the task scope and current worktree, inspect it, then approve and apply it explicitly.

```bash
acp patch list <TASK-ID>
acp patch validate <TASK-ID> <PATCH-ARTIFACT-ID>
acp patch show <TASK-ID> <PATCH-ARTIFACT-ID>
acp patch approve <TASK-ID> <PATCH-ARTIFACT-ID>
acp patch apply <TASK-ID> <PATCH-ARTIFACT-ID>
```

### v0.5 local project onboarding

Register an existing local Git checkout without cloning it, changing its remote, or storing its secrets:

```bash
acp project onboard /absolute/path/to/repository
acp project list
acp project show PROJECT-ID
```

Project settings are stored separately from `.env` and reject secret-looking fields. Use a JSON file containing only routing, budget, timeout and non-secret profile overrides:

```bash
acp project settings PROJECT-ID
acp project settings set PROJECT-ID settings.json
```

To use those settings for a task, add its registered `projectId` to the task JSON. Project-specific profiles, role preferences, budgets and timeouts are resolved for that run; API keys remain in `.env`.

Read-only task history is available through `acp history show TASK-0002`; use `acp artifact preview TASK-0002 ARTIFACT-ID` to preview a stored text artifact safely.

Use `acp task graph TASK-0002` for the validated, read-only dependency graph behind the dashboard view.

### v0.4 graph and test gate

Custom task graphs are checked for duplicate IDs, missing dependencies, self-dependencies and cycles before execution. The `test` node is a dedicated deterministic worker: it runs typecheck, build and tests, then saves command evidence as an artifact. The reviewer graph node only opens the review gate; ACP performs its authoritative deterministic and optional LLM review once after the graph completes.

The local dashboard exposes the same human patch gate. Start it with `acp start`, choose a task, validate a patch, inspect the result, approve it, and only then use Apply. Apply always revalidates the patch against the worktree.

External review is optional. Set `CODERABBIT_ENABLED=true` and set `CODERABBIT_COMMAND` to the complete command you want ACP to run; then use `acp review external <TASK-ID>`. ACP stores its evidence and does not enable or contact an external review service by default.


### v0.3.1 recursive learning release

v0.3.1 adds the first concrete upgrade-iteration engine. Review evidence is clustered into bounded candidate upgrades, linked through parent IDs, and moved through an explicit lifecycle: candidate → approved → applied → validated (or rejected/rolled back). The loop is deliberately evidence-backed and approval-gated.
