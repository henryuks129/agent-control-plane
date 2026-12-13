# Proposal: the learning loop (how mistakes become rules)

**Status:** For discussion. Nothing here is decided or built.

## Terms used once

- **Finding:** one problem a review found in an agent's work (a failed test,
  duplicate code, a design mistake). It has evidence and a category.
- **Rule:** a short Markdown file in `.acp/rules/` that says which files it
  applies to (`paths:`) and what to do there. Agents receive the rules that
  match the files they are about to change.
- **Mistake guard:** the step before a task starts that picks the few rules
  that match this task (ADR-0008 §9l).
- **Token:** the unit models are billed and limited by. Every rule shown to an
  agent costs tokens on every task it is shown in.

## The problem

acp should learn from its agents' mistakes so the same mistake is not made
twice, without filling every task with old advice (cost) and without changing
anything the person has not approved (AGENTS.md rule 9 and the product
promise). Today there are two separate learning paths that do not meet, and
the parts that keep the list short are not built.

## What exists today

### Path A: review findings stored in the database (older)

1. A review produces findings. The orchestrator hands them to `LearningLoop`
   after a failed deterministic review, an LLM review and an external review
   (`src/agents/orchestrator.ts:137`, `:147`, `:156`, `:212-214`). An agent
   that fails on every model is also recorded as a finding
   (`src/agents/runtime.ts:69`).
2. `LearningLoop.ingest` saves each finding as a "lesson" and adds a
   "learning iteration" with a candidate rule (`src/core/learning.ts:9-21`).
3. Only three categories get a candidate rule, and the text is fixed, not
   written from the evidence: `duplicate`, `design`, `dead-code`
   (`src/core/learning.ts:12-18`). Every other category (bug, security,
   performance, testing, other) is stored with no rule.
4. A person approves with `acp learning:approve <TASK-ID> <iteration>`
   (`src/cli/command.ts:54`), which sets `approved=1` in SQLite
   (`src/storage/db.ts:106-111`, `src/core/learning.ts:31-34`).
5. Nothing reads an approved iteration back. It is never written to
   `.acp/rules/`. `approvedLessons()` (`src/storage/db.ts:112`) reads the
   `lessons` table, whose `approved` flag nothing sets, and nothing calls it.
   The context router looks for `knowledge/lessons/README.md`
   (`src/context/router.ts:17`), a file that does not exist in this
   repository. So in practice, approving here changes what no agent sees.
6. The "upgrade" engine groups findings by category and severity and proposes
   an improvement, but never promotes one on its own (`src/core/upgrades.ts:5-10`).
   The protocol says repeated findings should raise confidence and
   contradicting evidence should block promotion (`docs/protocols/learning.md:9`);
   only the grouping exists.

### Path B: rules proposed by agents (newer, the one agents actually feel)

1. Any agent connected to `acp mcp` can call `memory_propose_rule` with a
   name, paths and a body (`src/mcp/server.ts:99-125`). Its description tells
   the agent to do this "after fixing a mistake that could be made again".
2. The proposal is scanned for secrets and saved to
   `.acp/local/proposals/`, which Git ignores (`src/memory/local.ts:24-27`,
   `:45-57`).
3. The person lists proposals with `acp proposals` and accepts one with
   `acp accept <name>`, which moves the file into `.acp/rules/`
   (`src/memory/cli.ts:63-81`, `src/memory/local.ts:68-77`). Accepting never
   overwrites a rule a person already wrote (`src/memory/local.ts:72-74`).
4. Before work, `memory_get` gives the agent only the rules whose paths or
   keywords match (`src/memory/resolve.ts:62-77`). Matching uses no model, so
   it costs nothing and gives the same answer every time.
5. Rules share a 2 KB budget per task (`src/memory/resolve.ts:49`). A rule is
   shown whole or not at all (`:97-103`); the names of the rest are listed so
   the agent can open them. A rule with `learned-from:` ranks above general
   advice (`:84-85`) and is labelled "Past mistake ... Do not repeat it"
   (`:133`). A rule with a `check:` command says it is enforced; one without
   says "Advice only" (`:137`).

### Not built

- Counting how often a rule was shown and how often its check caught
  something, and proposing removal of rules that never match (ADR-0008
  §9l, line 447). Nothing prunes rules today.
- Drafting a rule automatically when a check fails or a patch is rejected
  (ADR-0008 §9l, line 444). Today only an agent that chooses to call
  `memory_propose_rule` creates one.
- Running a rule's `check:` command during review. The field is parsed
  (`src/memory/rules.ts:22`) and shown, but review does not run it.
- Merging near-duplicate proposals. Two agents proposing the same lesson
  produce two files.

## Options

### Option 1: keep agent proposals only (Path B), retire Path A

Agents propose; the person accepts; rules live in Git. Path A's tables stay
as history for review findings but stop pretending to produce rules.

- **Token cost:** lowest. Only accepted, matching rules are shown, inside 2 KB.
- **Privacy:** good. Proposals stay on the machine until accepted, then are
  reviewed in a pull request like code.
- **Effort:** small (remove or relabel the unused approval command, add
  pruning counts).
- **What breaks / risk:** learning depends on the agent remembering to
  propose. Mistakes caught by review but not noticed by the agent are lost.

### Option 2: one pipeline — review findings draft proposals into the same inbox

When a deterministic check fails, or the person rejects a patch and a fix
follows, acp drafts a proposal from the evidence (paths of the changed files,
the failing command as `check:`) and drops it into `.acp/local/proposals/`
beside agent proposals. Same inbox, same `acp accept`. Path A's fixed texts
are dropped.

- **Token cost:** the same at run time (only accepted rules are shown).
  Drafting can be done with no model (from paths and the failing command), or
  with a cheap model to word it, which costs a little per failure.
- **Privacy:** the draft quotes evidence; it must pass the same secret scan.
- **Effort:** medium.
- **What breaks / risk:** more proposals means more for the person to review.
  Needs a rule such as "only after the same mistake happens twice" to avoid
  noise.

### Option 3: automatic promotion with a trial period

Like Option 2, but a proposal seen N times applies on its own as "on trial"
until the person accepts or rejects it.

- **Token cost:** higher; unreviewed rules enter tasks.
- **Effort:** medium to large.
- **What breaks:** conflicts with "nothing applies until the person
  approves" (AGENTS.md rule 9 spirit, `docs/protocols/learning.md:7`).
  Listed for completeness.

### Pruning (applies to any option)

- **(a) Count and suggest:** record per rule when it was shown and when its
  check failed. A rule not matched in, say, 90 days or 100 tasks is proposed
  for removal. The person decides. This is what ADR-0008 §9l already says.
- **(b) Hard cap:** a maximum number of rules per path, oldest suggested for
  merge when exceeded.
- **(c) Nothing automatic:** the person prunes by editing `.acp/rules/`.

## Recommendation (my judgment, not a decision)

Option 2 with pruning (a). It keeps one inbox and one approval command, it
catches mistakes the agent itself did not notice, and it adds no cost at run
time because only accepted rules are shown. Path A's fixed rule texts should
go, because approving them today has no effect, which is misleading.
Drafting should start with no model call (paths plus failing command), so it
stays free and repeatable like the rest of the memory code
(`.acp/rules/memory-module.md`).

## Questions for Henry

1. Should Path A (database lessons and `acp learning:approve`) be retired,
   kept only as a history of findings, or wired up to write real rules?
2. Who may create a proposal: only agents, only acp from review evidence, or
   both?
3. What counts as "the same mistake again" before acp drafts a rule: once,
   twice, or a number you set per project?
4. When a draft needs wording, may acp call a cheap model to write it, or
   must drafting stay model-free?
5. For pruning, which signal: "not shown for N days", "not shown for N
   tasks", or "check never failed"? What N?
6. Should acp ever remove a rule itself, or only ever suggest removal?
7. Is 2 KB per task still the right budget for rules, or should it be a
   setting per project?
8. Should acp run a rule's `check:` command during review, and if that check
   fails, block the merge or only warn?
9. Personal rules (ADR-0008 §9l mentions they stay in the user layer): should
   the same inbox handle them, or are they written by hand only?
