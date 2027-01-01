# ADR status: what is built, what is not

An audit of every decision in `docs/decisions/ADR-0001` to `ADR-0009`
against the code on `dev` at commit `05ebab6`. The first version checked
`0edb9e3`; since then usage tracking, task-size routing, more agents,
skills import and sessions (ADR-0009) have landed, and ADR-0008 §1 and §2
were amended. Rows those changes touch are updated below.

> **The task engine has since been removed** (`acp task …`, `src/agents/`,
> `src/core/`, `src/models/`, `src/reviews/`, `src/storage/` and the rest).
> Rows that cite those files describe the earlier code. The web app's review
> and approval (`src/app/`) and sessions took over the job, but not the same
> checks: the old review ran typecheck, build and tests, while the web review
> scans for secrets, checks the change applies, and reports the project's
> tests as not run.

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
| 0006 | Model registry, health, routing | Partly built for API models; agents now have their own size- and usage-aware routing |
| 0007 | Shared memory, Agent Exchange, orchestrators | Memory, plan usage and parallel sessions partly built; exchange, orchestrators, tracing, sandbox not built |
| 0008 | Repository, CI, distribution, product decisions | CI (pinned actions, size labels), Docker, branch flow, memory core, skills import and the unsigned desktop app built; website downloads and reporting not built |
| 0009 | Sessions | Built as written; the ADR is still marked Proposed |

The biggest finding is structural, not per-ADR: **there are two engines in
the code, and they do not share a path.**

1. **The task engine** (`acp task …`). It plans a fixed graph
   (research → build → test → review), calls API models through
   `NvidiaClient`, keeps tasks, checkpoints, findings and patches in SQLite,
   runs deterministic checks before an LLM reviewer, and has a
   validate → approve → apply patch lifecycle. Evidence:
   `src/agents/orchestrator.ts:87-166`, `src/core/planner.ts:4-15`,
   `src/storage/db.ts:20-49`.
2. **The agent runner** (`acp run`, `acp agents`, `acp runs`, and the
   sessions of ADR-0009: `acp new`, `acp send`, `acp sessions`). It starts
   the user's own agent CLIs (14 in the registry, 13 runnable) in a
   worktree with layered memory and design skills, picks a model by task
   size and plan usage, and stops after a time limit. It runs no tests or
   reviewer and has no approve or merge step: the user reads `git diff` in
   the worktree. Evidence: `src/providers/run.ts:93-180`,
   `src/providers/cli.ts:195`, `src/sessions/worker.ts:69`.

The everyday commands (`src/cli/command.ts:20-45`) all belong to the agent
runner, usage, sessions, import and the memory core. The task engine's
commands are kept but hidden (`src/cli/command.ts:49-67`). Most ADR-0004, ADR-0006 and ADR-0007 §8a/§8b
evidence lives in the task engine; most ADR-0007 and ADR-0008 product
direction (subscription agents, memory, skills) lives in the agent runner.

_Judgment:_ "Built" below often means "built in one engine". Where it
matters, each row says which.

## ADR-0001 — Local-first control plane

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| acp runs as a local process | Built | Server binds `127.0.0.1` by default: `src/core/config.ts:86`. Data in a local SQLite file: `src/storage/db.ts:19`. Memory in project files: `src/memory/store.ts:3-6` | — |
| Remote deployment is later | Built (as "later") | Nothing: the Oracle Cloud configuration check was removed; acp is hosted on a plain virtual server | Nothing, by design |

Conflicts: none. _Judgment:_ the Docker image binds `0.0.0.0` inside the
container (`Dockerfile:16`, `compose.yaml:25`); that is normal for a
container and the compose file is for local use, so it is not a conflict.

## ADR-0002 — Context on demand

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| Agents do not receive the full project | Built (prompt only) | Task engine: files only from task scope, capped at 20 files and 12 000 characters each: `src/context/router.ts:14-15`; test "context router returns task-scoped context instead of whole repository". Agent runner: memory only for the named files: `src/providers/run.ts:116-121`; a session's follow-up sends only the new message: `src/sessions/worker.ts:35-38` | Vendor agents run in a full worktree and can read any file. _Judgment:_ the ADR is about what is sent, so this is consistent, but the ADR does not say so |
| Relevant code, contracts, design patterns retrieved when needed | Partly built | Design references by name: `src/context/router.ts:24`. MCP `memory_get` and `memory_search`: `src/mcp/server.ts:62-100` | Decisions (`docs/decisions/`) are never retrieved by either engine |
| Historical decisions only when needed | Partly built | Task engine always loads `AGENTS.md` and four protocol files (up to 7 000 characters each): `src/context/router.ts:16` | _Judgment:_ always loading the protocol files is "pre-loaded", not "on demand" |

Conflicts: none with later ADRs.

## ADR-0003 — Provider-agnostic model routing

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| Routing is not embedded in orchestration | Built | Routing is by role and capability, not name: `src/models/router.ts:5-12, 42-63`; profiles are configuration: `src/core/config.ts:51-68` (`ACP_MODELS_JSON`) | — |
| Provider is configuration, not code | Partly built | Agent runner: every agent-specific detail is in one registry: `src/providers/registry.ts:8-10, 435`; which model serves which size of work is configuration (`.acp/routing.json`): `src/routing/tiers.ts:1-4, 60` | Task engine constructs `NvidiaClient` directly: `src/agents/orchestrator.ts:25-26`; the reviewer takes an `NvidiaClient`: `src/reviews/llm.ts:1, 24`. A profile's `provider` field is never used to pick a client |
| NVIDIA is the initial provider | Superseded in direction | ADR-0007 §1 makes subscription agents the first path; the everyday command `acp run` uses them | — |

_Judgment:_ ADR-0003's wording ("NVIDIA is the initial provider") no longer
matches the confirmed direction ("use every plan you have"). See question Q3.

## ADR-0004 — Evidence-first review

| Decision | Status | Evidence | Missing |
|---|---|---|---|
| Deterministic checks run before the LLM reviewer | Built (task engine) | Typecheck, build, tests, Fallow, then the reviewer only if they pass: `src/agents/orchestrator.ts:134-141`, `src/reviews/engine.ts:13-30` | Not in the agent runner: `acp run` runs no tests and no reviewer (`src/providers/run.ts:134-180`), and neither do sessions |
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

Since the first audit, subscription agents have their own routing, outside
ADR-0006's registry: `acp run` estimates the request's size with no model
call (`src/routing/size.ts:1-6, 43`), maps size to a tier, and picks a
model that is ready, prefers free models, skips plans under a low-capacity
threshold, and explains the choice (`src/routing/route.ts:47-105`, `acp
run --why`). Tests in `tests/routing.test.ts`, for example "a typo fix is
small" and "the estimate is deterministic".

_Judgment:_ there are now two registries: ADR-0006's model profiles for the
task engine (`src/core/config.ts:40-49`) and the agent tiers for the agent
runner (`src/routing/tiers.ts`). ADR-0006 describes only the first. See
Q15.

## ADR-0007 — Shared memory, Agent Exchange and orchestrator mode

### Sections

| Section | Status | Evidence | Missing |
|---|---|---|---|
| §1 Connected agents: subscription, API, local | Partly built | Subscription: 14 agent CLIs in one registry, sign-in read without tokens, `acp connect` opens the agent's own sign-in: `src/providers/registry.ts:1-12, 435`; one is listed but cannot run yet: `src/providers/registry.ts:304`; tests in `tests/agents-onboarding.test.ts` and `tests/providers.test.ts`. Free models reach acp through an agent (for example a free model in OpenCode: `src/routing/tiers.ts:45`). API: one client, `src/models/nvidia.ts` | No OpenAI-compatible or local-model client of acp's own; no `kind` field |
| §2 Orchestrator mode (0–2 orchestrators, discussion, capability assignment, `@agent`) | Not built | The task engine's fixed graph is the only planner: `src/core/planner.ts:4-15` | All of it |
| §2 Parallel work, default 4 | Partly built; limit conflicts | Sessions: several named agent conversations per project at once, each in its own worktree, at most 3 working by default: `src/sessions/service.ts:46-54`; test "two sessions run at the same time and each follow-up reaches its own conversation". Task engine: ready nodes in parallel, global limit 4: `src/agents/orchestrator.ts:104-105`, `src/core/config.ts:91` | No serial merge queue; ADR-0007 says 4, ADR-0009 §5 says 3 (Q14) |
| §2 Plan limits drive routing | Partly built | `acp usage` asks each agent for its own plan windows and stores them (`src/usage/cli.ts:88`, `src/usage/ledger.ts:46`); readings come from the Codex app server and session log and the Claude Code status line (`src/usage/probes.ts:67, 122`, `src/usage/readings.ts:98`). Routing reads them and skips a plan that is nearly used up (`src/routing/route.ts:69, 89`). Tests in `tests/usage.test.ts`, for example "capacity is what is left of the fullest window", "without a reading from the agent, capacity is unknown, never guessed" | Readings for the other agents (shown as "not reported"); `acp run` reads only stored readings, so it routes on the last `acp usage` refresh. The older `usage_records` table (`src/storage/db.ts:39, 92`) is still written only by tests |
| §3 Agent Exchange and deterministic `handoff.md`, readback guard | Not built; groundwork exists | A session's checkpoint is built only from recorded facts (turns, Git, the agent's last message), never a model summary: `src/sessions/checkpoint.ts:1-6, 50`; test "the checkpoint is short and names everything another agent needs to pick the work up" | `handoff.md` itself, moving a task to another agent, the readback guard |
| §4 Memory storage choice (acp storage, folder, own database) | Partly built | Project and rule layers as files; user layer in acp's data folder: `src/memory/store.ts:3-6` | Folder or database choice; history log |
| §4 Memory layers (brief, decisions, handoff, checkpoints, history) | Partly built | Brief = `.acp/knowledge.md`; checkpoints in two places (see Q8) | Decisions layer, `handoff.md`, history |
| §5 Tools: `acp mcp` server ≤10 tools | Partly built | Five tools: `memory_get`, `memory_search`, `memory_propose_rule`, `checkpoint_write`, `checkpoint_read` (`src/mcp/server.ts:62-160`); tests in `tests/mcp.test.ts` | `task.next`, `ask`, hand-off. Names differ from the ADR (`memory.brief` etc.) |
| §5 `knowledge.md` generated from the registry; `acp knowledge export` | Superseded | ADR-0008 §9g made `.acp/knowledge.md` a hand-written source; `acp sync` writes the summary block: `src/memory/agents-file.ts:145` | — |
| §5 Shared browser, computer-use, terminal tools for bare API models | Not built | — | All |
| §6 Design library as skills (import → spec → style tags) | Partly built | Skills ship and attach: `src/design/skills.ts:145`; project skills in `.acp/skills/`: `src/design/skills.ts:70`. `acp import` copies skills, commands and MCP servers from other agents into `.acp/` (`src/import/import.ts:1-11`). MCP servers lose every `env` and header value (`src/import/mcp.ts:1-7`). Skills are not cleaned: credential-named files are left out, and a skill with a text file that matches a secret pattern is refused whole; anything else is copied unchanged (`src/import/import.ts:41, 88-97`), so a copied skill still needs a person to read it before it is committed; tests in `tests/import.test.ts` | Import of a design reference (image, video, link) into a spec; style tags; picking a style. _Judgment:_ `acp import` brings in existing skills, which is not the design-reference pipeline §6 describes |
| §7 Caching: stable-first ordering | Partly built | Memory first, request last: `src/providers/run.ts:83-85` | Stated order (brief → knowledge → decisions → handoff → volatile) is not enforced; no answer cache (optional by ADR) |
| §8 Tracing and golden-task evals | Not built | `upgrade:validate` only changes a status: `src/core/upgrades.ts:81` | All |
| §8a Review and safety checks, "what exists today" | Built (task engine) | Table in the ADR is accurate for the task engine; patch scope guard, now checking every file a patch touches: `src/git/worktrees.ts:79-83, 108-121`; tests "patch validation requires a cleanly applicable patch within task scope" and `tests/patch-scope.test.ts` | The same checks do not run for `acp run` |
| §8a To add: secret scan, dependency audit, static analysis, slop checks, vendor reviewers, lint rules, context budget, size labels, prompt evals, patch report, diff view, review guides | Not built | Secret pattern check exists for memory only: `src/memory/agents-file.ts:128`, `src/memory/local.ts:24` | All for patches. Diff view and review guides are **(UI)** |
| §8b Guards that exist (budget, 2 attempts, acyclic graph, queue attempts, timeouts, concurrency, patch lifecycle) | Built (task engine) | `src/agents/runtime.ts:29-34, 51`; `src/core/planner.ts:19-29`; `src/models/router.ts:106-124`; `src/agents/orchestrator.ts:193-206`. Agent runner and sessions: time limit, plus refusing a model name that an agent would read as a flag: `src/providers/run.ts:99, 134-143`, `tests/model-name.test.ts` | Queue jobs table is never used outside tests (`src/storage/db.ts:94`) |
| §8b To add: depth, exchange, loop, run budget, replanning, tool-call limits, stop button | Not built | — | All; stop button is **(UI)** |
| §9 Command sandbox | Not built (later phase by the ADR) | — | — |
| §10 Data use | Built (nothing to build) | No telemetry or upload code in `src/` | — |

### Action items

| # | Item | Status | Evidence / covered by |
|---|---|---|---|
| 1 | Capability tags + `kind`; OpenAI-compatible and local clients | Partly | Capabilities exist (`src/core/config.ts:41`); agent tiers mark free models (`src/routing/tiers.ts:45`); no `kind`, no new clients |
| 2 | Subscription adapters | Built for runs | 14 agents (`src/providers/registry.ts:435`), one not runnable yet (`:304`). Sessions support only agents whose conversations acp can continue (test "a session with an agent whose conversations ACP cannot follow yet is refused, pointing to acp run") |
| 3 | `HandoffWriter` | Not built | — |
| 4 | Agent Exchange | Not built | — |
| 5 | Orchestrator mode | Not built | — |
| 6 | Memory storage adapters | Partly | Local files only |
| 7 | Shared tools; `acp mcp`; knowledge export | Partly | MCP server built; export replaced by `acp sync` |
| 8 | Design import pipeline | Not built | `acp import` is a different feature (see §6) |
| 9 | Tracing and evals | Not built | — |
| 10 | Mark deferred scope in `docs/product/acp-v0.6.md` | Not done | Its "Explicitly deferred" list (line 137) does not mention organizations or tenancy |
| 11 | Fourth agent via its official agent protocol | Partly | Its CLI is in the registry (`src/providers/registry.ts:216`), started as a CLI, not through an agent protocol; it has no read-only mode, so it runs only with `--edit` (`src/providers/run.ts:103-105`) |
| 12 | Container sandbox | Not built | — |
| 13 | Name | Done, now conflicts | See Q1 |
| 14 | Free models through OpenCode by default | Partly | Routing tries free models first and the built-in small tier includes a free OpenCode model (`src/routing/route.ts:80-83`, `src/routing/tiers.ts:45`); bare-API path unchanged |
| 15 | Parallel runner + serial merge queue | Partly | Parallel sessions built (ADR-0009); no merge queue |
| 16 | Free-models guide in onboarding | Partly | `docs/guides/free-models.md` exists; not shown in any onboarding |
| 17 | LICENSE | Done | `LICENSE` |
| 18 | Secret, dependency, static, slop checks as merge gates | Not built | — |
| 19 | Diff view, in-app PR review, review guides | Not built **(UI)** | — |
| 20 | Vendor reviewers, lint rules, context budget, size labels, prompt evals | Partly built | Pull request size labels: `.github/workflows/pr-size.yml`; the other gates remain planned |
| 21 | Depth/exchange/loop/run/replan/tool-call limits, stop button | Not built | Stop button **(UI)** |
| 22 | Plan usage windows used by routing | Partly | Built for the agents that report usage; see §2 |
| 23 | Patch report shape | Partly | Pull request template only: `.github/pull_request_template.md` |

### Where ADR-0007 conflicts with the confirmed direction

- "Plain ACP account" (line 35) vs ADR-0008 §9a "acp works with no account".
  Q2.
- Item 13 and the uppercase "ACP" throughout vs "written lowercase acp". Q1.
- §1 lists API models before local models and makes subscription agents the
  orchestrators; the direction leads with "use every plan you have". The
  wording agrees; the ADR's ordering of the work (§2 before §3) does not say
  which comes first. No question needed.
- "Supersedes for now" (lines 397-400) defers GitHub OAuth and tenancy.
  The OAuth code is now removed; tenancy is still live code. Q6.

## ADR-0008 — Repository, CI, previews and distribution

### Sections

| Section | Status | Evidence | Missing |
|---|---|---|---|
| §1 Branch flow; checks are the gate; the team merges into `dev` (amended) | Built | `.github/workflows/branch-flow.yml`; team and vouch lists `.github/TRIAGE_EXEMPTIONS.td`, `.github/VOUCHED.td`; trust, size and limit labels `pr-vouch.yml`, `pr-size.yml`, `pr-limits.yml` with rules in `.github/scripts/pr-rules.cjs`; tests in `tests/pr-rules.test.ts` | Rulesets are repository settings and cannot be checked from code. Open-PR limits only log until `PR_LIMITS_ENFORCE` is set |
| §2 CI: typecheck, build, tests, PR template | Built | `.github/workflows/ci.yml:20-35`; also `sync --check` (line 35) | — |
| §2 Docker build and smoke test | Built | `.github/workflows/ci.yml:37-60`; `Dockerfile:26` health check | — |
| §2 Pull request size labels | Built | `.github/workflows/pr-size.yml` | — |
| §2 Secret scanning, dependency audit, CodeQL, context budget | Not built | — | All |
| §2 Actions pinned to a commit SHA | Built | Every `uses:` is a full SHA with the version in a comment, for example `.github/workflows/ci.yml:25-26`, `pages.yml:28` | — |
| §3 Website preview per PR; Docker image per PR | Not built; conflicts | The site is published to GitHub Pages from `main` only: `.github/workflows/pages.yml:4-8` | Per-PR previews. Q7 |
| §4 Docker: health check, compose, CI smoke | Built | `Dockerfile:26`, `compose.yaml`, `ci.yml:37-60` | GHCR images |
| §5 Electron desktop app, signing | Partly built | `desktop/` builds unsigned installers for every OS and architecture in CI (`.github/workflows/desktop.yml`); signing and notarisation wait for accounts (ADR-0010) | All |
| §6 Download page with OS detection, install commands | Not built **(UI)** | `site/index.html` is a landing page; test "only install steps that work today are shown" | Download page |
| §7 Issue forms, labels, report form | Not built | No `.github/ISSUE_TEMPLATE/`; no `SECURITY.md` | All; report form is **(UI)** |
| §8 Git host view | Not built **(UI)** | — | All |
| §9 Plan limits; patch report | Partly | PR template has the shape | See ADR-0007 items 22, 23 |
| §9a Optional account | Not built | The older dashboard's GitHub sign-in was removed with that dashboard; acp has no account of its own | Q2 |
| §9b One thread for chat and code, no mode switch | Not built **(UI)** | No thread model in `src/`. Agent runner has `ask`/`edit` modes: `src/providers/registry.ts:18` | Q9 (plan-first) |
| §9b-1 Thread controls on task rows | Not built **(UI)** | Prototype only; test "the thread header holds a status line and no Stop, Resume or Review control" | — |
| §9c Where plan usage comes from | Partly built | Agent-reported only, never counted or guessed by acp (`src/usage/readings.ts:1-7`): Codex app server and session log, Claude Code status line (`src/usage/probes.ts:67, 122`, `src/usage/readings.ts:98`) | The fourth agent's quota service; rate-limit estimates for API models |
| §9d Checkpoints stay | Built | SQLite checkpoints: `src/storage/db.ts:78-79`; file checkpoints: `src/memory/local.ts:86-103`; session checkpoints: `src/sessions/checkpoint.ts:50`, stored with the session (`src/sessions/store.ts:64-71`) | Timeline view **(UI)**; see Q8 |
| §9e One acp server injected into every agent session | Partly | MCP server over stdio: `src/mcp/server.ts`; test "the mcp command speaks the protocol on standard output and nothing else" | Not attached to agents `acp run` or a session starts (`src/providers/run.ts:143` passes no MCP configuration); no hand-off, activity or design-library tools |
| §9f Memory = knowledge + task progress | Built | `src/memory/store.ts`, `src/memory/local.ts` | — |
| §9g Layered memory in `.acp/` | Mostly built | Four layers: `src/memory/resolve.ts:15, 90-119`; narrower wins: test "sections run from broadest to narrowest so the narrower one is read last"; marked `AGENTS.md` block with hash: `src/memory/agents-file.ts:69-97`; 8 KB budget: `src/memory/agents-file.ts:33`; `@AGENTS.md` in `CLAUDE.md`: `src/memory/agents-file.ts:108`; `.acp/local/` ignored: `src/memory/store.ts:63-69`; CI check: `ci.yml:35` | Folder-level `AGENTS.md` blocks; per-tool path-rule files; 4 KB limit per rule file; an edited block becomes a proposal (today it is reported as `conflict` only, `src/memory/agents-file.ts:97`); the task layer is never filled by `acp run` or a session's first turn (`src/providers/run.ts:116-121`, `src/sessions/worker.ts:41-46` pass no checkpoint) |
| §9h Import from each harness | Partly built | Skills, slash commands, MCP servers and plugin skills: `acp import` (`src/import/scan.ts:1-7`, `src/import/import.ts:1-11`); nothing is written until confirmed by name (test "nothing is written until the person confirms"); MCP servers lose every `env` and header value (test "an MCP server keeps its names and command, and loses every secret value"); skills pass a secret-pattern check that refuses the whole skill on a match, credential-named files are left out, and everything else is copied unchanged (`src/import/import.ts:41, 88-97`; test "a skill that holds a secret is refused, and files that hold credentials are left behind") | Memory files; past chats are listed, imported read-only, shown and searched by `acp chats` and `/api/app/chats` (`src/chats/`, tests in `tests/chats.test.ts`) but not yet summarised or continued; Q10 |
| §9i Preview captures as evidence | Not built **(UI)** | — | — |
| §9j Name | Conflicts | "Agent Control Plane, shortened to ACP" | Q1 |
| §9k Design skills built in | Mostly built | Detect: `src/design/detect.ts:22`; attach to worktree and exclude from Git: `src/design/skills.ts:145`; check after a run: `src/providers/run.ts:178`; sessions attach them too: `src/sessions/worker.ts:47-50`; project setting: `src/design/skills.ts:130`; tests in `tests/design.test.ts` | Block approval on findings **(UI)**; pick a style; the task engine's review does not run the design check |
| §9l Mistake guard | Partly | Matching by path and whole-word keyword, no model call, 2 KB budget: `src/memory/resolve.ts:49-106`; tests "the guard brings in a rule whose keyword appears in the request…", "when rules exceed the budget…" | `check:` commands are shown but never run (`src/memory/resolve.ts:137`); rules are not drafted from failures (the task engine's learning loop writes candidates to SQLite, `src/core/learning.ts:9-20`, not to `.acp/` proposals); no match counts |
| §9m One server for web, desktop, terminal | Partly built | `acp start` serves the web app and its API (`src/cli/ui.ts`, `src/app/api.ts`); `acp run` does not talk to a server | Q11 |
| §9n Permission modes, fork, side chat, visual replies, secret card, cheap model, scenarios, outside agents | Mostly not built | Outside agents can use memory through MCP (built). Two of three permission modes exist as `ask`/`edit` | Rest; most are **(UI)** |
| §10 Build order | See below | — | — |

### Build order milestones (ADR-0008 §10)

| # | Milestone | Status |
|---|---|---|
| 1 | Memory core | Mostly built (gaps in §9g, §9l rows) |
| 2 | acp MCP server | Partly built (memory and checkpoints; no hand-off; not auto-attached) |
| 3 | Agent runtime | Partly built (one request per run; no threads, no task list, no approvals, no usage) |
| 4 | Web app **(UI)** | Built in `web/`, served by `acp start`; design in `design-library/candidates/app-v3/` |
| 5 | Terminal (same threads) | Not built (today's CLI has no threads) |
| 6 | Desktop app **(UI)** | Built in `desktop/`: the same web app in Electron, unsigned installers for macOS, Windows and Linux |
| 7 | Thread extras **(UI)** | Not built |
| 8 | Remote | Not built |

ADR-0008 action items 1–3 are done; 4 (GHCR), 5, 6 (context budget; size
labels are done), 7, 8, 9 (`SECURITY.md`), 10, 11, 12, 13, 14, 19, 20 are
open; 15–18 and 21 are partly done as their "(Done: …)" notes say. Item 21
is further along than its note: usage and parallel sessions have landed.

## ADR-0009 — Sessions

Added to `dev` after the first audit. Status in the ADR: Proposed.

| Section | Status | Evidence | Missing |
|---|---|---|---|
| §1 A session next to a run: named, background, own worktree and branch | Built | `src/sessions/service.ts`; tests "a session starts in its own worktree and branch and hands the turn to a background worker", "names are unique in a project, and a name the user gives is checked" | — |
| §2 Continuing the agent's own conversation | Built for three agents | `src/sessions/agents.ts:25-33`; tests "Claude Code: ACP picks the session ID up front, then resumes it", "Codex and OpenCode name their own sessions, so ACP reads the ID from their events", "a follow-up without the agent session ID is refused, never sent to the latest conversation" | Other agents are refused and pointed to `acp run` |
| §3 Status: working, needs you, done, stopped | Built | `src/sessions/store.ts:15`; test "a failed turn, a refused sign-in and a timeout each leave the session needing you, with the reason" | — |
| §4 Background, follow, stop | Built | `src/sessions/worker.ts:1-6`; tests "follow prints what is there, keeps printing while the agent works, and stops when it ends", "stopping ends the worker and its agent, and a late finish does not undo the stop" | — |
| §5 At most 3 working at once; a new turn is refused, a queued message waits | Built; conflicts | `src/sessions/service.ts:46-54`; test "at most three sessions work at once unless the limit is changed" | ADR-0007 §2 says 4 (Q14) |
| §6 Checkpoint built from recorded facts | Built | `src/sessions/checkpoint.ts:1-6, 50`; test "the checkpoint is short and names everything another agent needs to pick the work up" | The task layer of memory does not read it yet (see ADR-0008 §9g row) |
| §7 Storage in acp's SQLite file, safe across processes | Built | `src/sessions/store.ts:1-7, 64-71`; test "two sessions run at the same time and each follow-up reaches its own conversation" | — |
| §8 Server API, JSON only | Built | `src/sessions/api.ts:1-14`; tests "the API lists, starts, shows, follows and stops sessions as JSON", "the API will not start an agent for another website or a form post" | The page that shows it **(UI)** |
| §9 A visible queue per session | Built | `src/sessions/queue.ts`, `src/sessions/queue-store.ts`, `web/src/components/Queue.tsx`; tests in `tests/queue.test.ts` | Editing and moving messages in the terminal |
| Consequences: removing sessions; moving session flags into the registry | Not done | The ADR says removing sessions is not built; flags are still in `src/sessions/agents.ts` | Both |

_Judgment:_ sessions are the first piece of ADR-0008 §10 milestone 3
("threads made of tasks") that keeps state between turns. They do not run
deterministic checks or offer approval, like `acp run`.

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
    webapp["Web app (acp start)<br/>web/ + src/app/api.ts"]:::built
    desktop["Desktop app<br/>same app, native window<br/>desktop/"]:::built
  end

  user --> cli
  user --> webapp
  user --> desktop

  subgraph runner[Agent runner: acp run, acp new / send]
    size["Estimate size S/M/L, no model call<br/>src/routing/size.ts"]:::built
    route["Pick agent + model by tier and plan room<br/>src/routing/route.ts"]:::built
    usagep["acp usage: agents report plan windows<br/>src/usage/probes.ts"]:::partly
    ledger["Usage readings<br/>src/usage/ledger.ts"]:::built
    sess["Sessions: background turns, follow-ups,<br/>max 3 at once<br/>src/sessions/*"]:::built
    detect["Find agents and sign-in, acp connect<br/>src/providers/detect.ts"]:::built
    mem["Resolve memory layers + mistake guard<br/>src/memory/resolve.ts"]:::built
    skills["Detect design task, attach skills<br/>src/design/*"]:::built
    wt1["Worktree per run, acp/run-*<br/>src/git/worktrees.ts"]:::built
    vendor["One of 14 agent CLIs, request on stdin<br/>or private file, time limit, ask/edit<br/>src/providers/run.ts"]:::built
    dcheck["Design anti-pattern check<br/>src/design/check.ts"]:::built
    review1["User reads git diff;<br/>acp runs / clean / remove"]:::partly
  end

  cli --> size --> route --> detect --> mem --> skills --> wt1 --> vendor --> dcheck --> review1
  usagep --> ledger --> route
  cli --> sess --> mem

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
  cli --> patch
  planner --> router --> api
  planner --> ctx --> wt2 --> api --> det --> llm --> patch

  subgraph planned[Planned, not built]
    orch["Orchestrator mode, 0-2 agents"]:::planned
    xchg["Agent Exchange + handoff.md"]:::planned
    queue["Serial merge queue"]:::planned
    gates["Secret, dependency, static checks"]:::planned
    trace["Tracing and evals"]:::planned
    sandbox["Command sandbox"]:::planned
  end

  vendor -.-> orch
  orch -.-> route
  orch -.-> xchg
  sess -.-> xchg
  review1 -.-> gates -.-> queue

  subgraph storage[Storage]
    files[".acp/knowledge.md, .acp/rules/<br/>committed"]:::built
    local[".acp/local/: checkpoints, proposals<br/>ignored by Git"]:::built
    usermem["data dir: memory/user.md"]:::built
    sqlite["SQLite: tasks, checkpoints, findings,<br/>patches, model health,<br/>tenancy and OAuth tables"]:::partly
    sqlite2["SQLite, same file: sessions, turns,<br/>session checkpoints, agent_usage"]:::built
    agentsmd["AGENTS.md / CLAUDE.md<br/>generated block, acp sync"]:::built
  end

  mem --> files
  mem --> usermem
  mcpc --> local
  mcpc --> files
  files --> agentsmd
  engine --> sqlite
  sess --> sqlite2
  ledger --> sqlite2
```

Green is built, yellow is built with a gap named in the tables above,
grey dashed is planned.

In words:

- **Clients.** The `acp` command is the only finished client. Its
  everyday words run the agent runner, memory and skills commands. `acp
  start` serves the web app: threads, review and approval, agents, usage
  and memory, over sessions. The MCP server lets any agent read memory and write
  checkpoints and rule proposals.
- **Orchestrator.** There is no orchestrator in the ADR-0007 sense. The
  task engine's `Orchestrator` class (`src/agents/orchestrator.ts:24`)
  runs a fixed four-step graph with API models.
- **Router.** Two routers. API models (task engine): role, capability and
  health. Agents (`acp run`): request size → tier → a model that is ready,
  free models first, plans with more room first, from stored usage
  readings. The person can still name the agent or model.
- **Agent runtime.** Both engines give each unit of work its own worktree
  and branch (`acp/<id>`). Only the agent runner starts the user's own
  agents, either as a one-off run or as a named session that keeps its
  agent conversation and runs in the background.
- **Review and evidence.** The task engine runs deterministic checks, then
  the LLM reviewer. The agent runner runs the design check only.
- **Approval and merge.** The task engine has validate → approve → apply
  into the task worktree. Neither engine merges into the user's branch;
  there is no merge queue.
- **Memory.** User (data folder) → project (`.acp/knowledge.md`) → path
  rules (`.acp/rules/`) → task (checkpoints). Narrower wins. Rules are
  chosen by path and keyword within 2 KB.
- **Storage.** Committed files for project and rules, plus imported
  skills and `.acp/mcp.json`; `.acp/local/` for checkpoints and proposals;
  one SQLite file for the task engine, sessions and usage readings.

## Build order for what remains

Ordered from ADR-0001 onward, then by dependency. "Status" says what has
landed on `dev` since the first audit ("—" means nothing yet). **(UI)** items wait for Henry to
agree the design.

| # | Item | ADR | Depends on | Status | UI |
|---|---|---|---|---|---|
| 1 | Decide the relation between the task engine and the agent runner (Q12) | 0004, 0006, 0007 | — | — | |
| 2 | One API client interface; make the task engine pick a client by `provider` | 0003 | 1 | — | |
| 3 | Mark 404/410 unavailable on real runs; use `effort` in routing; real reviewer fallback | 0006 | 2 | Still open: agent routing landed separately (Q15) | |
| 4 | Deterministic checks and the patch-report shape for `acp run` results | 0004, 0007 §8a | 1 | — | |
| 5 | Pass the task checkpoint into `acp run` memory; finish §9g gaps (folder blocks, per-tool rule files, edited block → proposal) | 0008 §9g | — | — | |
| 6 | Mistake guard: run `check:` rules in review; draft rule proposals from failures; match counts | 0008 §9l | 4 | — | |
| 7 | Attach the MCP server to agents acp starts; add hand-off tool | 0008 §9e | — | — | |
| 8 | Agent registry: `kind`, capabilities, OpenAI-compatible and local clients | 0007 #1, #2, #11 | 2 | 14 agents landed; `kind` and acp's own API/local clients remain | |
| 9 | Skills and plugins import; harness memory import (§9h) | 0007 §6, 0008 §9h | — | Skills, commands, MCP servers landed; memory import remains | |
| 10 | Per-agent plan usage readings | 0007 #22, 0008 §9c | 8 | Landed for agents that report usage; others remain | |
| 11 | Task-size routing across plans | 0007 §2 | 8, 10 | Landed | |
| 12 | Several runs at once; serial merge queue with re-run checks | 0007 #15 | 4 | Parallel sessions landed (ADR-0009); merge queue remains | |
| 13 | Deterministic `handoff.md`, Agent Exchange, readback guard | 0007 #3, #4 | 5, 7 | — | |
| 14 | Orchestrator mode, `@agent` | 0007 #5 | 11, 13 | — | |
| 15 | Guard rails: depth, exchange, loop, run budget, replanning, tool calls | 0007 #21 | 13, 14 | — | |
| 16 | Merge gates: secret scan, dependency audit, static analysis, slop checks | 0007 #18, 0008 §2 | 4 | — | |
| 17 | CI: context budget, security checks, GHCR | 0008 §2, §4 | — | Pinned actions and size labels landed | |
| 18 | Tracing and golden-task evals | 0007 #9 | 14 | — | |
| 19 | Storage choice: folder or own database; history log | 0007 #6 | — | — | |
| 20 | One server with threads (plan-first option) behind web, terminal, desktop | 0008 §9m | 1, 12 | Sessions and usage API landed on the existing server | (UI) for the web app |
| 21 | Web app: thread, task rows, review, usage, diff view, stop button | 0008 §10.4, 0007 #19 | 20 | — | (UI) |
| 22 | Desktop app and signing | 0008 §5 | 21 | — | (UI) |
| 23 | Thread extras: forks, side chat, visual replies, captures, secret card | 0008 §9n, §9i | 21 | — | (UI) |
| 24 | Website: downloads, previews; issue forms; report form; `SECURITY.md` | 0008 §3, §6, §7 | — | — | (UI) for pages and form |
| 25 | Git host view | 0008 §8 | 21 | — | (UI) |
| 26 | Command sandbox | 0007 §9 | 13 | — | |
| 27 | Optional account, remote, phone | 0008 §9a, §10.8 | 22 | — | (UI) |

Housekeeping that needs a decision first: remove or keep the tenancy code
(Q6); update `docs/product/acp-v0.6.md` (ADR-0007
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
- **Q5 — GitHub sign-in.** Settled: removed together with the older
  dashboard that offered it.
- **Q6 — Organizations and tenancy.** Tables and contracts for
  organizations, memberships, audit and usage (`src/storage/db.ts:35-41`,
  `src/storage/contracts.ts`) are kept but unused outside tests. Usage
  tracking chose its own `agent_usage` table (`src/usage/ledger.ts:26`)
  instead of `usage_records`. Remove the old tables and contracts, or keep
  them?
- **Q7 — Website previews.** ADR-0008 §3 names per-PR previews on a hosted
  pages service; the repository publishes `site/` from `main` to GitHub
  Pages (`.github/workflows/pages.yml`). Which is the plan of record, and
  should §3 be rewritten to match where the site is actually served?
- **Q8 — Three checkpoint stores.** The task engine keeps checkpoints in
  SQLite; the MCP server keeps one file per task in `.acp/local/`; sessions
  keep theirs with the session in SQLite (`src/sessions/store.ts`). Should
  they become one, and which? Agent Exchange (build item 13) needs one
  answer.
- **Q9 — Plan-first.** The direction says every thread works on code with
  a plan-first option. ADR-0008 §9b says a question gets an answer and a
  request becomes tasks, with no mode switch. Is "plan first" a per-thread
  setting, a per-request choice, or the default? (Blocks item 20; the UI
  part waits for the design.)
- **Q10 — Memory import.** `acp import` brings in skills, commands and MCP
  servers, but not each harness's memory files or past chats (ADR-0008
  §9h). Is memory import still wanted, and as its own item?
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
- **Q14 — How many at once.** ADR-0007 §2 says 4 running tasks by default;
  ADR-0009 §5 and the code say 3 sessions (`src/sessions/service.ts:46`).
  Which number should both ADRs state?
- **Q15 — Two model registries.** ADR-0006's profiles serve the task
  engine; agent tiers in `src/routing/tiers.ts` (overridable by
  `.acp/routing.json`) serve `acp run`. Should ADR-0006 be amended to
  describe the agent tiers, or should the two become one registry?
- **Q16 — ADR-0009 status.** ADR-0009 is still "Proposed" though all nine
  sections are built and tested. Accept it as written?
