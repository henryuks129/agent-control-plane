# ADR status: what is built, what is not

An audit of every decision in `docs/decisions/ADR-0001` to `ADR-0008`
against the code on `dev` at commit `0edb9e3`. Rows marked *Built after
the audit* were updated when the release in pull request #33 shipped them;
the rest still describe `0edb9e3`.

How to read this page:

- **Evidence** is a file and line, or a test name, that anyone can open and
  check. It is listed under "Evidence".
- **Judgment** is the auditor's reading of that evidence: whether it is
  enough, what is missing, what conflicts. It is marked _Judgment_.
- Status values: **Built**, **Partly built**, **Not built**,
  **Superseded** (a later decision replaced it) and **Conflicts** (the code
  or a later decision says something different and nobody has decided which
  wins). Conflicts are listed as questions in the last section, not decided
  here.
- Decisions that are UI or visual design are marked **(UI)**. They wait for
  Henry to agree the design.

## Summary

| ADR | Topic | Status |
|---|---|---|
| 0001 | Local-first | Built |
| 0002 | Context on demand | Built for both engines; access is not restricted |
| 0003 | Provider-agnostic routing | Partly built: the task engine is wired to one API client |
| 0004 | Evidence-first review | Built in the task engine; `acp run` has only the design check |
| 0005 | Governed design library | Built as a folder convention and code-owner review; no promote step |
| 0006 | Model registry, health, routing | Partly built; defaults differ from the ADR, effort does not affect routing |
| 0007 | Shared memory, Agent Exchange, orchestrators | Memory partly built; exchange, orchestrators, tracing, sandbox not built |
| 0008 | Repository, CI, distribution, product decisions | CI, Docker, branch flow and memory core built; clients, desktop, website downloads, reporting not built |

The biggest finding is structural, not per-ADR: **there are two engines in
the code, and they do not share a path.**

1. **The task engine** (`acp task …`, `acp start`). It plans a fixed graph
   (research → build → test → review), calls API models through
   `NvidiaClient`, keeps tasks, checkpoints, findings and patches in SQLite,
   runs deterministic checks before an LLM reviewer, and has a
   validate → approve → apply patch lifecycle. Evidence:
   `src/agents/orchestrator.ts:87-166`, `src/core/planner.ts:4-15`,
   `src/storage/db.ts:20-49`.
2. **The agent runner** (`acp run`, `acp agents`, `acp runs`). It starts the
   user's own agent CLIs (three supported) in a worktree with layered memory
   and design skills, sends the request on standard input, and stops after a
   time limit. It keeps nothing in SQLite, runs no tests or reviewer, and
   has no approve or merge step: the user reads `git diff` in the worktree.
   Evidence: `src/providers/run.ts:89-156`, `src/providers/cli.ts:71`.

The everyday commands (`src/cli/command.ts:20-37`) all belong to the agent
runner and the memory core. The task engine's commands are kept but hidden
(`src/cli/command.ts:39-59`). Most ADR-0004, ADR-0006 and ADR-0007 §8a/§8b
evidence lives in the task engine; most ADR-0007 and ADR-0008 product
direction (subscription agents, memory, skills) lives in the agent runner.

_Judgment:_ "Built" below often means "built in one engine". Where it
matters, each row says which.

## ADR-0001 — Local-first control plane

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| acp runs as a local process | Built | Server binds `127.0.0.1` by default: `src/core/config.ts:86`. Data in a local SQLite file: `src/storage/db.ts:19`. Memory in project files: `src/memory/store.ts:3-6` | — |
| Remote deployment is later | Built (as "later") | Only a configuration check exists: `src/deployment/oci.ts:30`; test "OCI deployment profile accepts only complete non-secret references" | Nothing, by design |

Conflicts: none. _Judgment:_ the Docker image binds `0.0.0.0` inside the
container (`Dockerfile:16`, `compose.yaml:25`); that is normal for a
container and the compose file is for local use, so it is not a conflict.

## ADR-0002 — Context on demand

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| Agents do not receive the full project | Built (prompt only) | Task engine: files only from task scope, capped at 20 files and 12 000 characters each: `src/context/router.ts:14-15`; test "context router returns task-scoped context instead of whole repository". Agent runner: memory only for the named files: `src/providers/run.ts:103-108` | Vendor agents run in a full worktree and can read any file. _Judgment:_ the ADR is about what is sent, so this is consistent, but the ADR does not say so |
| Relevant code, contracts, design patterns retrieved when needed | Partly built | Design references by name: `src/context/router.ts:24`. MCP `memory_get` and `memory_search`: `src/mcp/server.ts:62-100` | Decisions (`docs/decisions/`) are never retrieved by either engine |
| Historical decisions only when needed | Partly built | Task engine always loads `AGENTS.md` and four protocol files (up to 7 000 characters each): `src/context/router.ts:16` | _Judgment:_ always loading the protocol files is "pre-loaded", not "on demand" |

Conflicts: none with later ADRs.

## ADR-0003 — Provider-agnostic model routing

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| Routing is not embedded in orchestration | Built | Routing is by role and capability, not name: `src/models/router.ts:5-12, 42-63`; profiles are configuration: `src/core/config.ts:51-68` (`ACP_MODELS_JSON`) | — |
| Provider is configuration, not code | Partly built | Agent runner: every agent-specific detail is in one registry: `src/providers/registry.ts:7-9, 127` | Task engine constructs `NvidiaClient` directly: `src/agents/orchestrator.ts:25-26`; the reviewer takes an `NvidiaClient`: `src/reviews/llm.ts:1, 24`. A profile's `provider` field is never used to pick a client |
| NVIDIA is the initial provider | Superseded in direction | ADR-0007 §1 makes subscription agents the first path; the everyday command `acp run` uses them | — |

_Judgment:_ ADR-0003's wording ("NVIDIA is the initial provider") no longer
matches the confirmed direction ("use every plan you have"). See question Q3.

## ADR-0004 — Evidence-first review

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| Deterministic checks run before the LLM reviewer | Built (task engine) | Typecheck, build, tests, Fallow, then the reviewer only if they pass: `src/agents/orchestrator.ts:134-141`, `src/reviews/engine.ts:13-30` | Not in the agent runner: `acp run` runs no tests and no reviewer (`src/providers/run.ts:122-155`) |
| LLM interprets evidence; it does not replace it | Built | Reviewer prompt receives the evidence and must return JSON findings: `src/reviews/llm.ts:25-30`. A reviewer timeout is stored as a separate "deferred" finding: `src/agents/orchestrator.ts:19-22`; test "deferred reviews remain visible without being reported as a deterministic failure" | — |
| Findings separate evidence from judgment | Partly built | `ReviewFinding` has `evidence` and `rationale` fields (`src/reviews/llm.ts:30`); design findings are pattern-only evidence: `src/design/check.ts:1-10` | No field marks a finding as model judgment vs tool evidence beyond `source` |

Also noted: the reviewer "fallback" tries only the first candidate
(`src/agents/orchestrator.ts:59`, `candidates.slice(0,1)`), so a failing
reviewer is never replaced by a second model. Fallow runs in the task
engine but not in CI (`.github/workflows/ci.yml:30-35`).

## ADR-0005 — Governed design library

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| AI may create candidates | Built | `design:candidate` writes only to `design-library/candidates/`: `src/agents/orchestrator.ts:217`. App prototypes live there: `design-library/candidates/app/` | — |
| Canonical rules/components/patterns need approval | Built by repository rules | `.github/CODEOWNERS` requires the maintainer; `design-library/components/component-governance.md` | No acp command promotes a candidate; approval is a pull request. _Judgment:_ that is enough for now and matches ADR-0008 §9g's "reviewed in pull requests like code" |
| Imported design skills are reviewed like code | Built | Pinned commits and digests: `design-library/skills/skills.json`; test "every shipped skill is pinned to a commit, has a licence file, and matches its recorded digest" | — |

## ADR-0006 — Model registry, health and capability routing

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| Route by role + capability, not name | Built | `src/models/router.ts:42-63`; tests "model routing is configurable, health-aware and deduplicates candidates", "model routing prefers the profile dedicated to the requested role" | — |
| Profile carries provider, capabilities, concurrency, context window, reasoning/tool/vision, priority, health | Built | `src/core/config.ts:40-49` | — |
| Effort budget independent of model | Partly built | Budgets per effort: `src/core/config.ts:70-75`, applied in `src/agents/runtime.ts:29-34`; test "runtime budgets use configured presets and preserve task and node overrides" | `route()` accepts `effort` but never uses it to rank or filter (`src/models/router.ts:42-63`) |
| 404/410 → unavailable; transient → degraded | Partly built | Only in `smoke`: `src/agents/orchestrator.ts:47-50`. Degraded with cooldown that survives restarts: `src/models/router.ts:92-103`; test "model cooldown survives a new router and expires safely" | In real runs a 404 is non-retryable, so the runtime stops (`src/agents/runtime.ts:67`) without marking the model unavailable |
| Fail over to another candidate | Built (workers) | Up to two candidates: `src/agents/runtime.ts:51` | Reviewer: see ADR-0004 note |
| Initial NVIDIA profiles as listed | Conflicts | ADR lists different reviewer and researcher models; code sets builder, reviewer and researcher all to `moonshotai/kimi-k3`: `src/core/config.ts:41-43` | Q4 |

_Judgment:_ ADR-0006 covers API models only. The agent runner's model
choice is `--model` passed through to the vendor CLI
(`src/providers/registry.ts:77, 96, 121`); there is no registry entry,
capability or health for subscription agents. The **task-routing** session
is working in this area.

## ADR-0007 — Shared memory, Agent Exchange and orchestrator mode

### Sections

| Section | Status | Evidence | Missing |
|---|---|---|---|
| §1 Connected agents: subscription, API, local | Partly built | Subscription: three CLIs, sign-in read without tokens: `src/providers/registry.ts:52-124`, tests "Claude Code signed in reports the plan and never the email or organisation" and others in `tests/providers.test.ts`. API: one client, `src/models/nvidia.ts` | No OpenAI-compatible or local-model client; no `kind` field; the fourth listed agent is not supported (onboarding session) |
| §2 Orchestrator mode (0–2 orchestrators, discussion, capability assignment, `@agent`) | Not built | The task engine's fixed graph is the only planner: `src/core/planner.ts:4-15` | All of it |
| §2 Parallel work, default 4 | Partly built | Task engine runs ready nodes in parallel when `strategy` is `parallel`/`swarm`: `src/agents/orchestrator.ts:104-105`; global limit 4: `src/core/config.ts:91` | Agent runner runs one request at a time; no serial merge queue |
| §2 Plan limits drive routing | Built after the audit | `acp usage` refreshes readings (`src/usage/cli.ts:88`) and stores them (`src/usage/ledger.ts:46`); routing skips plans with little left (`src/routing/route.ts:69, 89`); `agents:run` reads the stored readings (`src/cli/main.ts:31`) | — |
| §3 Agent Exchange and deterministic `handoff.md`, readback guard | Not built | No `handoff` anywhere in `src/` | All of it |
| §4 Memory storage choice (acp storage, folder, own database) | Partly built | Project and rule layers as files; user layer in acp's data folder: `src/memory/store.ts:3-6` | Folder or database choice; history log |
| §4 Memory layers (brief, decisions, handoff, checkpoints, history) | Partly built | Brief = `.acp/knowledge.md`; checkpoints in two places (see Q8) | Decisions layer, `handoff.md`, history |
| §5 Tools: `acp mcp` server ≤10 tools | Partly built | Five tools: `memory_get`, `memory_search`, `memory_propose_rule`, `checkpoint_write`, `checkpoint_read` (`src/mcp/server.ts:62-160`); tests in `tests/mcp.test.ts` | `task.next`, `ask`, hand-off. Names differ from the ADR (`memory.brief` etc.) |
| §5 `knowledge.md` generated from the registry; `acp knowledge export` | Superseded | ADR-0008 §9g made `.acp/knowledge.md` a hand-written source; `acp sync` writes the summary block: `src/memory/agents-file.ts:145` | — |
| §5 Shared browser, computer-use, terminal tools for bare API models | Not built | — | All |
| §6 Design library as skills (import → spec → style tags) | Partly built | Skills ship and attach: `src/design/skills.ts:144`; project skills in `.acp/skills/`: `src/design/skills.ts:70` | Import from image, video, link; style tags; picking a style. _Judgment:_ the **skills-import** session may cover part of this; scope not verified |
| §7 Caching: stable-first ordering | Partly built | Memory first, request last: `src/providers/run.ts:79-81` | Stated order (brief → knowledge → decisions → handoff → volatile) is not enforced; no answer cache (optional by ADR) |
| §8 Tracing and golden-task evals | Not built | `upgrade:validate` only changes a status: `src/core/upgrades.ts:81` | All |
| §8a Review and safety checks, "what exists today" | Built (task engine) | Table in the ADR is accurate for the task engine; patch scope guard: `src/git/worktrees.ts:20-23, 48-55`; test "patch validation requires a cleanly applicable patch within task scope" | The same checks do not run for `acp run` |
| §8a To add: secret scan, dependency audit, static analysis, slop checks, vendor reviewers, lint rules, context budget, size labels, prompt evals, patch report, diff view, review guides | Not built | Secret pattern check exists for memory only: `src/memory/agents-file.ts:128`, `src/memory/local.ts:24` | All for patches. Diff view and review guides are **(UI)** |
| §8b Guards that exist (budget, 2 attempts, acyclic graph, queue attempts, timeouts, concurrency, patch lifecycle) | Built (task engine) | `src/agents/runtime.ts:29-34, 51`; `src/core/planner.ts:19-29`; `src/models/router.ts:106-124`; `src/agents/orchestrator.ts:193-206`. Agent runner: time limit only, `src/providers/run.ts:121-126` | Queue jobs table is never used outside tests (`src/storage/db.ts:94`) |
| §8b To add: depth, exchange, loop, run budget, replanning, tool-call limits, stop button | Not built | — | All; stop button is **(UI)** |
| §9 Command sandbox | Not built (later phase by the ADR) | — | — |
| §10 Data use | Built (nothing to build) | No telemetry or upload code in `src/` | — |

### Action items

| # | Item | Status | Evidence / covered by |
|---|---|---|---|
| 1 | Capability tags + `kind`; OpenAI-compatible and local clients | Partly | Capabilities exist (`src/core/config.ts:41`); no `kind`, no new clients |
| 2 | Subscription adapters | Partly | Three of four (`src/providers/registry.ts:127`); **agent-onboarding** session |
| 3 | `HandoffWriter` | Not built | — |
| 4 | Agent Exchange | Not built | — |
| 5 | Orchestrator mode | Not built | — |
| 6 | Memory storage adapters | Partly | Local files only |
| 7 | Shared tools; `acp mcp`; knowledge export | Partly | MCP server built; export replaced by `acp sync` |
| 8 | Design import pipeline | Not built | Possibly **skills-import** |
| 9 | Tracing and evals | Not built | — |
| 10 | Mark deferred scope in `docs/product/acp-v0.6.md` | Not done | Its "Explicitly deferred" list (line 137) does not mention organizations or tenancy |
| 11 | Fourth agent via its official agent protocol | Not built | **agent-onboarding** |
| 12 | Container sandbox | Not built | — |
| 13 | Name | Done, now conflicts | See Q1 |
| 14 | Free models through OpenCode by default | Partly | Adapter exists (`src/providers/registry.ts:100-124`); not the default |
| 15 | Parallel runner + serial merge queue | Partly | Parallel nodes in the task engine only; **multi-session** |
| 16 | Free-models guide in onboarding | Partly | `docs/guides/free-models.md` exists; not shown in any onboarding |
| 17 | LICENSE | Done | `LICENSE` |
| 18 | Secret, dependency, static, slop checks as merge gates | Not built | — |
| 19 | Diff view, in-app PR review, review guides | Not built **(UI)** | — |
| 20 | Vendor reviewers, lint rules, context budget, size labels, prompt evals | Not built | — |
| 21 | Depth/exchange/loop/run/replan/tool-call limits, stop button | Not built | Stop button **(UI)** |
| 22 | Plan usage windows used by routing | Built after the audit | See §2 Plan limits under ADR-0007 |
| 23 | Patch report shape | Partly | Pull request template only: `.github/pull_request_template.md` |

### Where ADR-0007 conflicts with the confirmed direction

- "Plain ACP account" (line 35) vs ADR-0008 §9a "acp works with no account".
  Q2.
- Item 13 and the uppercase "ACP" throughout vs "written lowercase acp". Q1.
- §1 lists API models before local models and makes subscription agents the
  orchestrators; the direction leads with "use every plan you have". The
  wording agrees; the ADR's ordering of the work (§2 before §3) does not say
  which comes first. No question needed.
- "Supersedes for now" (lines 397-400) defers GitHub OAuth and tenancy, but
  both are still live code. Q5, Q6.

## ADR-0008 — Repository, CI, previews and distribution

### Sections

| Section | Status | Evidence | Missing |
|---|---|---|---|
| §1 Branch flow, only maintainer merges | Built | `.github/workflows/branch-flow.yml` ("Only dev merges into main", branch delete on close); `.github/CODEOWNERS` | Rulesets are repository settings and cannot be checked from code |
| §2 CI: typecheck, build, tests, PR template | Built | `.github/workflows/ci.yml:20-35`; also `sync --check` (line 35) | — |
| §2 Docker build and smoke test | Built | `.github/workflows/ci.yml:37-60`; `Dockerfile:26` health check | — |
| §2 Secret scanning, dependency audit, CodeQL, size labels, context budget | Not built | — | All |
| §2 Actions pinned to a commit SHA before launch | Not built | `actions/checkout@v4` etc.: `.github/workflows/ci.yml:25-26`, `pages.yml` | Pinning |
| §3 Website preview per PR; Docker image per PR | Not built; conflicts | The site is published to GitHub Pages from `main` only: `.github/workflows/pages.yml:4-8` | Per-PR previews. Q7 |
| §4 Docker: health check, compose, CI smoke | Built | `Dockerfile:26`, `compose.yaml`, `ci.yml:37-60` | GHCR images |
| §5 Electron desktop app, signing | Not built | No desktop folder | All |
| §6 Download page with OS detection, install commands | Not built **(UI)** | `site/index.html` is a landing page; test "only install steps that work today are shown" | Download page |
| §7 Issue forms, labels, report form | Not built | No `.github/ISSUE_TEMPLATE/`; no `SECURITY.md` | All; report form is **(UI)** |
| §8 Git host view | Not built **(UI)** | — | All |
| §9 Plan limits; patch report | Partly | PR template has the shape | See ADR-0007 items 22, 23 |
| §9a Optional account | Not built; conflicts | GitHub OAuth sign-in is live in `acp start`: `src/cli/ui.ts:68-86`, `src/auth/github.ts`, tables `src/storage/db.ts:42-47`; test "GitHub auth is configuration-gated and encrypts credentials locally" | Q2, Q5 |
| §9b One thread for chat and code, no mode switch | Not built **(UI)** | No thread model in `src/`. Agent runner has `ask`/`edit` modes: `src/providers/registry.ts:18` | Q9 (plan-first) |
| §9b-1 Thread controls on task rows | Not built **(UI)** | Prototype only; test "the thread header holds a status line and no Stop, Resume or Review control" | — |
| §9c Where plan usage comes from | Partly built after the audit | Codex app server and Claude Code status line readings: `src/usage/` | API and free models: ACP's own request counts and rate-limit estimates are not built (`src/usage/readings.ts:6` reads reported numbers only) |
| §9d Checkpoints stay | Built | SQLite checkpoints: `src/storage/db.ts:78-79`; file checkpoints: `src/memory/local.ts:86-103` | Timeline view **(UI)**; see Q8 |
| §9e One acp server injected into every agent session | Partly | MCP server over stdio: `src/mcp/server.ts`; test "the mcp command speaks the protocol on standard output and nothing else" | Not attached to agents `acp run` starts (`src/providers/run.ts:122` passes no MCP configuration); no hand-off, activity or design-library tools |
| §9f Memory = knowledge + task progress | Built | `src/memory/store.ts`, `src/memory/local.ts` | — |
| §9g Layered memory in `.acp/` | Mostly built | Four layers: `src/memory/resolve.ts:15, 90-119`; narrower wins: test "sections run from broadest to narrowest so the narrower one is read last"; marked `AGENTS.md` block with hash: `src/memory/agents-file.ts:69-97`; 8 KB budget: `src/memory/agents-file.ts:33`; `@AGENTS.md` in `CLAUDE.md`: `src/memory/agents-file.ts:108`; `.acp/local/` ignored: `src/memory/store.ts:63-69`; CI check: `ci.yml:35` | Folder-level `AGENTS.md` blocks; per-tool path-rule files; 4 KB limit per rule file; an edited block becomes a proposal (today it is reported as `conflict` only, `src/memory/agents-file.ts:97`); the task layer is never filled by `acp run` (`src/providers/run.ts:103-108` passes no checkpoint) |
| §9h Import memory from each harness | Not built | — | Possibly **skills-import**; Q10 |
| §9i Preview captures as evidence | Not built **(UI)** | — | — |
| §9j Name | Conflicts | "Agent Control Plane, shortened to ACP" | Q1 |
| §9k Design skills built in | Mostly built | Detect: `src/design/detect.ts:22`; attach to worktree and exclude from Git: `src/design/skills.ts:144`; check after a run: `src/providers/run.ts:154`; project setting: `src/design/skills.ts:129`; tests in `tests/design.test.ts` | Block approval on findings **(UI)**; pick a style; the task engine's review does not run the design check |
| §9l Mistake guard | Partly | Matching by path and whole-word keyword, no model call, 2 KB budget: `src/memory/resolve.ts:49-106`; tests "the guard brings in a rule whose keyword appears in the request…", "when rules exceed the budget…" | `check:` commands are shown but never run (`src/memory/resolve.ts:137`); rules are not drafted from failures (the task engine's learning loop writes candidates to SQLite, `src/core/learning.ts:9-20`, not to `.acp/` proposals); no match counts |
| §9m One server for web, desktop, terminal | Not built | `acp start` serves the older dashboard (`src/cli/ui.ts:57`); `acp run` does not talk to a server | Q11 |
| §9n Permission modes, fork, side chat, visual replies, secret card, cheap model, scenarios, outside agents | Mostly not built | Outside agents can use memory through MCP (built). Two of three permission modes exist as `ask`/`edit` | Rest; most are **(UI)** |
| §10 Build order | See below | — | — |

### Build order milestones (ADR-0008 §10)

| # | Milestone | Status |
|---|---|---|
| 1 | Memory core | Mostly built (gaps in §9g, §9l rows) |
| 2 | acp MCP server | Partly built (memory and checkpoints; no hand-off; not auto-attached) |
| 3 | Agent runtime | Partly built (one request per run; no threads, no task list, no approvals, no usage) |
| 4 | Web app **(UI)** | Not built; prototypes in `design-library/candidates/app/` |
| 5 | Terminal (same threads) | Not built (today's CLI has no threads) |
| 6 | Desktop app **(UI)** | Not built |
| 7 | Thread extras **(UI)** | Not built |
| 8 | Remote | Not built |

ADR-0008 action items 1–3 are done; 4 (GHCR), 5, 6, 7, 8, 9 (`SECURITY.md`),
10, 11, 12, 13, 14, 19, 20 are open; 15–18 and 21 are partly done exactly
as their "(Done: …)" notes say. The notes match the code.

## Architecture as it exists today

```mermaid
flowchart TD
  classDef built fill:#d9f2e3,stroke:#2f7d4f,color:#123;
  classDef partly fill:#fff3cd,stroke:#a07a00,color:#321;
  classDef planned fill:#eeeeee,stroke:#888,stroke-dasharray:4 3,color:#444;

  user([User])

  subgraph clients[Clients]
    cli["acp CLI<br/>one-word commands<br/>src/cli/command.ts"]:::built
    mcpc["Outside agents over MCP<br/>src/mcp/server.ts"]:::built
    oldui["acp start: older dashboard<br/>+ GitHub OAuth<br/>src/cli/ui.ts"]:::partly
    webapp["Web app / desktop app<br/>one server, threads"]:::planned
  end

  user --> cli
  user --> oldui
  user -.-> webapp

  subgraph runner[Agent runner: acp run]
    detect["Find agents and sign-in<br/>src/providers/detect.ts"]:::built
    mem["Resolve memory layers + mistake guard<br/>src/memory/resolve.ts"]:::built
    skills["Detect design task, attach skills<br/>src/design/*"]:::built
    wt1["Worktree per run, acp/run-*<br/>src/git/worktrees.ts"]:::built
    vendor["Vendor agent CLI, request on stdin,<br/>time limit, ask/edit mode<br/>src/providers/run.ts"]:::built
    dcheck["Design anti-pattern check<br/>src/design/check.ts"]:::built
    review1["User reads git diff;<br/>acp runs / clean / remove"]:::partly
  end

  cli --> detect --> mem --> skills --> wt1 --> vendor --> dcheck --> review1

  subgraph engine[Task engine: acp task ...]
    planner["Fixed graph planner<br/>src/core/planner.ts"]:::built
    router["Model router: role, capability, health<br/>src/models/router.ts"]:::partly
    ctx["Task-scoped context<br/>src/context/router.ts"]:::built
    wt2["Worktree per task, acp/TASK-*"]:::built
    api["API model client (one provider)<br/>src/models/nvidia.ts"]:::partly
    det["Deterministic checks<br/>typecheck, build, tests, Fallow"]:::built
    llm["LLM reviewer<br/>src/reviews/llm.ts"]:::built
    patch["Patch validate, approve, apply<br/>scope guard"]:::built
  end

  cli -. "hidden commands" .-> planner
  oldui --> patch
  planner --> router --> api
  planner --> ctx --> wt2 --> api --> det --> llm --> patch

  subgraph planned[Planned, not built]
    orch["Orchestrator mode, 0-2 agents"]:::planned
    xchg["Agent Exchange + handoff.md"]:::planned
    usage["Plan usage windows"]:::planned
    route2["Task-size routing across plans"]:::planned
    queue["Serial merge queue"]:::planned
    gates["Secret, dependency, static checks"]:::planned
    trace["Tracing and evals"]:::planned
    sandbox["Command sandbox"]:::planned
  end

  vendor -.-> orch
  orch -.-> route2
  usage -.-> route2
  orch -.-> xchg
  review1 -.-> gates -.-> queue

  subgraph storage[Storage]
    files[".acp/knowledge.md, .acp/rules/<br/>committed"]:::built
    local[".acp/local/: checkpoints, proposals<br/>ignored by Git"]:::built
    usermem["data dir: memory/user.md"]:::built
    sqlite["SQLite: tasks, checkpoints, findings,<br/>patches, model health,<br/>tenancy and OAuth tables"]:::partly
    agentsmd["AGENTS.md / CLAUDE.md<br/>generated block, acp sync"]:::built
  end

  mem --> files
  mem --> usermem
  mcpc --> local
  mcpc --> files
  files --> agentsmd
  engine --> sqlite
```

Green is built, yellow is built with a gap named in the tables above,
grey dashed is planned.

In words:

- **Clients.** The `acp` command is the only finished client. Its
  everyday words run the agent runner, memory and skills commands. `acp
  start` still serves the older dashboard, which uses the task engine and
  offers GitHub sign-in. The MCP server lets any agent read memory and write
  checkpoints and rule proposals.
- **Orchestrator.** There is no orchestrator in the ADR-0007 sense. The
  task engine's `Orchestrator` class (`src/agents/orchestrator.ts:24`)
  runs a fixed four-step graph with API models.
- **Router.** Capability and health routing exists for API models only.
  Subscription agents are picked by name on the command line.
- **Agent runtime.** Both engines give each unit of work its own worktree
  and branch (`acp/<id>`). Only the agent runner starts the user's own
  agents.
- **Review and evidence.** The task engine runs deterministic checks, then
  the LLM reviewer. The agent runner runs the design check only.
- **Approval and merge.** The task engine has validate → approve → apply
  into the task worktree. Neither engine merges into the user's branch;
  there is no merge queue.
- **Memory.** User (data folder) → project (`.acp/knowledge.md`) → path
  rules (`.acp/rules/`) → task (checkpoints). Narrower wins. Rules are
  chosen by path and keyword within 2 KB.
- **Storage.** Committed files for project and rules; `.acp/local/` for
  checkpoints and proposals; SQLite for the task engine.

## Build order for what remains

Ordered from ADR-0001 onward, then by dependency. "Session" names the
parallel session already working on it (from the session names; their
scope was not checked against their branches). **(UI)** items wait for
Henry to agree the design.

| # | Item | ADR | Depends on | Session | UI |
|---|---|---|---|---|---|
| 1 | Decide the relation between the task engine and the agent runner (Q12) | 0004, 0006, 0007 | — | — | |
| 2 | One API client interface; make the task engine pick a client by `provider` | 0003 | 1 | — | |
| 3 | Mark 404/410 unavailable on real runs; use `effort` in routing; real reviewer fallback | 0006 | 2 | task-routing (partly) | |
| 4 | Deterministic checks and the patch-report shape for `acp run` results | 0004, 0007 §8a | 1 | — | |
| 5 | Pass the task checkpoint into `acp run` memory; finish §9g gaps (folder blocks, per-tool rule files, edited block → proposal) | 0008 §9g | — | — | |
| 6 | Mistake guard: run `check:` rules in review; draft rule proposals from failures; match counts | 0008 §9l | 4 | — | |
| 7 | Attach the MCP server to agents acp starts; add hand-off tool | 0008 §9e | — | — | |
| 8 | Agent registry: `kind`, capabilities, fourth agent, OpenAI-compatible and local clients | 0007 #1, #2, #11 | 2 | agent-onboarding | |
| 9 | Skills and plugins import; harness memory import (§9h) | 0007 §6, 0008 §9h | — | skills-import (skills; memory import not confirmed) | |
| 10 | Per-agent plan usage readings: partly done (API and free-model counts and estimates not built) | 0007 #22, 0008 §9c | 8 | usage-tracking | |
| 11 | ~~Task-size routing across plans~~ Done | 0007 §2 | 8, 10 | task-routing | |
| 12 | Several runs at once; serial merge queue with re-run checks | 0007 #15 | 4 | multi-session (runs; merge queue not confirmed) | |
| 13 | Deterministic `handoff.md`, Agent Exchange, readback guard | 0007 #3, #4 | 5, 7 | — | |
| 14 | Orchestrator mode, `@agent` | 0007 #5 | 11, 13 | — | |
| 15 | Guard rails: depth, exchange, loop, run budget, replanning, tool calls | 0007 #21 | 13, 14 | — | |
| 16 | Merge gates: secret scan, dependency audit, static analysis, slop checks | 0007 #18, 0008 §2 | 4 | — | |
| 17 | CI: pin actions, size labels, context budget, security checks, GHCR | 0008 §2, §4 | — | — | |
| 18 | Tracing and golden-task evals | 0007 #9 | 14 | — | |
| 19 | Storage choice: folder or own database; history log | 0007 #6 | — | — | |
| 20 | One server with threads (plan-first option) behind web, terminal, desktop | 0008 §9m | 1, 12 | multi-session (partly) | (UI) for the web app |
| 21 | Web app: thread, task rows, review, usage, diff view, stop button | 0008 §10.4, 0007 #19 | 20 | — | (UI) |
| 22 | Desktop app and signing | 0008 §5 | 21 | — | (UI) |
| 23 | Thread extras: forks, side chat, visual replies, captures, secret card | 0008 §9n, §9i | 21 | — | (UI) |
| 24 | Website: downloads, previews; issue forms; report form; `SECURITY.md` | 0008 §3, §6, §7 | — | — | (UI) for pages and form |
| 25 | Git host view | 0008 §8 | 21 | — | (UI) |
| 26 | Command sandbox | 0007 §9 | 13 | — | |
| 27 | Optional account, remote, phone | 0008 §9a, §10.8 | 22 | — | (UI) |

Housekeeping that needs a decision first: remove or keep the GitHub OAuth
and tenancy code (Q5, Q6); update `docs/product/acp-v0.6.md` (ADR-0007
item 10); reword ADRs per Q1–Q4.

## Open questions for Henry

Each question names what it blocks. None is decided here.

- **Q1 — Name.** ADR-0007 item 13 says always write "ACP — Agent Control
  Plane" in full; ADR-0008 §9j says "shortened to ACP". The confirmed
  direction is lowercase "acp". Should both ADRs, `AGENTS.md`,
  `.acp/knowledge.md` and user-facing text change to lowercase "acp"? Is
  "Agent Control Plane" still the long name?
- **Q2 — Account.** ADR-0007 says "Plain ACP account" is part of this
  phase; ADR-0008 §9a says acp works with no account and an account comes
  later for remote use. The direction says "plain account, no orgs for
  now". Is an account required to use acp today, optional, or later? Proposed
  wording for ADR-0007 line 35: "No account is needed to use acp locally.
  A plain account (no organizations) comes with remote access." — accept,
  change or reject?
- **Q3 — First provider.** ADR-0003 says "NVIDIA is the initial provider".
  The direction leads with "use every plan you have". Reword ADR-0003 to
  "The user's own agents and plans come first; API models are workers" —
  yes or no?
- **Q4 — Default models.** ADR-0006 lists different reviewer and
  researcher models than `src/core/config.ts:41-43`, which uses one model
  for all three roles. Which is right: update the ADR, or the defaults?
- **Q5 — GitHub sign-in.** ADR-0007 defers GitHub OAuth and ADR-0008 §8
  says no "Sign in with GitHub", but `acp start` still offers it
  (`src/cli/ui.ts:68-86`). Remove it now, hide it, or keep it until the web
  app replaces the dashboard?
- **Q6 — Organizations and tenancy.** Tables and contracts for
  organizations, memberships, audit and usage (`src/storage/db.ts:35-41`,
  `src/storage/contracts.ts`) are kept but unused outside tests. Remove, or
  keep for the usage-tracking session to reuse `usage_records`?
- **Q7 — Website previews.** ADR-0008 §3 names per-PR previews on a hosted
  pages service; the repository publishes `site/` from `main` to GitHub
  Pages (`.github/workflows/pages.yml`). Which is the plan of record, and
  should §3 be rewritten to match where the site is actually served?
- **Q8 — Two checkpoint stores.** The task engine keeps checkpoints in
  SQLite; the MCP server keeps one file per task in `.acp/local/`. Should
  they become one, and which?
- **Q9 — Plan-first.** The direction says every thread works on code with
  a plan-first option. ADR-0008 §9b says a question gets an answer and a
  request becomes tasks, with no mode switch. Is "plan first" a per-thread
  setting, a per-request choice, or the default? (Blocks item 20; the UI
  part waits for the design.)
- **Q10 — Memory import.** Is ADR-0008 §9h (importing each harness's own
  memory) part of the skills-import work, or a separate item?
- **Q11 — Server.** ADR-0008 §9m says one server owns agents, worktrees,
  memory and Git, and every client talks to it. Today `acp run` works
  without a server. Should the next agent-runtime step move `acp run`
  behind the server, or keep the CLI working without one?
- **Q12 — The task engine.** It holds most of the review, budget and
  patch-approval code, but the everyday commands no longer use it. Should
  its pieces (deterministic review, patch lifecycle, budgets) be moved into
  the agent runner and the rest retired, or should it stay as the API-model
  path? Items 2–4 of the build order depend on this.
- **Q13 — Open names in ADR-0008 §9k.** Two skills ("watch", "muse agent")
  still need a link before they can be reviewed. Are they still wanted?
