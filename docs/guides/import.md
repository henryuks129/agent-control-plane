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
(`agent:kind:name`) when several do. Nothing is written without `--yes`.

## Where things go

| What | Goes to | Notes |
|---|---|---|
| A skill (a folder with `SKILL.md`) | `.acp/skills/<name>/` | Copied whole, with its licence file. `--link` links it instead: this computer only, kept out of Git. |
| A slash command or Codex prompt | `.acp/skills/<name>/SKILL.md` | Becomes a skill: its name and description carry over; agent-specific fields (allowed tools, model) do not. |
| An MCP server | `.acp/mcp.json` | Command, arguments and address are kept. Every value in `env` and `headers` is removed; only the names stay. |
| A record of all of them | `.acp/imported.json` and a block in `.acp/knowledge.md` | Run `acp sync` to copy it into `AGENTS.md` and `CLAUDE.md`. |
| A plugin's MCP server | `.acp/local/plugins.json` | Cleaned like any MCP server. `${CLAUDE_PLUGIN_ROOT}` is replaced with the plugin's folder on this computer. This computer only. |
| A plugin's subagent | `.claude/agents/<name>.md` | Copied as it is, for Claude Code only: Codex and OpenCode do not read it. This computer only. |
| A plugin's hook | `.acp/local/plugins.json`, off | Recorded with its command in full and the plugin files it runs. Nothing runs until you turn it on (see below). Claude Code only. |

## Plugin parts stay on this computer

A plugin is installed on one computer, and its servers and hooks run files
from its folder there. So what ACP brings in from a plugin is kept on this
computer: `.acp/local/plugins.json`, the copied subagents and
`.claude/settings.local.json` are added to Git's exclude list
(`.git/info/exclude`, which is never committed), and none of it is listed in
`.acp/knowledge.md`. Import them again on each computer that has the plugin.

ACP never replaces a subagent in `.claude/agents/` that it did not put
there, and refuses one whose text looks like it holds a secret. It never
writes these files through a linked folder, nor into one Git already
tracks: an exclude rule does not hide a tracked file, so ACP asks you to
take it out of Git first (`git rm --cached <file>`). A name that one MCP
server already has, shared or from a plugin, is refused for the other.

## Plugin hooks are off until you turn them on

A hook runs a shell command on a Claude Code event without asking. So
importing one only records it. `acp import <hook>` shows the event, the
command exactly as the plugin wrote it and the plugin files it runs; nothing
is written until `--yes`, and even then the hook is off.

`acp import --enable-hook <name>` turns one on. ACP first checks that the
plugin files it runs are byte for byte the ones checked on import; if the
plugin was updated since, it refuses and asks you to import the hook again so
you see the new version. It then adds the hook to
`.claude/settings.local.json`, keeping everything else in that file, and
prints the command Claude Code will run. Because Claude Code sets
`CLAUDE_PLUGIN_ROOT` only for a plugin's own hooks, the command sets it to the
plugin's folder first and is otherwise unchanged. Only the command and its
timeout carry over; other hook options do not.

`acp import --disable-hook <name>` takes out only the entry ACP added.

A hook is refused on import when its command or any plugin file it runs
looks like it holds a secret, when a file it names is missing, when a name
leads outside the plugin folder, or when the command uses the plugin folder
in a way ACP cannot read as a file (`cd "$CLAUDE_PLUGIN_ROOT" && ./run.sh`),
because a plugin update could then change what it runs unseen. ACP reads
`${CLAUDE_PLUGIN_ROOT}/x`, `$CLAUDE_PLUGIN_ROOT/x` and
`"${CLAUDE_PLUGIN_ROOT}"/x`. A hook that is on cannot be imported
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
