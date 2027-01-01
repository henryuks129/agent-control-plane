# acp documentation

Start here. Every page in `docs/` is listed below with one line on what it is for.

## Use acp

- [Run acp yourself](guides/run-acp.md): from nothing to a working thread, in the desktop app, the web app or the terminal
- [Connect your agents](guides/agents.md): sign in to each agent, and what each one can do
- [Free models](guides/free-models.md): free or local models through OpenCode
- [Project memory](guides/memory.md): the memory layers, and how agents read them
- [Import](guides/import.md): bring in skills and MCP servers from your other agents
- [MCP server](guides/mcp.md): run acp as an MCP server for another agent
- [Design skills](guides/design-skills.md): the built-in design skills
- [Docker](guides/docker.md): run acp in Docker, and every setting
- [The desktop app](guides/desktop.md): which installer to download, and opening it the first time
- [Desktop app, for developers](../desktop/README.md): build and check the installers

## Decisions (ADRs)

Each decision and the reasons for it. "Proposed" means agreed in direction, but some of it is not built yet. [What is built](architecture/adr-status.md) checks each ADR against the code.

| ADR | What was decided | Status |
|---|---|---|
| [0001](decisions/ADR-0001-local-first.md) | acp runs on your own computer first; hosting comes later | Accepted |
| [0002](decisions/ADR-0002-context-on-demand.md) | An agent gets its task first, then only the context it asks for, never the whole project | Accepted |
| [0003](decisions/ADR-0003-provider-agnostic.md) | No model provider is built into acp's logic; providers and models are settings | Accepted |
| [0004](decisions/ADR-0004-review-evidence-first.md) | Tests and checks run before any model reviews a change; the model reads their evidence | Accepted |
| [0005](decisions/ADR-0005-design-library-governance.md) | Agents may suggest design patterns; a person approves them before they become the standard | Accepted |
| [0006](decisions/ADR-0006-model-registry-health-and-routing.md) | Work goes to a model by role, capability and effort, and only to models that are healthy | No status given |
| [0007](decisions/ADR-0007-shared-memory-and-tiered-orchestration.md) | acp keeps one memory that all your agents share; optional orchestrators hand out work | Proposed |
| [0008](decisions/ADR-0008-repository-ci-previews-and-distribution.md) | How the repository, checks, previews and downloads work; holds the build order | Accepted (direction) |
| [0009](decisions/ADR-0009-sessions.md) | Several agent conversations (threads) per project, each in its own worktree, in parallel | Proposed |
| [0010](decisions/ADR-0010-desktop-app.md) | The desktop app is the same web app in an Electron window, with acp's server inside it | Proposed |

## Security

- [Threat model](security/threat-model.md): what acp protects, against what, and what it does not cover

## Contributing

- [CONTRIBUTING.md](../CONTRIBUTING.md): how changes are made and checked
- [CI setup](guides/ci-setup.md): the checks and container setup, step by step
- [Naming](product/naming.md): why the name is ACP, and the options kept in case of a rename
- [Open decisions](product/open-decisions.md): what is not decided yet, shown as placeholders in the designs

## Proposals

For discussion only. Nothing in them is decided or built.

- [Learning loop](proposals/learning-loop.md): how mistakes become rules
- [Notes sources](proposals/notes-sources.md): connecting an Obsidian vault and other notes
- [Second brain](proposals/second-brain.md): a personal knowledge store in acp
- [Shared browser](proposals/shared-browser.md): one browser that all agents share

## Archive

[archive/](archive/): earlier specs, protocols and release plans, kept only as a record. They describe the old task engine and past releases, not acp as it is today.
