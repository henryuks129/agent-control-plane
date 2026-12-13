# Bring your skills and MCP servers into ACP

`acp import` finds the skills, slash commands, MCP servers and plugins you
already use in Claude Code, Codex and OpenCode, and brings in the ones you
pick, so every agent ACP runs can use them.

```bash
acp import                                   # show what was found (changes nothing)
acp import review-helper codex:mcp:zread     # show what importing these would write (changes nothing)
acp import review-helper codex:mcp:zread --yes   # import them
acp import review-helper --link --yes        # link a skill instead of copying it
```

Pick by name when only one agent has it, or by the id shown in the list
(`agent:kind:name`) when several do. Nothing is written without `--yes`.

## Where things go

| What | Goes to | Notes |
|---|---|---|
| A skill (a folder with `SKILL.md`) | `.acp/skills/<name>/` | Copied whole, with its licence file. `SKILL.md` must be a regular file, not a link. `--link` links it instead: this computer only, kept out of Git. |
| A slash command or Codex prompt | `.acp/skills/<name>/SKILL.md` | Becomes a skill: its name and description carry over; agent-specific fields (allowed tools, model) do not. |
| An MCP server | `.acp/mcp.json` | Command, arguments and address are kept. Every value in `env` and `headers` is removed; only the names stay. |
| A record of all of them | `.acp/imported.json` and a block in `.acp/knowledge.md` | Run `acp sync` to copy it into `AGENTS.md` and `CLAUDE.md`. |

Imported skills also appear in the list the app's `/` menu uses, after ACP's
own words. A skill never hides one of those words.

## What is never copied

- Values of environment variables and HTTP headers in MCP config.
- Passwords, query strings and key-like path parts (long mixes of letters
  and digits) in an MCP server's address, including an address given as an
  argument.
- Header values given as arguments (`--header "Authorization: Bearer …"`,
  `-H "X-Api-Key: …"`); the header name stays.
- Arguments that look like a secret (`--token <value>`, `--api-key=<value>`,
  `API_KEY=<value>`, known key formats).
- Files that hold credentials by convention (`.env`, `*.pem`, `*.key`,
  `credentials*`, `.npmrc`, `.netrc`, SSH keys).
- A skill or command with a secret in any of its text files is refused whole.

The import tells you which values it removed, so you can set them again where
the agent that runs the server can read them.

## What cannot be moved

| Agent | Part | Why |
|---|---|---|
| Claude Code | A plugin's hooks, sub-agents, MCP servers, language servers, output styles and programs | They run on Claude Code's events or from the plugin folder. A plugin's skills and commands are plain Markdown and are listed for import. |
| Codex | Plugins | Installed and run by Codex; their layout is not documented. |
| OpenCode | Plugins (the `plugin` list and `plugins/` folders) | Code that runs on OpenCode's events. |

## Where each agent keeps them

ACP reads these places and never writes to them.

| Agent | Skills | Commands | MCP servers | Plugins |
|---|---|---|---|---|
| Claude Code | `~/.claude/skills/`, `.claude/skills/` | `~/.claude/commands/`, `.claude/commands/` | `~/.claude.json` (`mcpServers` for all projects, `projects.<path>.mcpServers` for one), `.mcp.json` | `~/.claude/plugins/installed_plugins.json` and each plugin's folder |
| Codex | `~/.agents/skills/`, `.agents/skills/`, and the older `~/.codex/skills/` | `~/.codex/prompts/*.md` | `[mcp_servers.<name>]` in `~/.codex/config.toml` and `.codex/config.toml` | `[plugins."<name>@<market>"]` in `config.toml` |
| OpenCode | `~/.config/opencode/skills/`, `.opencode/skills/` | `commands/` (and the older `command/`) in both places | `mcp.servers.<name>` (newer) or `mcp.<name>` (older) in `opencode.json`/`opencode.jsonc` | `plugin`/`plugins` in the config, `plugins/` folders |

Sources: each agent's own documentation on skills, commands, MCP and plugins
(Claude Code: code.claude.com/docs; Codex: the Codex docs on skills, custom
prompts, MCP and the config reference; OpenCode: opencode.ai/docs), checked
against real installs. OpenCode also reads the Claude Code and `.agents`
skill folders; ACP lists those under their own agent so each appears once.

### Linked skills imported by older builds

Older link imports did not record their approved target. They are ignored by
the current loader until you run `acp import <agent>:skill:<name> --link --yes`
again and review the target. ACP does not trust an unrecorded or retargeted link
just because it has an existing manifest.

### Upgrading linked imports and recovering interrupted imports

Older linked imports did not record their verified target. Such links are not trusted after upgrade: re-run `acp import <name> --link --yes` to verify and record the intended target. Unrecorded links are never loaded.

Imports fail closed when `.acp/.import.lock` exists, including a lock left after a crash. Stop all ACP import processes first, then remove that lock explicitly and retry. ACP never steals a lock because doing so could let two imports publish conflicting records.

Inside a Git repository an import also takes `acp-import.lock` in the Git folder every checkout shares (`.git/` in the main checkout). Linked worktrees share Git's ignore list, so imports in any of them run one at a time. A turn that adds attachments takes the same lock while it adds their line to Git's ignore list. So before removing `acp-import.lock`, stop every ACP import in the repository and every ACP process that starts or continues a turn there (the app, `acp send`, background workers), then check that no ACP process is still running in the repository. `.acp/.import.lock` is only ever held by imports in this project.

Skills copied into a worktree carry their own `.gitignore` holding `*`, so Git ignores them in that worktree only. ACP changes no Git setting for them. A linked skill is kept out of Git with a line in `.git/info/exclude`. Linked worktrees share that file, so each worktree records the lines its links need, and a line is removed only when no worktree needs it any more. ACP writes Git's ignore list as one step (a new file renamed over the old), so a failed write never cuts it short. A turn's attachments wait for an import holding the repository lock before adding their line, so neither replaces the other's. If `info/exclude` is a link, ACP never changes it, because the file it points to may be shared with other repositories whose links ACP cannot see: link imports and attachments are refused there, and copies still work. A checkout's claim file that cannot be read, or that holds anything but rules, stops a link import or a conversion to a copy instead of being taken as empty. After a link is in place ACP asks Git whether it is really ignored. If a rule in the repository includes it again (a `!` line in `.gitignore`, say), the link is taken back and the import is refused.

A skill's own top-level `.gitignore` or `.acp-attached`, in any letter case, is never copied into a worktree, because ACP writes files of those names there. Each run is all or nothing. Planning only reads. Every copy is built in a staging folder first. Then each change (a copy swapped in, a copy withdrawn, a marker rewritten) is recorded with how to undo it, and a failure undoes them all, so the earlier copies stay as they were. A skill chosen for a turn that cannot be copied (no real `SKILL.md`, or a file that looks like a secret) refuses the turn by name before anything changes. Clearing the chosen skills never goes through a linked `.claude` or `.agents` folder. A chosen skill the repository keeps itself must be where the agent reads skills (`.claude/skills` for Claude Code, `.agents/skills` for Codex), or the turn is refused by name. A marker that cannot be read stops the call. A design refresh that cannot copy a skill, or finds the project's own skill of that name, withdraws only its own claim, so a copy chosen for the turn stays. A turn stopped while it waits for the lock places nothing.

If a copied skill is still ignored by Git, the import says why. When the rule is the one another checkout's link still needs, it names that checkout: ACP removes the rule once no checkout links the skill.
