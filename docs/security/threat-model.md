# Threat model

What ACP can touch, who might attack it, and what stops them. Keep this
short and update it when a feature adds a new way in.

## What ACP touches

ACP runs on the user's own computer, or on a server they own, as that user.
It can reach everything they can.

| Thing | Why it matters |
|---|---|
| The user's computer and account | Agents run as the user, with the user's files, keys and network. |
| Agent sign-ins | Claude Code, Codex and the others keep their own tokens. ACP delegates subscription sign-in to those tools. For API-key agents, prefer the process environment; a current-directory `.env` must be ignored and untracked before credentials are put there. ACP loads that file. |
| Repositories | Agents edit code in worktrees, and approved patches are applied to them. A bad patch can change CI, `.acp/rules/` or anything else. |
| Shared memory (`.acp/`) | Every agent reads it and Git shares it with everyone on the project. A secret or a hostile instruction in it spreads widely. |
| Local data (`.data/`) | SQLite (`acp.sqlite`: sessions, tasks, checkpoints and possibly legacy encrypted GitHub records until explicit cleanup) and agent output logs. |
| The web server (`acp ui`, port 4317) | Lists tasks and output, starts agents, and approves and applies patches. A local browser connects automatically with a private session cookie. Programmatic clients can use the instance bearer token; there is no ACP account sign-in. |
| The MCP server (`acp mcp`) | Lets agents read memory, propose rules and write checkpoints. It runs over stdio. |
| Imported configs (`acp import`) | Copies skills and MCP servers from other agents' folders into the project. |
| Imported chats (`acp chats`) | Reads Claude Code transcripts and Codex threads for this repository, and copies the ones the user picks into `acp.sqlite`. The agents' own files are only read. |
| Instance access token | Possession grants access to that ACP instance's projects and agent controls. It is an operator secret, not a separate user's account. |
| CI and releases | GitHub Actions with write tokens on some events. |

## Who might attack it

1. **A web page the user has open.** It can send requests to
   `127.0.0.1:4317`. With DNS rebinding it can also read the answers.
2. **A malicious repository, issue, web page or skill that an agent reads**
   (prompt injection). It can steer the agent's output: the patches it
   writes, the commands it runs and the checkpoints it leaves.
3. **A malicious or careless skill or MCP config** brought in by
   `acp import`, which then reaches every agent on the project.
4. **Another user on the same computer or server.** They can read files that
   are not private to the user, and see every program's command line.
5. **Someone on the same network or tailnet** as a server running `acp ui`.
6. **A compromised dependency or GitHub Action**, in the build or in CI.
7. **A pull request from outside the team**, aimed at CI's write tokens.

## What stops them

Each row names the file that holds the protection. If that file or function
is missing from your copy, your copy predates the protection.

| Attack | Protection | Where |
|---|---|---|
| Web page reads or drives the server | Every `/api/` request, including streams, requires a valid browser session or instance bearer token. Automatic browser sessions require a loopback-bound server, loopback peer and Host, an exact same Origin, and no forwarding headers. Cookies are HttpOnly, SameSite Strict and expire after eight hours. Remote visitors receive a labelled sample preview, not the owner's data. Host checks and same-origin JSON write checks remain additional protections. | `src/app/access.ts`, `src/cli/guard.ts` |
| Web page or other machine reaches the server | Binds to `127.0.0.1` by default. Docker publishes on `127.0.0.1` only. | `src/core/config.ts`, `compose.yaml` |
| Shell injection through a request | Agents start without a shell. The request goes on standard input, never the command line. Windows `.cmd` arguments are quoted, or refused if they cannot be quoted safely. | `src/providers/detect.ts`, `src/core/launch.ts` |
| A flag smuggled in as a model name | Model names must start with a letter or digit. | `checkModelName` in `src/providers/registry.ts` |
| An agent's patch reaching outside its task | Every path a patch names or `git apply` would touch, rename sources and quoted names included, is checked against the task scope; `src/**` covers `src/` only, not `src-private/`. A patch whose headers cannot be read is refused. Patches need a person's approval before they are applied. | `src/git/worktrees.ts`, `src/agents/orchestrator.ts` |
| A read-only request that edits | `ask` mode uses each agent's own read-only mode. Agents with no read-only mode run only for edits. Every run gets its own worktree. | `src/providers/registry.ts` |
| Secrets in memory, rules or agent checkpoints | Proposed rules and the checkpoints agents write to `.acp/local/checkpoints/` are scanned before they are written, and refused. `.acp/knowledge.md` is scanned on sync: sync writes nothing to `AGENTS.md` or `CLAUDE.md` while it holds a secret. | `src/memory/local.ts`, `src/memory/agents-file.ts` |
| Secrets in imported configs | Every `env` and header value is dropped. Secret-looking arguments and header argument values are removed. In addresses, given as `url` or as an argument, passwords, queries, fragments and key-like path parts are removed, and an address that still looks like it holds a key, as written or after cleaning, is removed whole. Credential files are left behind. A skill holding a secret that matches one of the scan's patterns is refused. The scan is a safety net, not a guarantee: a short value such as `password=abc123` passes, so read a skill before sharing it. A skill linked with `--link` reaches worktrees as a copy of the same files, never as the link. | `src/skills/mcp.ts`, `src/skills/import.ts`, `src/design/skills.ts` |
| Secrets and hostile text in imported chats | Every message and title is scanned and each match replaced before it is stored; the count is shown. Discovery reads only the start of each file; a chat is read in full only when picked. Codex's thread list is read from its index without the rescan that rewrites it. Chats are shown as plain text with terminal control characters removed, and nothing hands them to an agent. Removing a project from the app's list drops the chats imported for it, so a repository added later at the same folder does not see them. The same scan limits apply: a short or unusual secret can pass. | `src/chats/service.ts`, `src/memory/agents-file.ts`, `src/chats/cli.ts` |
| A config file that changes every object in ACP | The TOML reader refuses a key named `__proto__` and follows only a table's own keys. | `src/skills/toml.ts` |
| Path traversal in memory and skills | File names are reduced to a safe slug or a checked name. | `slug` in `src/memory/local.ts`, `SAFE_NAME` in `src/skills/import.ts` |
| CI write tokens used by outside pull requests | `pull_request_target` workflows check out only the default branch's `.github` folder, without saved credentials. Every action is pinned to a commit. Write permissions are given per job. | `.github/workflows/` |

## Known gaps

These need a design decision and are tracked in the security review, not
fixed by default:

- **One local machine is one workspace trust boundary.** There are no separate
  users or per-project permissions. A program or another OS account on the same
  computer can establish a local browser session; automatic connection does not
  isolate those callers. Use ACP on a trusted single-user computer. Bearer
  credentials still grant programmatic control of one instance and must stay
  private. Browser sessions are held in memory and end when ACP restarts.
  A reverse proxy or public bind does not automatically grant browser access.
  Set `ACP_PUBLIC_BASE_URL` before exposing a loopback listener through any
  proxy. That setting disables automatic local browser sessions. ACP cannot
  distinguish a local caller from an undeclared proxy that rewrites Host and
  strips every forwarding header; that deployment is unsupported.
  Keep data and worktree folders private and use HTTPS for remote API clients.
  Running ACP on your own computer uses your own installed agents; opening
  someone else's server does not discover tools on your computer.
- **A worktree is not a sandbox.** In `edit` mode, and always for agents
  that approve every tool (Amp, Cline, Goose, Aider with `--yes-always`), an
  agent can run any command as the user. Prompt injection can turn that
  into running an attacker's commands.
- **Agent output is stored as is.** Session logs in `.data/sessions/`, the
  session checkpoint's last message, and task checkpoints saved in
  `.data/acp.sqlite` (`addCheckpoint` in `src/storage/db.ts`) are not scanned
  and can hold whatever an agent printed, secrets included.
- **Local files use the default permissions.** On a shared server, make
  `.data/` and the worktrees folder private to the user (`chmod 700`).
- **Imported skills can carry scripts.** The import names them. A person
  must read them before committing.
