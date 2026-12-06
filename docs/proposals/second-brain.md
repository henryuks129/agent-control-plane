# Proposal: a "second brain" in acp

**Status:** For discussion. Nothing here is decided or built.

## Terms used once

- **Second brain:** a personal collection of notes you keep outside your
  head: ideas, decisions, things you read, things you saved, linked to each
  other so you can find them again. The term comes from personal knowledge
  management; tools such as Obsidian build on folders of Markdown notes
  joined by links (`[[Note name]]`, see https://obsidian.md/help/links).
- **Link / backlink:** a link goes from one note to another; a backlink is the
  same link seen from the other end ("which notes point here?").
- **Map (of content):** a note whose job is to list and link other notes on a
  topic, so a person or agent can start there instead of searching.
- **Saved:** the planned acp feature to save a whole reply, or a highlighted
  part, and find it later. Not built yet.

## The problem

acp's memory today is built for agents working on one project: rules, project
knowledge, checkpoints. A person also produces things worth keeping that are
not rules: a good explanation an agent gave, a decision made in a chat, a
research summary, a link. Today these are lost when a chat closes (ADR-0007
problem 3), and a wiped computer loses chats, runs and checkpoints because
nothing is backed up. The question is whether acp should hold a second
brain, how it relates to the memory layers, and what agents may do with it.

## What exists today

- **Memory layers** (ADR-0008 §9g, `src/memory/store.ts:3-6`):
  - user layer: `<data dir>/memory/user.md`, one file, never in the project
    (`src/memory/store.ts:97-99`);
  - project layer: `.acp/knowledge.md`, in Git;
  - path rules: `.acp/rules/*.md`, in Git;
  - task: checkpoints in `.acp/local/checkpoints/`, ignored by Git, one file
    per task, at most 4 KB (`src/memory/local.ts:17`, `:86-101`).
- **Storage:** the data dir defaults to `.data` inside the folder acp runs
  from (`src/core/config.ts:82`), with SQLite at `.data/acp.sqlite`.
  ADR-0007 §4 (lines 146-148) plans three storage choices: acp storage
  (default), a folder the user picks, or the user's own database. Only the
  default exists; the adapters are an open action item (ADR-0007 line 412).
- **History:** ADR-0007 plans an append-only log of prompts, tool calls,
  results and diffs, "searched, never sent whole" (line 158). Not built.
- **Search:** `memory_search` does a plain word search over
  `.acp/knowledge.md`, the rules and the user file, and returns at most 40
  lines (`src/mcp/server.ts:84-97`). There is no search over anything else.
- **Backup:** none. What is in Git survives (knowledge, rules). Everything in
  `.data/` and `.acp/local/` (user layer, checkpoints, proposals, runs, the
  SQLite database) is lost with the computer.
- **Saved, links, maps:** not built.

## Where a second brain would sit

It would be a new, separate area: **notes**. It is not a memory layer, because
layers are loaded into tasks automatically and must stay small. Notes are
only read when asked for (pull-based context, AGENTS.md rule 2).

| | Memory layers | Notes (second brain) |
|---|---|---|
| Purpose | Tell agents how to work here | Keep what the person wants to remember |
| Loaded into tasks | Automatically, within budgets | Only when an agent or person asks |
| Who writes | Person approves every change | The person; agents only as proposals (see below) |
| Size | Small by design | Grows without limit |

Saved items would be notes too: a saved reply becomes a Markdown note with a
link back to the chat or run it came from. A note can be promoted into
memory (for example, a decision copied into `.acp/knowledge.md`) only by the
person, through the same accept step rules use.

## Options

### Where notes live

**Option A: a notes folder inside acp storage** (Markdown files plus an index
in SQLite).
- Zero setup. Backup is the person's problem, the same as today.
- **Effort:** small. **Privacy:** stays on the machine.
- **What breaks:** a wiped computer loses everything again.

**Option B: a folder the person picks** (ADR-0007 §4, row 2), plain Markdown
in a layout a person can open in any editor, with acp keeping only a
rebuildable index.
- Backup comes from where the folder lives: an iCloud/Dropbox/OneDrive
  folder, a Git repository, or a synced Obsidian vault (see
  `notes-sources.md`).
- **Effort:** small to medium. **Privacy:** the person chooses the cloud, if
  any.
- **What breaks:** two devices editing the same note at once can conflict;
  the sync tool, not acp, resolves it.

**Option C: acp-managed backup** to a target the person sets (a private Git
remote, a second disk, or a later hosted service), covering notes, acp's
data directory (`.data/` unless `ACP_DATA_DIR` names another folder, see
`src/core/config.ts:82`: chats, runs, the SQLite database, the user layer),
the artifacts folder (`.data/artifacts` unless `ACP_ARTIFACTS_DIR` names
another; it does not move with `ACP_DATA_DIR`, see `src/core/config.ts:84`:
agent reports, test output, patches, generated images) and each project's
`.acp/local/`
(checkpoints in `.acp/local/checkpoints/`, proposed rules in
`.acp/local/proposals/`), which Git ignores.
- Answers the wiped-computer risk for everything, not just notes.
- **Effort:** medium to large. **Privacy:** must encrypt before upload if the
  target is anyone else's server; secrets must stay out (AGENTS.md rule 11).
- **What breaks:** restoring must be tested, or the backup is a false promise.

These can combine: B for notes, C later for the rest.

### Links and maps

1. **Plain links only:** notes use `[[Note name]]` links; acp builds a
   backlink index from them, rebuilt any time from the files. No model call.
2. **Plus maps written by the person:** a map note is just a note full of
   links. acp shows it; agents can be pointed to it as a starting place.
3. **Plus suggested links:** acp (with a model) suggests links or maps. Costs
   tokens and sends note text to a model; suggestions need approval.

### What agents may read or write

1. **Read on request only:** a tool such as `notes_search` returns titles and
   short snippets; `notes_read` returns one note. Nothing is pushed into
   tasks. Cheapest and most private.
2. **Read, and propose new notes:** agents can propose a note (for example
   "summary of what I found") into an inbox, like rule proposals. The person
   keeps or discards it.
3. **Read and write freely:** agents edit notes directly. Fastest, but an
   agent can overwrite the person's own writing. Conflicts with "change
   nothing until the person approves".

Separately: should some notes be private from agents altogether (a folder or
a tag such as `private: true` that acp never returns)?

## Recommendation (my judgment, not a decision)

- Storage: **Option B** (a folder the person picks, plain Markdown, acp keeps
  only a rebuildable index), because it is the cheapest real answer to the
  wiped-computer risk for notes and matches "memory belongs to the user"
  (ADR-0007 §4). Treat **Option C** as its own later piece for chats, runs
  and checkpoints.
- Links: plain links plus person-written maps (1 + 2). Suggested links later,
  if at all.
- Agents: read on request plus proposals into an inbox (option 2), with a
  private marker acp always respects.

## Questions for Henry

1. Is "second brain" a feature of acp, or should acp only connect to a second
   brain the person already keeps elsewhere (see `notes-sources.md`)?
2. Should Saved items be notes in this same area, or a separate list?
3. Where should notes live by default: inside acp storage, or in a folder the
   person must pick at setup?
4. Is the wiped-computer risk part of this work, or a separate backup
   proposal? If part of it, which backup target first: a private Git
   repository, a cloud-synced folder, or something else?
5. Should backups be encrypted with a passphrase only the person knows, even
   when the target is their own cloud?
6. May agents propose new notes, or only read?
7. Should there be a "never show to agents" marker, and as a folder, a tag,
   or both?
8. Should acp ever call a model on note content (summaries, suggested links),
   or keep notes model-free unless an agent explicitly reads one?
9. Are notes per project, per person across all projects, or both?
