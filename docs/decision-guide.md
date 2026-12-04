# Decision guide

Every open question for Henry, one line each. Write your answer in the last
column: "Rec" accepts the recommendation, or write your own. Each id links to
the options, benefits and drawbacks in
[the details](decision-guide-details.md). Recommendations are suggestions;
nothing below is decided unless it is under "Already decided".

## Start here: the ten that block the most work

| # | Question | Recommendation | Your choice |
|---|---|---|---|
| 1 | [Q12](decision-guide-details.md#q12--the-task-engine) Keep the old task engine, or move its review and approval steps into `acp run` and retire it? If kept, also choose [Q4](decision-guide-details.md#q4--default-models) default models | Move them, then retire it | |
| 2 | [Q11](decision-guide-details.md#q11--server) Must `acp run` go through the server the web app will use? | Works alone; uses the server when running | |
| 3 | [I1](decision-guide-details.md#i1--intent-without-restating) Agent understood the task without restating it to you: acp drafts `intent.md`, compares, asks only on a mismatch | Yes, plus blocking checks and a scope check on every diff | |
| 4 | [Q9](decision-guide-details.md#q9--plan-first) "Plan first": per request, per thread, or always? | Per request, with a project default | |
| 5 | [Q2](decision-guide-details.md#q2--account) + [Q5](decision-guide-details.md#q5--git-host-sign-in) + [Q6](decision-guide-details.md#q6--organisation-and-tenancy-tables) Any account now? Remove the Git-host sign-in and organisation tables? | No account locally; remove both | |
| 6 | [Q8](decision-guide-details.md#q8--two-checkpoint-stores) Three checkpoint stores: merge into one? | One: the session checkpoint, also written as a file | |
| 7 | [LL1](decision-guide-details.md#ll1--what-happens-to-path-a) + [LL2](decision-guide-details.md#ll2--who-may-create-a-proposal) Learning: capture corrections, rejected diffs, touch-ups and agent proposals into one inbox; retire the old database lessons? | Yes, one inbox; you approve each lesson | |
| 8 | [LL8](decision-guide-details.md#ll8--run-a-rules-check-during-review) + [BR8](decision-guide-details.md#br8--pass-a-ui-change-without-browser-evidence) Make rule checks and browser evidence required CI checks, or warnings? | Warn first; required once you trust a check | |
| 9 | [R1](decision-guide-details.md#r1--direct-or-across-all-plans) Big requests: one agent directly, or split across all your plans? | Direct, offer to split; setting Always / Ask me / Never | |
| 10 | [BR1](decision-guide-details.md#br1--shared-browser-for-vendor-agents-too) + [BR2](decision-guide-details.md#br2--agents-with-their-own-browser) + [BR4](decision-guide-details.md#br4--import-from-your-current-tool) One shared browser for every agent acp starts (changes ADR-0007 §5)? | Yes; ask agents to use it, flag when they did not | |

## Already decided

- **Routing (#23):** small tasks go straight to a right-sized model through
  acp's fixed rule, with no planner model call; only big tasks use a planner.
- **Reviews (#27, #30):** no required approvals; CI checks plus the trusted
  team are the merge gate. No feature pull requests from outside the team.
  CodeRabbit reviews every pull request, and acting on each of its
  comments is a project rule.
- **App design (#32):** the combined design in
  `design-library/candidates/app-v3/` is the chosen app UI; the real web app
  is being built from it.

Folded: **Q4** (default models of the task engine) only matters if Q12
keeps the engine, so it is asked inside Q12's row.

## Housekeeping

| Question | Recommendation | Your choice |
|---|---|---|
| [Q1](decision-guide-details.md#q1--name) + [Q3](decision-guide-details.md#q3--first-provider) Reword ADRs: lowercase "acp" (long name on first mention), and "your own agents and plans come first"? | Yes to both | |
| [Q7](decision-guide-details.md#q7--website-previews) A website preview for each pull request? | Not yet; rewrite ADR-0008 §3 | |
| [Q13](decision-guide-details.md#q13--two-skills-without-a-link) Keep "watch" and "muse agent" (no link yet)? | Drop unless you have links | |

## Working with agents

| Question | Recommendation | Your choice |
|---|---|---|
| [C1](decision-guide-details.md#c1--show-context-use-and-compaction-per-agent) Show each agent's context use and compactions, where the agent reports them? | Yes, with a notice on compaction | |
| [H1](decision-guide-details.md#h1--moving-a-project-to-a-new-harness) + [Q10](decision-guide-details.md#q10--memory-import) Moving a project to a new agent tool: code and memory move, chat only as a summary? | Yes; you approve the summary | |
| [LL4](decision-guide-details.md#ll4--may-a-cheap-model-word-the-draft) + [SB8](decision-guide-details.md#sb8--model-calls-on-note-content) + [NS7](decision-guide-details.md#ns7--search-by-meaning) May acp send your text to a model on its own (lesson drafts, note links, search by meaning)? | Off by default; a setting; meaning search local only | |

## Learning loop

| Question | Recommendation | Your choice |
|---|---|---|
| [LL3](decision-guide-details.md#ll3--when-a-mistake-counts-as-repeated) How often must a mistake repeat before acp drafts a lesson? | Twice; a setting per project | |
| [LL5](decision-guide-details.md#ll5--which-signal-prunes-a-rule) + [LL6](decision-guide-details.md#ll6--may-acp-remove-a-rule-itself) Prune by which signal, and may acp delete a rule itself? | Not shown in 100 tasks; only suggest removal | |
| [LL7](decision-guide-details.md#ll7--rule-budget) Rules budget per task | 2 KB default, a setting | |
| [LL9](decision-guide-details.md#ll9--personal-rules) Personal lessons through the same inbox? | Yes, marked "personal" | |

## Notes and second brain

| Question | Recommendation | Your choice |
|---|---|---|
| [SB1](decision-guide-details.md#sb1--a-feature-of-acp-or-a-connection) + [NS1](decision-guide-details.md#ns1--first-source) Connect your existing notes, or acp's own notes area? | Connect Markdown folders first; own area second | |
| [SB2](decision-guide-details.md#sb2--saved-items) + [SB3](decision-guide-details.md#sb3--default-location-for-notes) + [NS2](decision-guide-details.md#ns2--read-only-or-inbox-folder-first) + [NS3](decision-guide-details.md#ns3--folder-name-and-file-naming) Where notes and Saved items go, and may acp write into your vault? | A folder you pick; read-only first, then an inbox folder | |
| [SB6](decision-guide-details.md#sb6--may-agents-propose-notes) May agents propose new notes? | Yes, into an inbox | |
| [SB7](decision-guide-details.md#sb7--never-show-to-agents-marker) + [NS4](decision-guide-details.md#ns4--what-agents-see-by-default) + [NS5](decision-guide-details.md#ns5--name-of-the-private-marker) How notes are hidden from agents | Nothing visible until you allow folders; `acp: private` per note | |
| [SB9](decision-guide-details.md#sb9--notes-per-project-or-per-person) + [NS9](decision-guide-details.md#ns9--one-vault-or-one-per-project) Notes per project, per person, or both? | Both | |
| [SB4](decision-guide-details.md#sb4--backup) + [SB5](decision-guide-details.md#sb5--encrypt-backups) Back up `.data/` (chats, sessions, database), and encrypt? | Separate proposal; encrypted by default | |
| [NS6](decision-guide-details.md#ns6--only-what-is-in-the-files) Read only what is in the files (not plugin results)? | Yes | |
| [NS8](decision-guide-details.md#ns8--open-in-obsidian-links) "Open in Obsidian" links on cited notes? | Yes, plus the file path | |

## Shared browser

| Question | Recommendation | Your choice |
|---|---|---|
| [BR3](decision-guide-details.md#br3--which-base) Which existing browser server to build on? | One built for several agents first | |
| [BR5](decision-guide-details.md#br5--default-profile) + [BR9](decision-guide-details.md#br9--agents-signing-in-for-you) Which browser profile, and who signs in? | Clean acp profile per project; you sign in | |
| [BR6](decision-guide-details.md#br6--which-sites-without-asking) Sites agents may open without asking | Local previews only | |
| [BR7](decision-guide-details.md#br7--evidence-kept-for-each-check) Evidence kept per check | Screenshot, page outline, console and network errors | |
