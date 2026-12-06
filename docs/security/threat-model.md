# Threat model

What ACP can touch, who might attack it, and what stops them. Keep this
short and update it when a feature adds a new way in.

## What ACP touches

ACP runs on the user's own computer, or on a server they own, as that user.
It can reach everything they can.

| Thing | Why it matters |
|---|---|
| The user's computer and account | Agents run as the user, with the user's files, keys and network. |
| Agent sign-ins | Claude Code, Codex and the others keep their own tokens. ACP delegates subscription sign-in to those tools. API-key agents can also receive credentials from the environment or the current directory's `.env` loaded by ACP. |
| Repositories | Agents edit code in worktrees, and approved patches are applied to them. A bad patch can change CI, `.acp/rules/` or anything else. |
| Shared memory (`.acp/`) | Every agent reads it and Git shares it with everyone on the project. A secret or a hostile instruction in it spreads widely. |
| Local data (`.data/`) | SQLite (`acp.sqlite`: sessions, tasks, checkpoints and possibly legacy encrypted GitHub records until explicit cleanup) and agent output logs. |
| The web server (`acp ui`, port 4317) | Lists tasks and output, starts agents, and approves and applies patches. It has no sign-in of its own. |
| The MCP server (`acp mcp`) | Lets agents read memory, propose rules and write checkpoints. It runs over stdio. |
| Imported configs (`acp import`) | Copies skills and MCP servers from other agents' folders into the project. |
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
| Web page reads or drives the server | Every `/api/` request, including streams, requires the instance bearer token. Host checks and same-origin JSON write checks remain additional protections; they do not replace authentication. The static app shell and health check contain no project data. | `src/app/access.ts`, `src/cli/guard.ts` |
| Web page or other machine reaches the server | Binds to `127.0.0.1` by default. Docker publishes on `127.0.0.1` only. | `src/core/config.ts`, `compose.yaml` |
| Shell injection through a request | Agents start without a shell. The request goes on standard input, never the command line. Windows `.cmd` arguments are quoted, or refused if they cannot be quoted safely. | `src/providers/detect.ts`, `src/core/launch.ts` |
| A flag smuggled in as a model name | Model names must start with a letter or digit. | `checkModelName` in `src/providers/registry.ts` |
| An agent's patch reaching outside its task | Every path a patch names or `git apply` would touch, rename sources and quoted names included, is checked against the task scope; `src/**` covers `src/` only, not `src-private/`. A patch whose headers cannot be read is refused. Patches need a person's approval before they are applied. | `src/git/worktrees.ts`, `src/agents/orchestrator.ts` |
| A read-only request that edits | `ask` mode uses each agent's own read-only mode. Agents with no read-only mode run only for edits. Every run gets its own worktree. | `src/providers/registry.ts` |
| Secrets in memory, rules or agent checkpoints | Proposed rules and the checkpoints agents write to `.acp/local/checkpoints/` are scanned before they are written, and refused. `.acp/knowledge.md` is scanned on sync: sync writes nothing to `AGENTS.md` or `CLAUDE.md` while it holds a secret. | `src/memory/local.ts`, `src/memory/agents-file.ts` |
| Secrets in imported configs | Every `env` and header value is dropped. Secret-looking arguments and header argument values are removed. In addresses, given as `url` or as an argument, passwords, queries, fragments and key-like path parts are removed, and an address that still looks like it holds a key, as written or after cleaning, is removed whole. Credential files are left behind. A skill holding a secret that matches one of the scan's patterns is refused. The scan is a safety net, not a guarantee: a short value such as `password=abc123` passes, so read a skill before sharing it. A skill linked with `--link` reaches worktrees as a copy of the same files, never as the link. | `src/skills/mcp.ts`, `src/skills/import.ts`, `src/design/skills.ts` |
| A config file that changes every object in ACP | The TOML reader refuses a key named `__proto__` and follows only a table's own keys. | `src/skills/toml.ts` |
| Path traversal in memory and skills | File names are reduced to a safe slug or a checked name. | `slug` in `src/memory/local.ts`, `SAFE_NAME` in `src/skills/import.ts` |
| Stolen GitHub tokens at rest | AES-256-GCM with a 16-byte tag, and a key kept outside the database. | `src/security/secrets.ts` |
| OAuth tricks | Random single-use state, also bound to the browser by a per-sign-in cookie tagged with this ACP's instance id and callback address, so another ACP on the same host, even one run from a copy of this database, cannot clear it. The cookie holds a keyed hash of the state, never the state. Over HTTPS it is a `__Host-` cookie, which a sibling site cannot set; over plain HTTP it is not, so use HTTPS whenever sign-in crosses a network. Return paths stay on this site. | `src/auth/github.ts` |
| CI write tokens used by outside pull requests | `pull_request_target` workflows check out only the default branch's `.github` folder, without saved credentials. Every action is pinned to a commit. Write permissions are given per job. | `.github/workflows/` |

## Known gaps

These need a design decision and are tracked in the security review, not
fixed by default:

- **The web server has no sign-in.** Anyone who can reach its port can start
  agents and apply approved patches. Keep it on `127.0.0.1`, or put a
  sign-in in front of it before exposing it to a network or tailnet.
  `127.0.0.1` keeps other machines out, not other users of the same machine:
  on a shared computer or server, any account there can reach the port, and a
  sign-in in front of ACP does not stop them, because they can connect to the
  port directly. Use a machine of your own.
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
