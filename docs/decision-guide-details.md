# Decision guide: details

The options, benefits and drawbacks behind each line of the one-page
[decision guide](decision-guide.md). Write your answers there, not here.

Each entry has: the question, what it means (with a file and line or a
proposal section to check), two to four options with their benefit and
drawback, a recommendation (a suggestion only), and what it ties to.

Entries keep their original ids so links from older documents still work:
Q1-Q13 come from `docs/architecture/adr-status.md` (lines 399-454); LL, SB,
NS and BR come from the four files in `docs/proposals/`. Part 6 holds the
questions added after the first version. Where something has been decided
or discussed since, the entry starts with an **Update** line.

## Words used on this page

- **ADR (Architecture Decision Record):** a short file in `docs/decisions/`
  that records one decision and why it was made.
- **Agent:** a coding assistant that reads and changes code, such as the
  command-line tools acp starts for you.
- **Agent runner:** the part of acp behind `acp run` and `acp new`. It starts
  your own agent tools in a separate copy of the project and lets them work.
- **Task engine:** an older part of acp behind the hidden `acp task …`
  commands. It plans a fixed sequence (research → build → test → review),
  calls models over an API, and has its own review and approval steps.
- **API:** a way for one program to call another over the network. "API
  models" are models acp calls directly with a key, not through an agent tool.
- **Worktree:** a second working copy of the same Git repository, on its own
  branch, so an agent's changes stay apart from yours until you accept them.
- **Checkpoint:** a short note of where a piece of work stands, so it can be
  picked up again later.
- **MCP (Model Context Protocol):** the standard way agents call outside
  tools. `acp mcp` is acp's own tool server (memory and checkpoints today).
- **Server:** a program that keeps running and answers requests from other
  programs, such as a web page or the terminal.
- **SQLite:** a small database kept in one file, `.data/acp.sqlite`.
- **Token:** the unit models are billed and limited by. Anything shown to a
  model costs tokens.
- **Rule:** a short file in `.acp/rules/` that tells agents what to do when
  they change certain files.
- **Mistake guard:** the step before a task that picks the few rules that
  match it (ADR-0008 §9l).

---

## Part 1 — Where old ADRs disagree with newer decisions (Q1-Q13)

Source: `docs/architecture/adr-status.md`, lines 399-454.

### Q1 — Name

**Update.** In the one-page guide this is merged with Q3 as one wording pass over the ADRs.

**The question.** Should every document and screen write the name as
lowercase "acp", and is "Agent Control Plane" still the long name?

**What it means.** ADR-0007 item 13 says write "ACP — Agent Control Plane" in
full (`docs/decisions/ADR-0007-shared-memory-and-tiered-orchestration.md:419`),
because "ACP" alone is also the Agent Client Protocol
(`docs/product/naming.md:3-8`). ADR-0008 §9j says "shortened to ACP". The
newer direction is lowercase "acp". Today the old dashboard still shows
"ACP · Agent Control Plane" (`src/cli/ui.ts:56`) and `AGENTS.md` is titled
"Agent Control Plane".

**Options.**
1. **Lowercase "acp" everywhere, "Agent Control Plane" kept as the long name
   on first mention.** Benefit: one spelling, and the long name still
   separates it from the protocol. Drawback: one pass over ADRs, `AGENTS.md`,
   `.acp/knowledge.md`, the site and the dashboard text.
2. **Lowercase "acp" only; drop the long name.** Benefit: shortest. Drawback:
   loses the clarification that `naming.md` gave for the clash with the
   protocol name.
3. **Keep "ACP" in capitals as the ADRs say.** Benefit: no edits. Drawback:
   contradicts the direction you already gave.

**Recommendation.** Option 1. It matches the lowercase direction and keeps
the reason `naming.md` gave for writing the long name.

**Depends on / affects.** Nothing waits on it for code. It decides the
wording of the ADR rewrite pass (with Q2, Q3, Q4). A rename before launch
(`docs/product/naming.md`) would replace this answer.

**Your choice:** ______

### Q2 — Account

**The question.** Is an account needed to use acp today, optional, or only
later?

**What it means.** ADR-0007 says "Plain ACP account. No GitHub sign-in and no
organizations in this phase" (ADR-0007 line 35). ADR-0008 §9a says acp works
with no account, and an account comes later for remote use. Example: today you
can run `acp run` with no sign-in at all; the only sign-in that exists is the
Git-host sign-in in the old dashboard (see Q5). The audit proposes this wording
for ADR-0007 line 35: "No account is needed to use acp locally. A plain account
(no organizations) comes with remote access."

**Options.**
1. **Accept the proposed wording: no account locally, a plain account later
   for remote use.** Benefit: matches what the code does now and ADR-0008.
   Drawback: none for now; the account design waits for the remote work.
2. **Account required from the start.** Benefit: one identity for later sync.
   Drawback: needs a sign-in service, which costs money and runs against
   "free, local-first" (ADR-0001).
3. **Optional account now (for backups or sync, see SB4).** Benefit: an early
   answer to the wiped-computer risk. Drawback: you would have to run and pay
   for a service now.

**Recommendation.** Option 1. It matches the code and ADR-0008, and nothing
planned in the next steps needs an account.

**Depends on / affects.** Same decision as Q5 and Q6. Affects SB4 (whether
backup needs an account) and build order item 27 ("Optional account, remote,
phone").

**Your choice:** ______

### Q3 — First provider

**Update.** Routing has landed (#23): small tasks go straight to a right-sized model through acp's fixed rule, with no planner model call; only big tasks go through a planner. That supports the rewording. Merged with Q1 in the one-page guide.

**The question.** Should ADR-0003 be reworded from "NVIDIA is the initial
provider" to "The user's own agents and plans come first; API models are
workers"?

**What it means.** A *provider* is the company whose model answers. When
ADR-0003 was written, acp called one company's models over an API. Now the
everyday command, `acp run`, starts the agent tools you already pay for
(`src/providers/registry.ts`). The ADR text no longer describes what acp
leads with.

**Options.**
1. **Yes, reword as proposed.** Benefit: the ADR matches the direction "use
   every plan you have". Drawback: none; it is a text change.
2. **Reword, and also say which API providers are supported.** Benefit: more
   precise. Drawback: that list goes out of date as the agent-onboarding work
   adds agents.
3. **Leave it.** Drawback: a reader is misled about what comes first.

**Recommendation.** Option 1. It is a wording fix with no code effect.

**Depends on / affects.** Part of the ADR rewrite pass with Q1, Q2 and Q4.
Q12 decides whether the API path is a separate engine at all.

**Your choice:** ______

### Q4 — Default models

**Update.** Folded into Q12. These defaults are used only by the task engine, so the question goes away if Q12 retires it.

**The question.** ADR-0006 and the code list different default models; which
one should change?

**What it means.** ADR-0006 lists a different model for each role: builder,
reviewer, researcher (`docs/decisions/ADR-0006-model-registry-health-and-routing.md:16-18`).
The code uses the same model for all three
(`src/core/config.ts:41-43`). These defaults are only used by the task engine
(see Q12), not by `acp run`.

**Options.**
1. **Update the ADR to match the code.** Benefit: the code is what was tested.
   Drawback: one model reviewing its own role's work is weaker review.
2. **Update the code to match the ADR.** Benefit: a different reviewer model
   catches different mistakes. Drawback: needs a check that those models still
   answer.
3. **Remove fixed defaults from the ADR and point to `src/core/config.ts`.**
   Benefit: the ADR never goes stale again. Drawback: the reason for each
   choice is no longer written down.

**Recommendation.** Decide Q12 first. If the task engine is retired, choose
Option 3, because the defaults would no longer matter. If it stays, choose
Option 2: a different reviewer model catches different mistakes.

**Depends on / affects.** Depends on Q12. Same group as Q12, LL1.

**Your choice:** ______

### Q5 — Git-host sign-in

**The question.** The old dashboard still offers "sign in with GitHub"; should
it be removed now, hidden, or kept until the web app replaces the dashboard?

**What it means.** `acp start` opens an older dashboard that has sign-in pages
(`src/cli/ui.ts:74-86`, `src/auth/github.ts`) and stores sign-in sessions and
encrypted keys in SQLite (`src/storage/db.ts:42-47`). ADR-0007 says no such
sign-in in this phase. Since the audit, the sessions feature added its own
API to the same server (`src/cli/ui.ts:64`, `:72`), so the server itself must
stay; only the sign-in routes are in question.

**Options.**
1. **Remove the sign-in now** (routes, `src/auth/github.ts`, its tables).
   Benefit: less code to secure, matches ADR-0007. Drawback: the old
   dashboard's project linking and key setup pages stop working.
2. **Hide it** (keep the code, remove the buttons). Benefit: quick and
   reversible. Drawback: code that holds tokens stays in the product,
   unused but still to maintain.
3. **Keep it until the web app exists.** Benefit: no work now. Drawback: the
   product offers something a decision says it should not.

**Recommendation.** Option 1, because it stores a secret that no planned
feature needs. Keep the server, which the sessions API now uses.

**Depends on / affects.** Same decision as Q2 and Q6. Affects Q12 (the old
dashboard drives the task engine).

**Your choice:** ______

### Q6 — Organisation and tenancy tables

**Update.** Usage tracking has landed (#25) and stores readings in its own `agent_usage` table (`src/usage/ledger.ts:26`), not in `usage_records`. Option 2's reason no longer applies.

**The question.** Remove the unused organisation, membership, audit and usage
tables, or keep them so usage tracking can reuse `usage_records`?

**What it means.** *Tenancy* means one installation serving several separate
groups of people. SQLite has tables for organisations, memberships, audit
events, usage records and queue jobs (`src/storage/db.ts:35-41`), and every
project gets a default organisation column (`src/storage/db.ts:50`). Nothing
outside tests writes usage (`src/storage/db.ts:92`). The routing work that has
since landed asks usage through its own small interface,
`src/routing/usage.ts:9-18`, which does not use that table.

**Options.**
1. **Remove all of them.** Benefit: matches "no organisations for now";
   simpler database. Drawback: if organisations come back later, they are
   rebuilt.
2. **Remove organisations and memberships; keep `usage_records` for usage
   tracking.** Benefit: reuses a ready table. Drawback: it requires an
   organisation id on every row (`src/storage/db.ts:39`), which the new
   usage work would have to fake or change.
3. **Keep everything.** Benefit: no work. Drawback: unused code that suggests
   features acp does not have.

**Recommendation.** Option 1. The usage work already has its own interface,
and the table's shape assumes organisations.

**Depends on / affects.** Same decision as Q2 and Q5. Affects the
usage-tracking session's storage choice.

**Your choice:** ______

### Q7 — Website previews

**The question.** ADR-0008 §3 plans a website preview for every pull request
on a hosted pages service, but the site is published from `main` to GitHub
Pages; which is the plan of record?

**What it means.** A *preview* is a temporary copy of the website built from
a pull request, so you can look before merging. ADR-0008 §3 names Cloudflare
Pages with links like `pr-12.acp-site.pages.dev`
(`docs/decisions/ADR-0008-repository-ci-previews-and-distribution.md:99-111`).
The repository publishes `site/` only when `main` changes
(`.github/workflows/pages.yml:4-8`). Your VPS now serves runacp.com.

**Options.**
1. **Keep the current host; add previews with a separate service.** Benefit:
   no move. Drawback: two services to set up.
2. **Move to the ADR's pages service, previews included.** Benefit: previews
   come built in and free. Drawback: a new account and a DNS change.
3. **Serve previews from your own server.** Benefit: one place you control.
   Drawback: you maintain it, and preview builds run contributors' code on
   your machine.
4. **No website previews for now; rewrite §3 to say so.** Benefit: no work.
   Drawback: you review site changes by reading the code only.

**Recommendation.** Option 4 for now, then Option 2 when site changes get
frequent. Site changes are rare today, and a preview for each pull request
needs a new account.

**Depends on / affects.** Build order item 24 (website, previews). Not tied
to other questions.

**Your choice:** ______

### Q8 — Two checkpoint stores

**The question.** Checkpoints are kept in more than one place; should they
become one, and which?

**What it means.** The task engine keeps checkpoints in SQLite
(`src/storage/db.ts:22`, `:78-79`). The MCP tools keep one file per task in
`.acp/local/checkpoints/` (`src/memory/local.ts:30`, `:86`). **What changed
since the audit:** sessions now keep a third kind, a checkpoint per session
written after every turn and stored with the session in SQLite
(`docs/decisions/ADR-0009-sessions.md` §6-§7, `src/sessions/store.ts:42`).
ADR-0009 says this session checkpoint "is the input Agent Exchange will read".
Example: an agent that resumes a session through `checkpoint_read` today sees
only the file store, not the session's checkpoint.

**Options.**
1. **One store: session checkpoints, also written as a file in
   `.acp/local/checkpoints/` so the MCP tools read the same thing.** Benefit:
   one truth that every agent can read. Drawback: small change to the
   sessions module and the MCP tools.
2. **One store: the file store only.** Benefit: plain files, easy to read.
   Drawback: sessions would have to move their checkpoint out of SQLite,
   where several workers write safely at once (ADR-0009 §7).
3. **Keep all three.** Benefit: no work. Drawback: agents and the hand-off
   file read different versions of "where the work stands".

**Recommendation.** Option 1. Sessions are the newest and most used path, and
a file copy keeps the MCP tools and a future `handoff.md` reading the same
thing. The task engine's store goes away if Q12 retires it.

**Depends on / affects.** Depends on Q12. Blocks build order item 13
(`handoff.md`, Agent Exchange) and so item 14 (orchestrators).

**Your choice:** ______

### Q9 — Plan first

**Update.** The combined app design (#32, `design-library/candidates/app-v3/`) is the chosen app UI and the real web app is being built from it, so the UI part no longer waits for a design.

**The question.** Is "plan first" a setting per thread, a choice per request,
or the default?

**What it means.** *Plan first* means the agent writes a plan, you approve it,
and only then does it change code. The direction says every thread works on
code with a plan-first option. ADR-0008 §9b says a question gets an answer and
a request becomes tasks, with no mode switch. Today agents run in `ask` (read
only) or `edit` (may change files in the worktree) mode
(`src/providers/registry.ts:18-21`); there is no plan step.

**Options.**
1. **A choice per request** (a toggle beside the message box), with a
   project default. Benefit: you decide case by case; small fixes skip it.
   Drawback: one more control.
2. **A setting per thread.** Benefit: set once for a long piece of work.
   Drawback: easy to forget it is on or off.
3. **Always plan first.** Benefit: safest. Drawback: slower and costs more
   tokens on small tasks, which the router sends straight to small models.
4. **Never; keep ask/edit only.** Benefit: nothing to build. Drawback: no
   review step before big changes.

**Recommendation.** Option 1. It keeps small tasks fast and lets big ones
stop for approval. The control follows the chosen app design (#32).

**Depends on / affects.** Same group as Q11. Blocks build order item 20.

**Your choice:** ______

### Q10 — Memory import

**Update.** Merged with the new question H1 (moving a project to a new harness): both are about what memory moves between acp and an agent tool.

**The question.** Is importing each agent tool's own memory (ADR-0008 §9h)
part of the skills-import work, or a separate item?

**What it means.** Each agent tool keeps its own memory file of facts about
you or the project. §9h plans to bring those into acp's layers. **What changed
since the audit:** the skills-import pull request has landed; it imports
skills, commands and MCP server names into `.acp/` (`src/skills/`,
`docs/guides/import.md`). It does not import memory.

**Options.**
1. **Separate item, done next.** Benefit: a new person gets their existing
   memory on day one. Drawback: each tool stores memory differently, so it is
   one reader per tool.
2. **Separate item, done later.** Benefit: time goes to blocking work first.
   Drawback: new users start with empty memory.
3. **Drop §9h.** Benefit: no work. Drawback: you copy memory by hand.

**Recommendation.** Option 1 as its own item, with each import shown as a
proposal you accept, because memory changes need your approval like rules.

**Depends on / affects.** Related to LL9 (where personal rules go) and SB9
(per-person notes).

**Your choice:** ______

### Q11 — Server

**Update.** The real web app is now being built from the combined design (#32), so this answer is needed before that work goes far.

**The question.** Should `acp run` move behind a server, or keep working
without one?

**What it means.** ADR-0008 §9m says one server owns agents, worktrees, memory
and Git, and every screen (web, desktop, terminal) talks to it. Today
`acp run` starts an agent directly with no server. **What changed since the
audit:** sessions (`acp new`) run as background workers and are also served
through `/api/sessions` on the `acp start` server (`src/cli/ui.ts:64`;
ADR-0009 §8), so a server path already exists for sessions.

**Options.**
1. **Terminal works on its own; uses the server when one is running.**
   Benefit: nothing extra to start for terminal users; the web app sees the
   same sessions. Drawback: two paths to keep in step.
2. **Everything goes through the server; the terminal starts one if
   needed.** Benefit: one path, one truth. Drawback: a background process
   even for a quick `acp run`.
3. **Terminal only for now.** Benefit: least work. Drawback: delays the web
   and desktop apps.

**Recommendation.** Option 1. The sessions work already stores state in one
shared database that both paths read, so the cost of two paths is small.

**Depends on / affects.** Same group as Q9. Depends on Q12. Blocks build
order items 20-23.

**Your choice:** ______

### Q12 — The task engine

**The question.** Should the task engine's useful pieces move into the agent
runner and the rest be retired, or should it stay as the path for API models?

**What it means.** acp has two engines that share no path
(`docs/architecture/adr-status.md:33-57`). The task engine holds
deterministic review (tests, build, typecheck before a model reviews), budgets
and patch approval (`src/agents/orchestrator.ts:87-166`). The everyday
commands (`acp run`, `acp new`) use the agent runner, which runs none of those
checks. Its commands are kept out of the everyday list (`src/cli/command.ts:46-48`). Example: when an
agent finishes an `acp run`, no tests run; you read the diff yourself.

**Options.**
1. **Move review, budgets and patch approval into the agent runner; retire
   the rest.** Benefit: the checks protect the commands people actually use;
   one engine to maintain. Drawback: the biggest refactor on the list.
2. **Keep the task engine as the API-model path.** Benefit: API models keep
   their tested flow. Drawback: two engines, and the user-facing path stays
   without checks. If you choose this, also answer Q4 (its default models).
3. **Retire it without moving anything.** Benefit: least code. Drawback:
   loses the only built review and approval code.

**Recommendation.** Option 1. The checks are the product's promise ("nothing
applied without approval", AGENTS.md rule 7), and today they do not run where
people work.

**Depends on / affects.** Blocks build order items 2-4. Decides Q4, LL1 and
part of Q8. Affects LL8 (where a rule's check would run).

**Your choice:** ______

### Q13 — Two skills without a link

**The question.** Two skills named in ADR-0008 §9k, "watch" and "muse agent",
have no link; are they still wanted?

**What it means.** acp only ships skills it can pin to a reviewed source
(`design-library/skills/skills.json`). These two are listed as "not
identified … Need a link from the maintainer"
(`docs/decisions/ADR-0008-repository-ci-previews-and-distribution.md:443`).

**Options.**
1. **Give the two links.** Benefit: they can be reviewed and added.
   Drawback: none.
2. **Drop them from §9k.** Benefit: closes the item. Drawback: if they were
   wanted, they are lost until you remember them.

**Recommendation.** Option 2 unless you remember where they came from; the
list should only name things that can be reviewed.

**Depends on / affects.** Nothing else.

**Your choice:** ______

---

## Part 2 — The learning loop (LL1-LL9)

Source: `docs/proposals/learning-loop.md`. The proposal recommends "Option 2
with pruning (a)": one inbox where both agents and failed checks draft rule
proposals, with removal suggested for rules that never match.

Background in one paragraph: there are two ways acp "learns" today. **Path A**
(older) saves review findings as lessons in SQLite with a fixed rule text for
three categories (`src/core/learning.ts:9-21`); approving one changes nothing
any agent sees (learning-loop.md, "Path A" step 5). **Path B** (newer) lets an
agent propose a rule file with `memory_propose_rule`; you accept it with
`acp accept <name>` and it moves into `.acp/rules/` (`src/memory/local.ts:68-77`).

### LL1 — What happens to Path A

**Update.** Henry's direction (still open): models do not improve themselves; acp improves what they are given. acp captures corrections, rejected diffs and touch-ups, distils them into candidate lessons, you approve, only relevant lessons are loaded, and their use is measured and pruned.

**The question.** Should the database lessons and `acp learning:approve` be
retired, kept as a history of findings, or wired up to write real rules?

**What it means.** Today `acp learning:approve` sets a flag that nothing
reads. Example: you approve a lesson about duplicate code, and no agent ever
sees it.

**Options.**
1. **Retire the command; keep the tables as a history of findings.**
   Benefit: stops a misleading approval; old data kept. Drawback: the tables
   stay in the database.
2. **Retire both.** Benefit: least code. Drawback: lose review history.
3. **Wire it to write rule proposals.** Benefit: reuses existing findings.
   Drawback: the fixed texts are generic; LL2's drafting does this better.

**Recommendation.** Option 1. An approval that does nothing is misleading,
and findings history is cheap to keep.

**Depends on / affects.** Same group as Q12 (Path A lives in the task engine).
Pairs with LL2.

**Your choice:** ______

### LL2 — Who may create a proposal

**Update.** Henry's direction (still open): models do not improve themselves; acp improves what they are given. acp captures corrections, rejected diffs and touch-ups, distils them into candidate lessons, you approve, only relevant lessons are loaded, and their use is measured and pruned. That already names more sources than this question did; what stays open is whether agent proposals join them in one inbox.

**The question.** Who may propose a rule: only agents, only acp from review
evidence, or both?

**What it means.** Today only an agent that chooses to call
`memory_propose_rule` creates a proposal (`src/mcp/server.ts:99-125`).
Mistakes caught by review but not noticed by the agent are lost.

**Options.**
1. **Only agents.** Benefit: fewest proposals. Drawback: misses what agents
   did not notice.
2. **Only acp, from evidence** (a failed check or a rejected patch).
   Benefit: grounded in proof. Drawback: misses lessons agents learn while
   fixing things.
3. **Both, into one inbox.** Benefit: catches both. Drawback: more
   proposals to read (LL3 limits this).

**Recommendation.** Option 3. Both go to the same `acp proposals` list, and
nothing applies until you run `acp accept`.

**Depends on / affects.** Uses LL3 and LL4. Needs Q12 Option 1 so that checks
run in the agent runner and produce evidence.

**Your choice:** ______

### LL3 — When a mistake counts as repeated

**The question.** How many times must the same mistake happen before acp
drafts a rule: once, twice, or a number you set per project?

**What it means.** Drafting on the first failure gives more proposals;
waiting for a repeat gives fewer but slower lessons. Example: a test fails
once because of a typo; a rule about it would be noise.

**Options.**
1. **Once.** Benefit: fastest learning. Drawback: noisy inbox.
2. **Twice.** Benefit: filters one-off errors. Drawback: the mistake happens
   twice before a rule exists.
3. **A number per project, default two.** Benefit: you tune it. Drawback: one
   more setting.

**Recommendation.** Option 3 with a default of two, as the proposal suggests
("only after the same mistake happens twice").

**Depends on / affects.** Applies only if LL2 includes acp drafting. Same
group as LL6.

**Your choice:** ______

### LL4 — May a cheap model word the draft

**The question.** When a draft needs wording, may acp call a cheap model to
write it, or must drafting stay model-free?

**What it means.** A model-free draft is built from the changed file paths and
the failing command; it is free and gives the same result every time. A model
could write a clearer sentence but costs a little per failure and sends the
evidence to the model's company.

**Options.**
1. **Model-free only.** Benefit: free, private, repeatable (matches
   `.acp/rules/memory-module.md`). Drawback: drafts read like data.
2. **Model-free by default; a model if you switch it on.** Benefit: your
   choice per project. Drawback: one setting.
3. **Always use a cheap model.** Benefit: clearer drafts. Drawback: cost and
   evidence leaves the machine.

**Recommendation.** Option 2. Free and private by default, with better
wording available when you want it.

**Depends on / affects.** Same principle as SB8 and NS7 (acp calling a model
on your content by itself). Answer the three together.

**Your choice:** ______

### LL5 — Which signal prunes a rule

**Update.** Henry's direction includes "measure and prune" (see LL1); which signal and what N are still open.

**The question.** To suggest removing a rule, which signal: not shown for N
days, not shown for N tasks, or its check never failed? And what N?

**What it means.** Rules cost tokens every time they are shown, inside a
2 KB budget (`src/memory/resolve.ts:49`). A rule that never matches only takes
space in the list. Nothing counts this today.

**Options.**
1. **Not shown for N days** (e.g. 90). Benefit: simple. Drawback: a quiet
   project would lose good rules during a break.
2. **Not shown for N tasks** (e.g. 100). Benefit: follows real use. Drawback:
   needs a counter per rule.
3. **Check never failed in N tasks.** Benefit: catches rules that are shown
   but never matter. Drawback: only works for rules with a `check:`.

**Recommendation.** Option 2 with N = 100, plus Option 3 for rules with
checks. Counting by tasks follows real use, not the calendar.

**Depends on / affects.** LL6 decides what happens when the signal fires.

**Your choice:** ______

### LL6 — May acp remove a rule itself

**The question.** Should acp ever remove a rule on its own, or only suggest
removal?

**What it means.** Rules are in Git and reviewed like code. Removing one
changes what every agent sees.

**Options.**
1. **Only suggest; you remove.** Benefit: matches "nothing changes until you
   approve". Drawback: you have to act.
2. **Remove after a warning period if you do nothing.** Benefit: less work.
   Drawback: a change you did not approve.

**Recommendation.** Option 1. It keeps the product promise.

**Depends on / affects.** Same principle as LL3 and Option 3 of the proposal
(automatic promotion), which the proposal itself says conflicts with
approval.

**Your choice:** ______

### LL7 — Rule budget

**The question.** Is 2 KB per task still the right budget for rules, or
should it be a setting per project?

**What it means.** 2 KB is about 500 tokens. Rules are shown whole or not at
all; the names of the rest are listed so the agent can open them
(`src/memory/resolve.ts:97-103`).

**Options.**
1. **Keep 2 KB fixed.** Benefit: predictable cost. Drawback: a project with
   many important rules shows fewer.
2. **A setting per project, default 2 KB.** Benefit: you tune it. Drawback:
   a bigger budget costs tokens on every task.

**Recommendation.** Option 2 with 2 KB as the default; most projects never
change it, and large ones can.

**Depends on / affects.** LL5 (pruning keeps the list inside the budget).

**Your choice:** ______

### LL8 — Run a rule's check during review

**Update.** Decided since: the merge gate is now the required CI checks plus the trusted team, with no required approvals (#27, #30). So "block" here means "make it a required CI check".

**The question.** Should acp run a rule's `check:` command during review, and
if the check fails, block the merge or only warn?

**What it means.** A rule may carry a `check:` command that detects the
mistake. Today it is shown ("This is checked by …") but never run
(`src/memory/resolve.ts:137`). Example: a rule says "no `console.log` in
`src/`" with a check command; today a run can add one and nothing notices.

**Options.**
1. **Run it; block on failure.** Benefit: strongest guard. Drawback: a
   badly written check blocks good work.
2. **Run it; warn only.** Benefit: safe to start. Drawback: easy to ignore.
3. **Run it; warn by default, block if the rule says `blocking: true`.**
   Benefit: you choose per rule. Drawback: one more field.
4. **Do not run it.** Drawback: the label "checked by" stays untrue.

**Recommendation.** Option 3. New checks start as warnings, and the ones you
trust become blocking.

**Depends on / affects.** Needs checks to run in the agent runner (Q12). Same
group as BR8 (what blocks a merge). Feeds build order item 16 (merge gates).

**Your choice:** ______

### LL9 — Personal rules

**The question.** Personal rules stay in the user layer (ADR-0008 §9l, line
461); should the same inbox handle them, or are they written by hand only?

**What it means.** The user layer is one file, `<data dir>/memory/user.md`,
never inside a project (`src/memory/store.ts:97-99`). Example: "I prefer
small commits" is about you, not the project.

**Options.**
1. **Same inbox, marked "personal".** Benefit: one place to review.
   Drawback: the proposal must say which layer it targets.
2. **Hand-written only.** Benefit: simplest. Drawback: lessons about you are
   lost unless you write them.

**Recommendation.** Option 1, so every change to any layer goes through the
same accept step.

**Depends on / affects.** Q10 (memory import would also land in the user
layer).

**Your choice:** ______

---

## Part 3 — A second brain in acp (SB1-SB9)

Source: `docs/proposals/second-brain.md`. A *second brain* is a personal
collection of notes kept outside your head, linked to each other. The
proposal recommends: notes in a folder you pick, plain links plus maps you
write, agents may read on request and propose notes into an inbox, with a
private marker acp always respects.

Background: notes would be a new area, not a memory layer. Memory layers are
loaded into every task and must stay small; notes are only read when asked
for (second-brain.md, "Where a second brain would sit").

### SB1 — A feature of acp, or a connection

**The question.** Is the second brain a feature of acp, or should acp only
connect to a second brain you already keep elsewhere?

**What it means.** acp could hold its own notes area, or read a notes folder
you already keep (see Part 4).

**Options.**
1. **Connect only.** Benefit: no new storage; your notes stay where they are.
   Drawback: people without notes get nothing.
2. **acp's own notes only.** Benefit: works for everyone on day one.
   Drawback: duplicates what note keepers already have.
3. **Connect first, own notes area second.** Benefit: serves your own use
   now, everyone later. Drawback: two pieces of work over time.

**Recommendation.** Option 3. You already want your notes as a source
(notes-sources.md, "The problem"), and the same reader works for acp's own
folder later.

**Depends on / affects.** Same decision as NS1. Unlocks SB2-SB9 and NS2-NS9.

**Your choice:** ______

### SB2 — Saved items

**The question.** Should Saved items (a saved reply or highlighted part) be
notes in this same area, or a separate list?

**What it means.** "Saved" is a planned feature, not built. As notes, a saved
reply becomes a Markdown file with a link back to the chat it came from.

**Options.**
1. **Saved items are notes.** Benefit: one search finds both. Drawback:
   quick saves mix with careful notes.
2. **A separate list.** Benefit: simple bookmarks. Drawback: a second place
   to search.

**Recommendation.** Option 1, in a "Saved" folder inside the notes area, so
one search covers both and they stay apart on disk.

**Depends on / affects.** Same group as SB3, NS2, NS3 (where they land).

**Your choice:** ______

### SB3 — Default location for notes

**The question.** Where should notes live by default: inside acp's storage,
or in a folder you must pick at setup?

**What it means.** acp's storage is `.data` in the folder acp runs from
(`src/core/config.ts:82`); nothing there is backed up. A folder you pick can
live in a synced cloud folder or a Git repository, so it survives a wiped
computer.

**Options.**
1. **Inside acp storage.** Benefit: zero setup. Drawback: lost with the
   computer.
2. **A folder you must pick.** Benefit: backup comes from where you put it.
   Drawback: one more setup step.
3. **Inside acp storage, with a prompt to move it to a folder you pick.**
   Benefit: works at once and nudges toward safety. Drawback: a move step
   later.

**Recommendation.** Option 2 (the proposal's Option B). It is the cheapest
real answer to the wiped-computer risk for notes.

**Depends on / affects.** Same group as SB2, NS2, NS3. Affects SB4.

**Your choice:** ______

### SB4 — Backup

**The question.** Is the wiped-computer risk part of this work or a separate
backup proposal, and if part of it, which backup target first?

**What it means.** Everything in `.data/` and `.acp/local/` (user memory,
checkpoints, proposals, sessions, the database) is lost with the computer
(second-brain.md, "Backup"). Only what is in Git survives.

**Options.**
1. **Separate proposal.** Benefit: keeps notes work small. Drawback: the risk
   stays open longer.
2. **Part of this work; a private Git repository first.** Benefit: free,
   versioned. Drawback: you need a private repository; large files do not
   suit Git.
3. **Part of this work; a cloud-synced folder first.** Benefit: no Git
   knowledge needed. Drawback: the database file can be copied mid-write
   unless acp pauses or snapshots it.

**Recommendation.** Option 1. Notes in a folder you pick (SB3) survive a
wiped computer only if that folder is itself backed up (a synced cloud
folder or a Git repository with a remote); a plain folder on the same
computer is lost with it. Backing up the database needs its own careful
restore test.

**Depends on / affects.** Q2 (whether backup ever needs an account), SB5,
ADR-0007 §4 storage choices (build order item 19).

**Your choice:** ______

### SB5 — Encrypt backups

**The question.** Should backups be encrypted with a passphrase only you
know, even when the target is your own cloud?

**What it means.** *Encrypted* means scrambled so only the passphrase can
read it. If you lose the passphrase, the backup cannot be opened.

**Options.**
1. **Always encrypt.** Benefit: a leaked cloud account leaks nothing.
   Drawback: a lost passphrase loses the backup.
2. **Encrypt only for targets you do not own.** Benefit: simpler restores at
   home. Drawback: depends on your cloud account's security.
3. **Your choice per target, encrypted by default.** Benefit: flexible.
   Drawback: one setting.

**Recommendation.** Option 3, encrypted by default. Backups hold chat history,
which can contain private details.

**Depends on / affects.** Only matters once SB4 is answered.

**Your choice:** ______

### SB6 — May agents propose notes

**The question.** May agents propose new notes, or only read?

**What it means.** A proposed note goes to an inbox you review, like rule
proposals. Example: an agent finishes research and proposes "Summary of the
login bug".

**Options.**
1. **Read only.** Benefit: your notes stay yours. Drawback: useful summaries
   are lost.
2. **Read, and propose into an inbox.** Benefit: keeps good findings; you
   decide. Drawback: an inbox to empty.
3. **Read and write freely.** Drawback: can overwrite your writing;
   conflicts with approval.

**Recommendation.** Option 2. Same pattern as rule proposals.

**Depends on / affects.** Same group as NS2 (writing into a vault).

**Your choice:** ______

### SB7 — "Never show to agents" marker

**The question.** Should there be a marker that hides notes from agents, as a
folder, a tag, or both?

**What it means.** Anything an agent reads may be sent to the model's
company. A marker keeps personal notes out entirely.

**Options.**
1. **A folder** (everything in it is hidden). Benefit: easy to see.
   Drawback: you must move notes to hide them.
2. **A tag in the note** (e.g. `private: true`). Benefit: hide one note in
   place. Drawback: easy to forget on a new note.
3. **Both.** Benefit: flexible. Drawback: two rules to remember.

**Recommendation.** Option 3. Pair it with NS4's allow-list, so nothing is
visible until you allow a folder.

**Depends on / affects.** Same decision as NS4 and NS5.

**Your choice:** ______

### SB8 — Model calls on note content

**The question.** Should acp ever call a model on note content (summaries,
suggested links), or keep notes model-free unless an agent reads one?

**What it means.** Suggested links or summaries cost tokens and send note
text to a model's company.

**Options.**
1. **Model-free unless an agent asks.** Benefit: free and private. Drawback:
   no automatic links.
2. **Allowed if you switch it on.** Benefit: your choice. Drawback: a setting.
3. **On by default.** Drawback: notes leave the machine without a request.

**Recommendation.** Option 2, off by default.

**Depends on / affects.** Same principle as LL4 and NS7.

**Your choice:** ______

### SB9 — Notes per project or per person

**The question.** Are notes per project, per person across all projects, or
both?

**What it means.** Example: a note about how you like to name things fits
every project; a note about one client's login flow fits one.

**Options.**
1. **Per person.** Benefit: one place. Drawback: project notes mix together.
2. **Per project.** Benefit: tidy. Drawback: general notes repeated.
3. **Both: one personal area, plus optional project folders.** Benefit: fits
   both kinds. Drawback: agents must know which to search.

**Recommendation.** Option 3. It mirrors the memory layers (user, then
project).

**Depends on / affects.** Same decision as NS9.

**Your choice:** ______

---

## Part 4 — Connecting your notes, such as an Obsidian vault (NS1-NS9)

Source: `docs/proposals/notes-sources.md`. A *vault* is Obsidian's name for a
notes folder of plain Markdown files. The proposal recommends: read the
folder directly (no plugin), read-only at first, search that returns short
snippets with a separate read step, and an allow-list of folders.

Background: nothing reads notes outside the project today; `memory_search`
covers only `.acp/knowledge.md`, the rules and the user file
(`src/mcp/server.ts:84-97`). The rule-file reader already parses the `---`
header most notes use (`src/memory/rules.ts:35-67`).

### NS1 — First source

**The question.** Is Obsidian the first source, with plain Markdown folders
coming for free, or are other note apps needed early, and which?

**What it means.** Reading a vault as files also reads any Markdown folder.
Other apps each need their own connector and sign-in (notes-sources.md,
Option 3).

**Options.**
1. **Markdown folders (vaults included) only, first.** Benefit: one piece of
   code. Drawback: notes in other apps wait.
2. **Markdown plus one named app.** Benefit: covers a second group. Drawback:
   doubles the work and adds an account sign-in.

**Recommendation.** Option 1. Name any other app you use and it becomes the
next item.

**Depends on / affects.** Same decision as SB1.

**Your choice:** ______

### NS2 — Read-only or inbox folder first

**The question.** Read-only first, or should Saved items be written into the
vault from day one (into an inbox folder)?

**What it means.** Read-only means acp never changes your vault. An inbox
folder means acp writes only into one folder you name and never edits
existing notes. If the vault is synced, what acp writes syncs too.

**Options.**
1. **Read-only first.** Benefit: cannot damage the vault. Drawback: Saved
   items live in acp's own area until step two.
2. **Inbox folder from day one.** Benefit: Saved items appear in your vault
   at once. Drawback: a little more code; needs NS3 answered.
3. **Full write-back with your approval of each diff.** Benefit: most
   useful for writing. Drawback: most effort and risk.

**Recommendation.** Option 1, then Option 2 as the next step, as the proposal
suggests.

**Depends on / affects.** Same group as SB2, SB3, SB6. NS3 applies only if
you choose Option 2 or 3.

**Your choice:** ______

### NS3 — Folder name and file naming

**The question.** If acp writes into a vault, which folder name and file
naming do you want?

**What it means.** The proposal's example is `Inbox/acp/`. File names could
be the date and title, or the title only.

**Options.**
1. **`Inbox/acp/`, files named by date then title** (e.g.
   `2026-12-03 Login bug summary.md`). Benefit: sorts by time; fewer
   clashes than title alone. Drawback: longer names, and two notes with the
   same title on the same day still clash, so acp adds a short suffix
   (`… summary 2.md`) or the time (`2026-12-03 1415 …`) instead of
   overwriting.
2. **`acp/`, files named by title.** Benefit: short. Drawback: two notes with
   the same title clash.
3. **A folder and pattern you set.** Benefit: fits your system. Drawback: a
   setting.

**Recommendation.** Option 3 with Option 1 as the default.

**Depends on / affects.** Only if NS2 is Option 2 or 3.

**Your choice:** ______

### NS4 — What agents see by default

**The question.** Should agents see the whole vault by default, or nothing
until you allow folders?

**What it means.** An *allow-list* is a list of folders you allow; everything
else stays hidden.

**Options.**
1. **Nothing until you allow folders.** Benefit: private by default.
   Drawback: one setup step.
2. **Whole vault, minus private notes.** Benefit: zero setup. Drawback: one
   forgotten marker leaks a note.

**Recommendation.** Option 1. Notes are often personal, and sharing is easier
to add than to take back.

**Depends on / affects.** Same decision as SB7 and NS5.

**Your choice:** ______

### NS5 — Name of the private marker

**The question.** Should a note-level "private" marker exist, and what
should it be called?

**What it means.** A property in the note's header that hides just that
note. The proposal's example is `acp: private`.

**Options.**
1. **`acp: private`.** Benefit: clearly about acp. Drawback: tied to acp's
   name (see Q1).
2. **`private: true`.** Benefit: plain; other tools may respect it.
   Drawback: may clash with a property you already use.
3. **No note-level marker; folders only.** Benefit: simplest. Drawback: must
   move notes to hide them.

**Recommendation.** Option 1, because it cannot clash with properties you
already use.

**Depends on / affects.** Same decision as SB7 and NS4.

**Your choice:** ______

### NS6 — Only what is in the files

**The question.** Is it acceptable that acp reads only what is written in
the files, and ignores things only Obsidian plugins compute (for example query
results)?

**What it means.** Some plugins show lists that exist only while Obsidian is
open. acp reading files directly would not see them. The alternative is a
community plugin that needs Obsidian open and an API key (notes-sources.md,
Option 2).

**Options.**
1. **Yes, files only.** Benefit: works without Obsidian running, no key.
   Drawback: computed lists are missed.
2. **No; go through the plugin.** Benefit: sees everything. Drawback: stops
   whenever Obsidian is closed; depends on a third-party plugin.

**Recommendation.** Option 1.

**Depends on / affects.** NS1.

**Your choice:** ______

### NS7 — Search by meaning

**The question.** Is search by meaning wanted later, and if so must it run on
your machine only?

**What it means.** *Semantic search* finds notes by meaning, not exact words.
It needs *embeddings*: a model turns each note into numbers. That sends note
text to whichever model makes them, unless the model runs locally.

**Options.**
1. **Not wanted.** Benefit: free and private. Drawback: word search only.
2. **Later, local model only.** Benefit: private. Drawback: slower on a
   laptop; setup.
3. **Later, any model you choose.** Benefit: best quality. Drawback: notes
   leave the machine.

**Recommendation.** Option 2. Word search first; meaning search later only on
your machine.

**Depends on / affects.** Same principle as LL4 and SB8.

**Your choice:** ______

### NS8 — "Open in Obsidian" links

**The question.** Should acp show "open in Obsidian" links for notes it
cites?

**What it means.** A special link (`obsidian://open?...`) opens the note in
Obsidian when clicked.

**Options.**
1. **Yes, when the source is a vault.** Benefit: one click from an answer to
   the note. Drawback: tiny; only works where Obsidian is installed.
2. **No; show the file path.** Benefit: works everywhere. Drawback: less
   convenient.

**Recommendation.** Option 1, with the file path shown as well.

**Depends on / affects.** Nothing else.

**Your choice:** ______

### NS9 — One vault or one per project

**The question.** One vault per person across all projects, or a different
vault per project?

**What it means.** Same as SB9, applied to connected vaults.

**Options.**
1. **One vault per person.** Benefit: matches how most people keep notes.
   Drawback: needs folder allow-lists per project.
2. **A vault per project.** Benefit: clean separation. Drawback: most people
   do not keep notes this way.
3. **One personal vault, plus an optional project vault.** Benefit: covers
   both. Drawback: two sources to search.

**Recommendation.** Option 3, to match SB9.

**Depends on / affects.** Same decision as SB9.

**Your choice:** ______

---

## Part 5 — One shared browser for all agents (BR1-BR9)

Source: `docs/proposals/shared-browser.md`. The proposal recommends: acp runs
one browser service for every agent (built on an existing browser MCP server,
not a new browser), a clean acp profile per project, local preview addresses
only, an advanced setting to attach to your own browser, and screenshots,
page outlines and console errors saved with the run as review evidence.

Background: there is no browser tool in acp today; `acp mcp` offers memory and
checkpoint tools only (`src/mcp/server.ts:62-157`). ADR-0007 §5 says acp ships
its own browser tools "for bare API models", and "vendor-built features stay
with their vendor" (`docs/decisions/ADR-0007-shared-memory-and-tiered-orchestration.md:180-182`).
A *profile* is the folder where a browser keeps cookies and sign-ins: whoever
controls it is signed in as you.

### BR1 — Shared browser for vendor agents too

**The question.** Should the shared browser apply to vendor agents too, which
reverses ADR-0007 §5, or only to agents acp runs as bare API models?

**What it means.** *Vendor agents* are the agent tools made by model
companies that acp starts for you. Each may bring its own browser. Example:
two agents check the same page with different browsers, sign-ins and
screenshot folders, and acp can attach neither result to a review.

**Options.**
1. **Every agent acp starts.** Benefit: one place for sign-ins, privacy and
   evidence. Drawback: changes ADR-0007 §5; attaching tools to agents is not
   built yet.
2. **Bare API models only** (ADR-0007 as written). Benefit: no ADR change.
   Drawback: most agents people use get no shared browser.

**Recommendation.** Option 1, with ADR-0007 §5 rewritten to say so. Evidence
for review only works if every agent uses the same browser.

**Depends on / affects.** Same decision as BR2 and BR4. Needs acp to attach
MCP servers to the agents it starts, which it does not do yet (neither
`src/providers/run.ts` nor `src/sessions/` passes an MCP configuration).

**Your choice:** ______

### BR2 — Agents with their own browser

**The question.** If an agent has its own built-in browser, should acp ask it
to use the shared one instead, or leave the choice to the agent?

**What it means.** acp can instruct an agent but cannot always remove a
vendor's built-in tool (shared-browser.md, Option 1, "What breaks").

**Options.**
1. **Ask it to use the shared one.** Benefit: evidence lands in one place.
   Drawback: an agent may still ignore it.
2. **Leave the choice to the agent.** Benefit: no friction. Drawback:
   evidence scattered.
3. **Ask, and mark a review as "no shared-browser evidence" when it did
   not.** Benefit: you see the gap. Drawback: a little more review logic.

**Recommendation.** Option 3. You cannot force it, so make the gap visible.

**Depends on / affects.** Same decision as BR1. Ties to BR8.

**Your choice:** ______

### BR3 — Which base

**The question.** Which existing browser server to build on: Playwright MCP,
Chrome DevTools MCP, or both?

**What it means.** Playwright MCP reads pages as a text outline (cheap in
tokens) and can share one browser between several agents. Chrome DevTools
MCP adds performance traces, network requests and console messages; it
collects usage statistics by default and runs one browser at a time
(shared-browser.md, "How the existing browser servers work").

**Options.**
1. **Playwright MCP only.** Benefit: built for several agents at once;
   cheap page reading. Drawback: fewer performance tools.
2. **Chrome DevTools MCP only.** Benefit: deep performance and network data.
   Drawback: one browser at a time; statistics must be switched off.
3. **Both: Playwright for checking pages, DevTools for performance and
   network.** Benefit: best of each. Drawback: two tools to run and secure.

**Recommendation.** Option 1 first. Several agents work at once, each in its
own worktree, and that is what it is built for. Add DevTools later if
performance checks are wanted.

**Depends on / affects.** BR1. Affects BR7 (what evidence can be captured).

**Your choice:** ______

### BR4 — Import from your current tool

**The question.** Is "import the browser tool I already use" a must, or is
acp's own shared browser enough with an option to attach to your real
browser?

**What it means.** Importing copies the browser setup from one agent to the
others. Each agent stores this differently, and a browser built into an agent
cannot be moved (shared-browser.md, Option 2).

**Options.**
1. **acp's own shared browser, with an option to attach to yours.** Benefit:
   one place for evidence. Drawback: a new browser window to get used to.
2. **Import is a must.** Benefit: familiar setup. Drawback: evidence still
   scattered; per-agent work.

**Recommendation.** Option 1 (the proposal's Option 3, "hybrid").

**Depends on / affects.** Same decision as BR1. BR5 sets the default profile.

**Your choice:** ______

### BR5 — Default profile

**The question.** Which browser profile by default: a clean acp profile per
project, a fresh one per task, or your real browser?

**What it means.** Your real profile means every agent can act as you on
every site you are signed in to.

**Options.**
1. **A clean acp profile per project, kept between runs.** Benefit: you sign
   in once to test accounts; no access to your everyday browser. Drawback:
   one sign-in step per project.
2. **Fresh per task, sign-ins loaded from a saved file.** Benefit: clean
   every time. Drawback: that file must be kept secret.
3. **Your real browser.** Benefit: everything already signed in. Drawback:
   agents can act as you everywhere.

**Recommendation.** Option 1.

**Depends on / affects.** Same group as BR9.

**Your choice:** ______

### BR6 — Which sites without asking

**The question.** Which sites may agents open without asking: only local
previews, also the pull-request preview address, or any site?

**What it means.** A *local preview* is your app running on your own machine
(an address starting `127.0.0.1` or `localhost`). The browser servers' own
site lists are not a security boundary on their own (Playwright MCP README,
quoted in the proposal).

**Options.**
1. **Local previews only; ask for anything else.** Benefit: safest.
   Drawback: more prompts when an agent needs documentation pages.
2. **Local previews plus pull-request preview addresses.** Benefit: checks
   the hosted preview too. Drawback: depends on Q7 (there are no previews
   yet).
3. **Any site.** Benefit: no prompts. Drawback: a page can carry text that
   tries to instruct the agent.

**Recommendation.** Option 1 now, Option 2 once previews exist (Q7).

**Depends on / affects.** Q7.

**Your choice:** ______

### BR7 — Evidence kept for each check

**The question.** What evidence should be kept for every check: screenshot
only, or also page outline, console and network errors? Should video be
kept, and for how long?

**What it means.** Evidence is stored under the run's artifacts
(`.data/artifacts`, `src/core/config.ts:84`) and linked from review findings.
Images can show secrets, so they are never committed to Git.

**Options.**
1. **Screenshot only.** Benefit: small. Drawback: misses errors you cannot
   see.
2. **Screenshot, page outline, console errors, failed network requests;
   video only on request.** Benefit: what a reviewer needs; small. Drawback:
   a little more storage.
3. **All of the above plus video every time.** Benefit: full replay.
   Drawback: large files.

**Recommendation.** Option 2, with video kept 7 days when you ask for it. The
proposal recommends this set; the 7 days is a suggested starting point.

**Depends on / affects.** BR3 (which tool can capture what), BR8.

**Your choice:** ______

### BR8 — Pass a UI change without browser evidence

**Update.** Decided since: the merge gate is now the required CI checks plus the trusted team, with no required approvals (#27, #30). So "block" here means "make it a required CI check".

**The question.** Should a review be allowed to pass a change to what users
see without browser evidence?

**What it means.** Example: an agent changes a button's colour and says "it
works" but never opened the page.

**Options.**
1. **No; block.** Benefit: every UI change is seen. Drawback: blocks when the
   browser is not set up.
2. **Yes, with a visible warning.** Benefit: never stuck. Drawback: easy to
   ignore.
3. **Warn by default; block when the project turns on "require browser
   evidence".** Benefit: you choose per project. Drawback: a setting.

**Recommendation.** Option 3, matching LL8 (warn first, block when you trust
it).

**Depends on / affects.** Same group as LL8 (what blocks a merge). BR2.

**Your choice:** ______

### BR9 — Agents signing in for you

**The question.** Should acp ever let agents sign in to sites on your behalf,
or must you always do sign-ins yourself?

**What it means.** Signing in means an agent types a password. The proposal's
security list says agents never type passwords or payment details; you sign
in yourself inside the acp profile.

**Options.**
1. **You always sign in yourself.** Benefit: no password ever passes through
   a model. Drawback: one manual step.
2. **Agents may sign in to test accounts you list.** Benefit: fully
   automatic tests. Drawback: test passwords pass through the model's
   company; rule 11 forbids secrets in prompts and logs.

**Recommendation.** Option 1. It keeps AGENTS.md rule 11 ("secrets must never
be written to … prompts").

**Depends on / affects.** Same group as BR5.

**Your choice:** ______

---

## Part 6 — Questions added since the first version (R1, I1, C1, H1)

These come from decisions and discussions with Henry after the first guide.

### R1 — Direct or across all plans

**The question.** When you give acp a request, should it go to one agent
directly, or be split across all the plans you have?

**What it means.** Routing has landed (#23): small tasks go straight to a
right-sized model through acp's fixed rule (`src/routing/route.ts`), with no
planner model call; only big tasks go through a planner. What is still open
is whether a big request is split across your plans by default. Example: "add
sign-up with email" could run on one agent, or be split so a planner hands
the tests to one plan and the screens to another.

**Options.**
1. **Direct by default, and for big requests acp suggests "split this
   across your plans?"; a setting chooses Always split / Ask me / Never
   split.** Benefit: small work stays fast and cheap; you decide on big
   work. Drawback: one question on big requests unless you change the
   setting.
2. **Always split big requests.** Benefit: uses every plan without asking.
   Drawback: a planner call and more hand-offs on every big request.
3. **Never split.** Benefit: simplest. Drawback: one plan's limit caps big
   work.

**Recommendation.** Option 1, with "Ask me" as the default setting. It keeps
the fixed rule for small tasks and leaves the split to you.

**Depends on / affects.** Needs usage readings (#25) to know which plans have
room. Splitting needs hand-offs between agents, so it ties to Q8.

**Your choice:** ______

### I1 — Intent without restating

**The question.** How should acp make sure an agent understood the task,
without the agent restating it to you every time?

**What it means.** Henry finds it tiring when agents restate the task to
him. The current direction: acp drafts an `intent.md` for each task; acp, not
you, compares the receiving agent's restatement with it, and asks you only
when they do not match. Rules that must hold are enforced outside the agent
(blocking checks), and every diff gets a scope check (did it change only what
the task covers). Still open.

**Options.**
1. **The direction as described:** `intent.md` per task, acp compares, asks
   only on a mismatch, plus blocking checks and a scope check. Benefit: you
   are interrupted only when something is off. Drawback: the comparison
   itself can be wrong; a mismatch rule must be tuned.
2. **`intent.md` plus scope check, no restatement step.** Benefit: simpler.
   Drawback: a misunderstanding is found only after the work is done.
3. **Keep restatements, shown to you.** Benefit: nothing to build.
   Drawback: the tiring part stays.

**Recommendation.** Option 1. It removes the restatement from your day and
moves the hard guarantees into checks that do not depend on the agent.

**Depends on / affects.** Q9 (plan first: the plan could be checked against
`intent.md` the same way). Q8 (where `intent.md` is kept beside the
checkpoint). LL8 (blocking checks).

**Your choice:** ______

### C1 — Show context use and compaction per agent

**The question.** Should acp show how full each agent's context is, and when
it compacts, for agents that report it?

**What it means.** *Context* is everything a model can see at once; it has a
limit. *Compaction* is when an agent shortens its own history to stay under
that limit, which can drop details. acp can show this only where the agent
reports it, the same way usage readings come only from agents that report
them (#25).

**Options.**
1. **Show it per agent where reported; say "not reported" elsewhere.**
   Benefit: you see when an agent is near its limit or has compacted.
   Drawback: uneven across agents.
2. **Show it only on request** (for example a command). Benefit: a quieter
   screen. Drawback: easy to miss a compaction.
3. **Do not show it.** Benefit: no work. Drawback: no warning before details
   are lost.

**Recommendation.** Option 1, with a notice when a compaction happens. The
web app design already has an agent panel where it fits.

**Depends on / affects.** The web app (Q11). I1 (a compaction is a moment to
re-check the agent against `intent.md`).

**Your choice:** ______

### H1 — Moving a project to a new harness

**The question.** When you move a project from one agent tool (a *harness*)
to another, what moves with it?

**What it means.** The proposed shape: code and memory move; chat history
moves only as a summary. Code is already in Git and memory is in `.acp/`, so
the open part is how the summary is made and where it lands. This merges with
Q10 (importing a harness's own memory into acp).

**Options.**
1. **Code and memory move; chat history as a summary you approve.**
   Benefit: the new agent starts informed, without the cost of a whole
   history. Drawback: a summary can leave something out.
2. **Code and memory only; no chat.** Benefit: simplest and most private.
   Drawback: the reasons behind recent work are lost.
3. **Everything, including full chat history.** Benefit: nothing lost.
   Drawback: large, costly to load, and against pull-based context
   (AGENTS.md rule 2).

**Recommendation.** Option 1, with the summary built from the session
checkpoints where possible, and shown to you as a proposal like other memory
changes.

**Depends on / affects.** Q10 (merged), Q8 (checkpoints), LL4 (whether a
model may write the summary).

**Your choice:** ______
