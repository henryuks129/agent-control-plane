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
| The web server (`acp ui`, port 4317) | Lists tasks and output, starts agents, and approves and applies patches. A browser run by this user connects automatically with a private session cookie; there is no ACP account sign-in. |
| The MCP server (`acp mcp`) | Lets agents read memory, propose rules and write checkpoints. It runs over stdio. acp attaches it to the Claude Code and Codex threads it starts, for that run only; an ask thread gets it read-only. To avoid attaching it twice, acp reads the person's own settings files of those agents (not a project's `.mcp.json` or `.codex/config.toml`, which a repository controls) for MCP server names and commands, never writes them, and keeps nothing it read. Its server gets a random name each run, so a server a project defines is never replaced, merged with, or pre-approved as acp's. Only acp's own server is pre-approved (Claude Code `--allowedTools`, Codex `default_tools_approval_mode`), and in an ask thread it offers no tool that writes. |
| Imported configs (`acp import`) | Copies skills and MCP servers from other agents' folders into the project. |
| Imported chats (`acp chats`) | Reads Claude Code transcripts and Codex threads for this repository, and copies the ones the user picks into `acp.sqlite`. The agents' own files are only read. |
| Instance secret (`api-token` in the data folder, private to this user) | Stops another web page, or another account on the computer, from driving the agents. Only acp's own programs use it: `acp open`, and the desktop app, which adds it to its window's requests in its main process where the page cannot read it. No person is ever shown it, or asked to find, copy, paste or set it. Possession grants that instance's projects and agent controls. |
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
| Web page reads or drives the server | Every `/api/` request, including streams, requires a valid browser session or instance bearer token. A browser session opens only for a POST from this server's own page: loopback Host, exact same Origin, no forwarding headers. On a loopback-bound server ACP then checks which system user owns the other end of that exact connection (both addresses and ports; `/proc/net/tcp` on Linux, `lsof` on macOS). This user is let in. Another user is refused. Where the owner cannot be shown (Windows for now, Docker, a check that fails or times out, a connection that closes during the check) only a single-use code opens the session. `acp start` prints a link holding one, valid for 15 minutes, where it cannot check (Windows, a container; not inside the desktop app); `acp open` makes a fresh one, valid for two minutes. Codes are minted only for a holder of the instance secret, which `acp open` proves by answering a fresh, single-use challenge (HMAC-SHA256), never by sending it, after the server has proved the same; a program listening on the port in acp's place learns nothing and opens no browser. Both proofs name the address and port the exchange happened on, and `acp open` follows no redirect, so such a program cannot pass the exchange on to an acp at another port, or at another address on the same port (acp on 0.0.0.0, reached through a LAN address). Any good code that arrives is spent, needed or not. Codes are compared in constant time, and five wrong guesses spend them all. `acp open` hands the browser a page only this user can read, not a command line, and the code travels in the address fragment, which reaches no server log or Referer. Cookies are HttpOnly, SameSite Strict and expire after eight hours. Remote visitors receive a labelled sample preview, not the owner's data. Host checks and same-origin JSON write checks remain additional protections. | `src/app/access.ts`, `src/cli/guard.ts` |
| Web page or other machine reaches the server | Binds to `127.0.0.1` by default. Docker publishes on `127.0.0.1` only. | `src/cli/config.ts`, `compose.yaml` |
| Shell injection through a request | Agents start without a shell. The request goes on standard input, never the command line. Windows `.cmd` arguments are quoted, or refused if they cannot be quoted safely. | `src/providers/detect.ts`, `src/process/launch.ts` |
| A flag smuggled in as a model name | Model names must start with a letter or digit. | `checkModelName` in `src/providers/registry.ts` |
| An agent's changes reaching the project unreviewed | Each session works in a Git worktree of its own. Its changes reach the project only when a person approves the exact revision they reviewed, and approval is refused while something blocks it, such as an added line that matches the secret scan's patterns (`findSecrets`; a short value such as `password=abc123` does not match) or your own uncommitted edits to the same files. | `src/app/api.ts`, `src/git/worktrees.ts` |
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
  users or per-project permissions. Another OS account on the same computer
  cannot open a browser session: the owner check refuses it, and it cannot
  read the token that mints `acp open` codes. Any program run by this same
  user can, including a TCP forwarder (such as an SSH tunnel) that this user
  runs for other people: ACP sees the forwarder, not the people behind it, so
  do not forward ACP's port. Forwarding headers are still refused.
  Not yet checked: a browser on Windows reaching acp in WSL2 may arrive
  through a relay owned by another user and be refused even with a code,
  and a sandboxed Linux browser (such as a snap) may not be able to read
  the page `acp open` writes to the temporary folder; there, open the
  link `acp start` printed. Bearer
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
- **Agent output is stored as is.** Session logs in `.data/sessions/` and
  the session checkpoint's last message are not scanned and can hold
  whatever an agent printed, secrets included.
- **Old task output stays on disk after upgrading.** The task engine is
  removed, but if an earlier version ran tasks, three kinds of its output
  remain, and none was scanned for secrets:
  - **Files.** Each agent's full response (`<node>.md`) and each patch it
    extracted (`.patch`), under `.data/artifacts` in the folder you started
    acp from, or in the folder `ACP_ARTIFACTS_DIR` named if you set it. That
    default does not follow `ACP_DATA_DIR`: with a data folder elsewhere and
    no `ACP_ARTIFACTS_DIR`, the files are still in `.data/artifacts` there.
    Current acp does not use that folder. Once you no longer need the old
    tasks, look through it and delete it, including any copy at a path you
    set earlier.
  - **Worktrees.** An approved patch was applied to its task's worktree, in
    the worktrees folder (`worktrees/` in the folder you started acp from,
    unless `ACP_WORKTREE_DIR` says otherwise), on a branch `acp/` plus the
    task ID with every character other than letters, digits, `_` and `-`
    turned into `-` (task `foo.bar` became `acp/foo-bar`). Current sessions
    (`acp/session-…`) and runs (`acp/run-…`) use the same folder, and an
    old task ID could have produced either prefix, so go by your task IDs
    (the `id` in each task file), not by prefix. In each repository where
    an earlier version ran tasks (`git worktree list` shows only the
    worktrees of the repository you run it in):
    1. Run `git worktree list` and match both the folder name and the
       branch against your task IDs, changed as above: the folder was named
       after the task too (`worktrees/foo-bar`), and still is if someone
       later switched the worktree to another branch. `acp sessions --all`
       and `acp runs` show which ones current acp started; a worktree whose
       folder or branch is one of your old task IDs is old, even if
       `acp runs` lists it.
    2. Look through each old task's worktree and keep any you still need.
    3. Remove the rest with `git worktree remove <folder>` (add `--force`
       only once you have checked it holds nothing you want). Removing a
       worktree leaves its branches. Then delete only the task's own
       branch, `acp/` plus the changed task ID, which
       `git branch --list 'acp/*'` shows. If the worktree had been switched
       to another branch, such as `feature`, `git worktree list` showed that
       one instead: leave it, and check the task branch for commits you
       want before `git branch -D <branch>`:
       `git log refs/heads/<branch> --not --exclude=<branch> --branches`
       lists the commits no other branch has. The full `refs/heads/` name
       makes Git read the branch even if a tag has the same name.
  - **Database rows.** `acp.sqlite` in acp's data folder keeps the engine's
    tables: task checkpoints, agent runs, review findings, and the lessons
    and learning records that copied their evidence and reasoning.
    Upgrading does not delete them, and `acp purge-legacy-auth` removes only
    the old sign-in data. The same file holds current sessions and chats,
    so do not delete it. Deleting rows is not enough either: SQLite can
    keep deleted content in free pages and in the write-ahead log.

  To clean the database once you no longer need the old tasks:

  1. Find the data folder: run `acp doctor` from the folder you start acp
     in and read `dataDir` (it is `.data/` there unless `ACP_DATA_DIR` says
     otherwise). Check that `acp.sqlite` is in it; if it is not, you are
     looking at the wrong folder.
  2. Stop every acp that uses that folder.
  3. Run, with that folder in place of `.data`:

  ```bash
  sqlite3 .data/acp.sqlite "PRAGMA secure_delete = ON;
    DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS checkpoints;
    DROP TABLE IF EXISTS lessons; DROP TABLE IF EXISTS artifacts;
    DROP TABLE IF EXISTS agent_runs; DROP TABLE IF EXISTS review_findings;
    DROP TABLE IF EXISTS learning_iterations;
    DROP TABLE IF EXISTS upgrade_iterations;
    DROP TABLE IF EXISTS model_health;
    DROP TABLE IF EXISTS patch_lifecycle; DROP TABLE IF EXISTS projects;
    DROP TABLE IF EXISTS project_settings;
    DROP TABLE IF EXISTS organizations; DROP TABLE IF EXISTS memberships;
    DROP TABLE IF EXISTS audit_events; DROP TABLE IF EXISTS usage_records;
    DROP TABLE IF EXISTS queue_jobs;
    PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"
  ```

  These tables belong only to the removed engine; current acp uses none of
  them. `VACUUM` rewrites the file without the freed pages, and the
  checkpoints empty the write-ahead log. It worked if each of the last two
  lines starts with `0` and its other two numbers are equal: `0|0|0` when
  the file uses a write-ahead log, `0|-1|-1` when it does not. Any other
  result, or an error, means the cleanup is not finished: an acp or another
  reader may still have the file open, or the disk may be too full for
  `VACUUM`. Fix that and run the command again before you start acp.
  Backups and other copies of the file still hold the old data until you
  delete them.

  If you run acp with Docker Compose, its data is in the `acp-data` volume
  at `/var/lib/acp`, not on your computer, so `acp doctor` and `.data/` on
  your computer say nothing about it. The image has no `sqlite3`, so the
  same cleanup runs with Node inside a one-off container, which exits with
  an error unless both checkpoints succeed. acp starts again only then.
  From the repository folder:

  ```bash
  docker compose stop acp
  docker compose run --rm --no-deps acp node -e "
    const fs = require('node:fs'); const { DatabaseSync } = require('node:sqlite');
    const file = '/var/lib/acp/acp.sqlite';
    if (!fs.existsSync(file)) throw new Error('No database at ' + file);
    const db = new DatabaseSync(file);
    db.exec('PRAGMA secure_delete = ON;');
    for (const table of ['tasks', 'checkpoints', 'lessons', 'artifacts', 'agent_runs', 'review_findings', 'learning_iterations', 'upgrade_iterations', 'model_health', 'patch_lifecycle', 'projects', 'project_settings', 'organizations', 'memberships', 'audit_events', 'usage_records', 'queue_jobs']) db.exec('DROP TABLE IF EXISTS ' + table);
    const checkpoint = () => {
      const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (r.busy !== 0 || r.log !== r.checkpointed) throw new Error('Something still has the database open; stop it and run this again.');
    };
    checkpoint(); db.exec('VACUUM'); checkpoint(); db.close();
    if (fs.existsSync('/var/lib/acp/artifacts')) console.log('Old task files remain in /var/lib/acp/artifacts.');
    console.log('Old task records removed.');" && docker compose start acp
  ```

  If it prints an error, acp stays stopped: fix the cause and run the
  `docker compose run` line again. To delete the old task files in the
  volume, run
  `docker compose run --rm --no-deps acp rm -rf /var/lib/acp/artifacts`
  while acp is stopped.
- **Local files use the default permissions.** On a shared server, make
  `.data/` and the worktrees folder private to the user (`chmod 700`).
- **Imported skills can carry scripts.** The import names them. A person
  must read them before committing.
