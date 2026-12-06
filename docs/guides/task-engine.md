# Older task engine

ACP began as a task engine with two-word commands (`acp task …`,
`acp patch …`). It still works and is described below. Its groups: task,
project, patch, review, upgrade, learning, model, media, worktree.

## Capabilities (v0.3–v0.5)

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

## Cost

ACP itself has no subscription requirement. NVIDIA/API usage and optional external tools are separate costs/limits.

## Command line

```bash
acp task create tasks/TASK-0001.json
acp task plan TASK-0001
```

The initial implementation deliberately uses Node built-ins for storage and the UI so ACP has no required runtime framework subscription or hosted service.

## Recursive learning and upgrade loop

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

## v0.4 patch gate

Builder output is stored as a patch artifact. ACP will not apply it automatically: validate it against the task scope and current worktree, inspect it, then approve and apply it explicitly.

```bash
acp patch list <TASK-ID>
acp patch validate <TASK-ID> <PATCH-ARTIFACT-ID>
acp patch show <TASK-ID> <PATCH-ARTIFACT-ID>
acp patch approve <TASK-ID> <PATCH-ARTIFACT-ID>
acp patch apply <TASK-ID> <PATCH-ARTIFACT-ID>
```

## v0.5 local project onboarding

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

## v0.4 graph and test gate

Custom task graphs are checked for duplicate IDs, missing dependencies, self-dependencies and cycles before execution. The `test` node is a dedicated deterministic worker: it runs typecheck, build and tests, then saves command evidence as an artifact. The reviewer graph node only opens the review gate; ACP performs its authoritative deterministic and optional LLM review once after the graph completes.

The local dashboard exposes the same human patch gate. Start it with `acp start`, choose a task, validate a patch, inspect the result, approve it, and only then use Apply. Apply always revalidates the patch against the worktree.

External review is optional. Set `CODERABBIT_ENABLED=true` and set `CODERABBIT_COMMAND` to the complete command you want ACP to run; then use `acp review external <TASK-ID>`. ACP stores its evidence and does not enable or contact an external review service by default.


## v0.3.1 recursive learning release

v0.3.1 adds the first concrete upgrade-iteration engine. Review evidence is clustered into bounded candidate upgrades, linked through parent IDs, and moved through an explicit lifecycle: candidate → approved → applied → validated (or rejected/rolled back). The loop is deliberately evidence-backed and approval-gated.
