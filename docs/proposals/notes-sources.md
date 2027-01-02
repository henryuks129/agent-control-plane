# Proposal: connecting an Obsidian vault and other notes

**Status:** For discussion. Nothing here is decided or built.

## Terms used once

- **Vault:** Obsidian's name for a notes folder. "A vault is a folder on your
  local file system", and notes are plain Markdown files
  (https://obsidian.md/help/data-storage). Obsidian keeps its own settings in
  a `.obsidian` folder at the vault's root (same page).
- **Wikilink:** Obsidian's default link form, `[[Note name]]`. Standard
  Markdown links also work, with the target URL-encoded
  (https://obsidian.md/help/links).
- **Properties:** optional YAML at the top of a note between `---` lines,
  with typed values such as text, list, number, checkbox and date
  (https://obsidian.md/help/properties). acp's rule files use the same shape.
- **Source:** any place acp reads notes from.
- **Pull-based context:** agents get only what the task needs, and fetch more
  on request (AGENTS.md rule 2).

## The problem

Many people already keep their notes somewhere: an Obsidian vault, a plain
folder of Markdown, maybe other apps. Henry wants these to be a major source
for Saved/bookmarks and for writing. acp must be able to use them without
copying everything into every agent's context, without leaking private notes
to model providers, and without damaging the person's notes.

## What exists today

- Nothing reads notes outside the project. `memory_search` only searches
  `.acp/knowledge.md`, `.acp/rules/*.md` and the user file
  (`src/mcp/server.ts:50-60`, `:84-97`).
- The rule-file reader already parses `---` YAML headers with a small,
  dependency-free parser (`src/memory/rules.ts:35-67`), which would cover the
  simple properties most notes use.
- Every write acp makes is scanned for secrets first (`src/memory/local.ts:24-27`).
- ADR-0007 §4 plans "a folder the user picks" as a storage choice (line 147);
  not built.

## How the tools work (from their official docs)

- **Obsidian vault as files:** because a vault is just a folder of Markdown,
  acp can read it directly with no plugin and without Obsidian running.
- **Obsidian URI:** `obsidian://open?vault=...&file=...` opens a note in
  Obsidian; `obsidian://search` runs a search
  (https://obsidian.md/help/Extending+Obsidian/Obsidian+URI). Useful for an
  "open in Obsidian" link, not for reading.
- **Local REST API (community plugin):** "a secure REST API and Model Context
  Protocol (MCP) server for your vault", served over HTTPS on localhost
  (default port 27124) with an API key
  (https://github.com/coddingtonbear/obsidian-local-rest-api). It is a
  third-party plugin, not part of Obsidian.
- **Obsidian Sync:** a paid add-on that syncs notes across devices, with
  end-to-end encryption (https://obsidian.md/sync). If a vault is synced, a
  file acp writes into it is synced too.

## Options

### How acp reads a source

**Option 1: read the folder directly (files only).**
Works for an Obsidian vault and any Markdown folder alike. acp ignores
`.obsidian/` and other hidden folders, parses properties and `[[links]]`,
and keeps a small index (titles, properties, links, word index) in SQLite,
rebuilt from the files at any time.
- **Token cost:** none to index (no model).
- **Privacy:** nothing leaves the machine until an agent searches or reads.
  Search results carry short snippets of note text, so a search already
  sends some note content to the agent's model.
- **Effort:** small to medium.
- **What breaks:** acp does not see what Obsidian plugins compute (for
  example query results); only what is written in the files.

**Option 2: go through Obsidian's Local REST API plugin.**
- Needs the plugin installed, Obsidian open, and an API key stored by acp.
- **Effort:** small for acp, more setup for the person.
- **What breaks:** stops working whenever Obsidian is closed; ties acp to one
  community plugin.

**Option 3: per-app connectors** (other note apps through their own APIs or
MCP servers).
- Wider reach, but each app is its own work and its own account sign-in.
- Better as a later step once the Markdown path works.

### Read-only or write-back

- **(a) Read-only:** acp never changes a source. Saved items and agent
  writing go to acp's own notes area (see `second-brain.md`). Safest.
- **(b) Write into one inbox folder:** acp writes only into a folder the
  person names (for example `Inbox/acp/`), never edits existing notes.
  Saved items then appear inside the vault and sync with it.
- **(c) Full write-back with approval:** acp may edit any note, each change
  shown as a diff the person approves. Most useful for writing, most effort,
  most risk.

### Keeping in step (sync)

- Re-index on start and when files change (Node's built-in file watching),
  comparing modification time and size. acp never syncs files between
  devices itself; the person's sync tool does that.
- If a note changes while acp is writing to it (option b/c), acp stops and
  asks rather than overwriting.

### How agents get only relevant notes

1. **Search tool returns snippets, not notes:** `notes_search` returns up to N
   titles with a line or two each; the agent calls `notes_read` for the one
   it needs, with a byte limit like checkpoints have (4 KB,
   `src/memory/local.ts:17`). Word search first, no model.
2. **Follow links on request:** `notes_read` can list a note's links and
   backlinks, so an agent walks from a map note instead of searching blind.
3. **Semantic search (later):** embeddings find notes by meaning. Costs a
   model call per note to index, and sends note text to whichever model makes
   the embeddings unless it runs locally.

### Privacy controls

- The person picks which folders are visible to agents (allow-list), with
  everything else hidden by default.
- A property such as `acp: private` hides a single note.
- Every note returned to an agent passes the secret scan; matches are
  withheld, not cut.
- The task's record shows which notes were sent to which model.

## Recommendation (my judgment, not a decision)

Option 1 (read the folder directly), read-only at first (a), with search that
returns snippets and a separate read step (1 + 2), and an allow-list of
folders. It works for Obsidian and plain folders with one piece of code,
needs no plugin, and cannot damage the vault. Search results carry short
snippets of note text, so a search already sends some note content to the
agent's model before it asks for a specific note; the folder allow-list and
the private marker are what limit that. The inbox-folder write (b) is the natural
second step if Henry wants Saved items to land inside his vault.

## Questions for Henry

1. Is Obsidian the first source to support, with plain Markdown folders
   coming for free, or are other note apps needed early? Which ones?
2. Read-only first, or should Saved items be written into the vault from day
   one (inbox folder)?
3. If acp writes into a vault, which folder name and file naming do you want?
4. Should agents see the whole vault by default, or nothing until you allow
   folders?
5. Should a note-level "private" marker exist, and what should it be called?
6. Is it acceptable that acp ignores things only Obsidian plugins compute
   (for example query results), and reads only what is in the files?
7. Is semantic search (by meaning) wanted later, and if so must it run on
   your machine only?
8. Should acp show "open in Obsidian" links for notes it cites?
9. One vault per person across all projects, or a different vault per
   project?
