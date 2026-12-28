# Bring your skills and MCP servers into ACP

`acp import` finds the skills, slash commands, MCP servers and plugins you
already use in Claude Code, Codex and OpenCode, and brings in the ones you
pick, so every agent ACP runs can use them. From a Claude Code plugin it can
also bring in its MCP servers, subagents and hooks.

```bash
acp import                                   # show what was found (changes nothing)
acp import review-helper codex:mcp:zread     # show what importing these would write (changes nothing)
acp import review-helper codex:mcp:zread --yes   # import them
acp import review-helper --link --yes        # link a skill instead of copying it
acp import --enable-hook helper-Stop-1       # turn on a plugin hook you imported
acp import --disable-hook helper-Stop-1      # turn it off again
```

Pick by name when only one agent has it, or by the id shown in the list
(`agent:kind:name`) when several do. An import writes nothing without
`--yes`. `--enable-hook` and `--disable-hook` are not previews: they change
Claude Code's settings straight away.

## Where things go

| What | Goes to | Notes |
|---|---|---|
| A skill (a folder with `SKILL.md`) | `.acp/skills/<name>/` | Copied whole, with its licence file. `SKILL.md` must be a regular file, not a link. `--link` links it instead: this computer only, kept out of Git. |
| A slash command or Codex prompt | `.acp/skills/<name>/SKILL.md` | Becomes a skill: its name and description carry over; agent-specific fields (allowed tools, model) do not. |
| An MCP server | `.acp/mcp.json` | Command, arguments and address are kept. Every value in `env` and `headers` is removed; only the names stay. |
| A record of all of them | `.acp/imported.json` and a block in `.acp/knowledge.md` | Run `acp sync` to copy it into `AGENTS.md` and `CLAUDE.md`. |
| A plugin's MCP server | `.acp/local/plugins.json` | Cleaned like any MCP server. `${CLAUDE_PLUGIN_ROOT}` is replaced with the plugin's folder on this computer. This computer only. |
| A plugin's subagent | `.claude/agents/<name>.md` | Copied as it is, for Claude Code only: Codex and OpenCode do not read it. This computer only. |
| A plugin's hook | `.acp/local/plugins.json`, off | Recorded with its command in full and the plugin files it names through `${CLAUDE_PLUGIN_ROOT}`. Nothing runs until you turn it on (see below). Claude Code only. |

## Plugin parts stay on this computer

A plugin is installed on one computer, and its servers and hooks run files
from its folder there. So what ACP brings in from a plugin is kept on this
computer: `.acp/local/plugins.json`, the copied subagents and
`.claude/settings.local.json` are added to Git's exclude list
(`.git/info/exclude`, which is never committed), and none of it is listed in
`.acp/knowledge.md`. Import them again on each computer that has the plugin.

ACP never replaces a subagent in `.claude/agents/` that it did not put
there or that changed since it was copied, and refuses one whose text looks like it holds a secret. It never
writes these files through a linked folder, nor into one Git already
tracks, nor where a rule in the project (a `!` line in `.gitignore`) would
still bring it into Git: ACP asks Git whether each file is really ignored
before writing it, and asks you to take a tracked file out of Git first
(`git rm --cached <file>`). A record ACP cannot read, or one that has lost
part of what ACP writes in it, is left as it is. Until it is fixed, no plugin
MCP server, subagent or hook is imported and no hook is turned on or off; a
plugin's skills and commands still import as usual. The record is the only
note of which hooks ACP turned on, so before you remove it, first take ACP's
entries out of `.claude/settings.local.json`: each one's command starts with
`: acp-hook <name>;`. If the record is already gone, import those hooks
again and run `acp import --disable-hook <name>` for each: ACP finds its
entries by that marker and takes them out, even where the plugin has since
changed the hook's matcher or command. A staging
copy left by a write that was stopped partway
(`<file>.<number>.<random>.tmp`) is kept out of Git too, and the next write
clears it. If a rule in the project, such as `!*.tmp` in `.gitignore`, would
bring those copies back into Git, ACP refuses to write the file. A name that one MCP
server already has, shared or from a plugin, is refused for the other.

## Plugin hooks are off until you turn them on

A hook runs a shell command on a Claude Code event without asking. So
importing one only records it. `acp import <hook>` shows the event, the
command exactly as the plugin wrote it and the plugin files it names through
`${CLAUDE_PLUGIN_ROOT}`; nothing
is written until `--yes`, and even then the hook is off.

`acp import --enable-hook <name>` turns one on. ACP first checks that the
plugin files the command names through `${CLAUDE_PLUGIN_ROOT}` are byte for
byte the ones checked on import; if the
plugin was updated since, it refuses and asks you to import the hook again so
you see the new version. The installed plugin must also still have that hook,
with the same event, matcher and command, so a record changed after import
cannot turn on a different command. It then adds the hook to
`.claude/settings.local.json`, keeping everything else in that file, and
prints the command Claude Code will run. Because Claude Code sets
`CLAUDE_PLUGIN_ROOT` only for a plugin's own hooks, the command sets it to the
plugin's folder first and is otherwise unchanged. Only the command and its
timeout carry over; other hook options do not.

ACP checks only those named files, and only when it turns the hook on. It does
not read files the command reaches some other way (an absolute path, a
program on your `PATH`, or files a script calls), and once the hook is on,
Claude Code runs the plugin's files as they are at that moment. Turn a hook off
before you update its plugin, and import it again to review the new version.

`acp import --disable-hook <name>` takes out only the entries ACP added for
that hook, under any event and matcher. Turning a hook on again also takes
out any older entry of its own, so it runs only as it is now.

A hook is refused on import when its command, or a plugin file it names
through `${CLAUDE_PLUGIN_ROOT}`, looks like it holds a secret, when such a file is missing, when a name
leads outside the plugin folder, or when the command uses the plugin folder
in a way ACP cannot read as a file (`cd "$CLAUDE_PLUGIN_ROOT" && ./run.sh`),
because a plugin update could then change what it runs unseen. ACP reads
the command as the shell splits it into words, quotes included: a word that
mentions the plugin folder must be exactly `${CLAUDE_PLUGIN_ROOT}/path` or
`$CLAUDE_PLUGIN_ROOT/path`, quoted or not, with a plain path. Any other
mention, such as `${CLAUDE_PLUGIN_ROOT:-default}/x`, `"${CLAUDE_PLUGIN_ROOT}/a;b"`,
or the folder in single quotes or after a backslash, is refused. Turning hooks on and off takes the
same lock as an import, so two changes cannot overwrite each other. A hook that is on cannot be imported
again until it is turned off. If the plugin is also turned on in Claude Code,
its own copy of the hook runs there as well.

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
- A plugin subagent, hook command or hook script that looks like it holds a
  secret is refused.

The import tells you which values it removed, so you can set them again where
the agent that runs the server can read them.

## What cannot be moved

| Agent | Part | Why |
|---|---|---|
| Claude Code | A plugin's language servers, output styles and programs; hooks that are not shell commands (such as prompt hooks); MCP servers that use a plugin variable other than `${CLAUDE_PLUGIN_ROOT}` | Only Claude Code can run them. A plugin's skills, commands, MCP servers, subagents and command hooks are listed for import. |
| Codex | Plugins | Installed and run by Codex; their layout is not documented. |
| OpenCode | Plugins (the `plugin` list and `plugins/` folders) | Code that runs on OpenCode's events. |

## Where each agent keeps them

ACP reads these places and never writes to them.

| Agent | Skills | Commands | MCP servers | Plugins |
|---|---|---|---|---|
| Claude Code | `~/.claude/skills/`, `.claude/skills/` | `~/.claude/commands/`, `.claude/commands/` | `~/.claude.json` (`mcpServers` for all projects, `projects.<path>.mcpServers` for one), `.mcp.json` | `~/.claude/plugins/installed_plugins.json` and each plugin's folder: `skills/`, `commands/`, `.mcp.json`, `agents/*.md`, `hooks/hooks.json` |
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
