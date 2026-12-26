# ADR-0009 — Sessions: several agent conversations per project, in parallel

**Status:** Proposed
**Deciders:** henryuks (maintainer)

## Context

`acp run <agent> "<request>"` sends one request to one agent in its own Git
worktree and waits for it. When it returns, the conversation is over: a second
`acp run` starts a new worktree and a new agent conversation that knows
nothing of the first. The terminal is also blocked until the agent finishes,
so only one agent works at a time.

The coding agents people already use all keep a conversation going: you ask,
read the answer, ask again, and the agent remembers. Each one also lets several
conversations run side by side. ACP should give the same thing for every
connected agent, from one place, without giving up its rules: each piece of
work in its own worktree (AGENTS.md rule 6), nothing merged without the person
(rule 3), context pulled on demand (ADR-0002), and a compact, resumable record
of where the work stands (rule 5, ADR-0007 §3).

## Decision

### 1. What a session is, next to a run

| | Run (`acp run`) | Session (`acp new`) |
|---|---|---|
| Lifetime | One request, then it ends | Many turns until the person stops it |
| Agent conversation | A new one each time | One, continued on every follow-up |
| Terminal | Waits for the agent | Returns at once; the agent works in the background |
| Worktree and branch | `acp/run-<id>` | `acp/session-<id>`, kept for every turn |
| Stored in | Git only (branches) | SQLite (`sessions`, `session_turns`) plus Git |
| Parallel | One per terminal | Several at once, up to a limit |

A **session** is a named conversation thread with one agent about one piece of
work in one project. It owns:

- one worktree and branch, created when it starts and reused on every turn;
- one **agent session ID**: the agent's own conversation ID, so a follow-up
  continues the same agent conversation instead of starting a new one;
- an ordered list of **turns** (a request and what came of it), which is its
  history;
- an output log the person can follow while the agent works;
- a **checkpoint**, rewritten after every turn, that another agent could
  start from.

A turn is what a run is today: one request, one agent process, one result.
A session is a sequence of turns that share a worktree and an agent
conversation.

### 2. How each agent continues a conversation

Checked against each tool's own `--help` on the maintainer's Mac (Claude Code
2.1.190, Codex 0.160.0, OpenCode 1.19.6) and, for Codex and OpenCode, by a real
two-turn conversation in which the second turn recalled a word given in the
first.

| Agent | First turn | Follow-up | Where the agent session ID comes from |
|---|---|---|---|
| Claude Code | `claude -p --session-id <uuid>` | `claude -p --resume <uuid>` | ACP chooses the UUID before the first turn |
| Codex | `codex exec --json ... -` | `codex exec resume --json -c sandbox_mode="..." <id> -` | The first JSON event, `{"type":"thread.started","thread_id":...}` |
| OpenCode | `opencode run --format json ...` | `opencode run --format json --session <id> ...` | The `sessionID` field on every JSON event |

OpenCode sessions have since moved to the Agent Client Protocol (ADR-0011).
Conversations started with `opencode run` carry on there: both use the same
conversation ID.

The request is still sent on standard input, never as an argument (the
reason is in `src/providers/registry.ts`). `codex exec resume` takes no
`--sandbox` or `-C`, so a follow-up is started inside the worktree and the
sandbox is set through Codex's `sandbox_mode` configuration key.

Reading JSON events from Codex and OpenCode serves two purposes: it gives the
agent session ID, and it lets ACP write plain readable lines (the agent's
messages, the commands it ran) to the output log instead of raw events.

### 3. Status

| Status | Meaning | Next |
|---|---|---|
| `working` | A turn is running | Follow it, or stop it |
| `needs you` | ACP cannot go on without the person: the turn failed, ran out of time, the agent's sign-in was refused, or the background worker died | Read the reason, then send a follow-up or stop |
| `done` | The last turn finished cleanly | Review the branch, or send a follow-up |
| `stopped` | The person stopped it | Send a follow-up to carry on, or leave it |

ACP does not try to guess whether an agent's last message is a question: that
would be model judgment presented as fact (AGENTS.md rule 12). A clean finish
is `done`; the person reads the answer and decides.

### 4. Running in the background, following and stopping

`acp new` and `acp send` do the quick checks in the foreground (the agent is
installed and signed in, the session exists and is not busy, the limit is not
reached), record the turn, and start a detached ACP worker process for it.
The worker runs the agent, appends readable output to
`<dataDir>/sessions/<id>/output.log`, and records the result and checkpoint.

- `acp follow` prints the log and keeps printing new lines until the turn
  ends.
- `acp stop` marks the session `stopped` and ends the worker together with
  the agent it started (the worker leads its own process group; on Windows the
  whole process tree is ended).
- If the worker's process is gone while the session still says `working`, the
  next listing marks it `needs you`, so a crash never leaves a session stuck.

### 5. How many at once

At most **3** sessions per computer may be `working` at the same time; set
`ACP_SESSION_LIMIT` to change it. A new turn beyond the limit is refused with
the list of busy sessions, not queued.

Why 3: every session spends the same plan the person already pays for, and
Codex and Claude plans share one rate limit across all their conversations,
so many parallel turns mostly reach the limit sooner. Each agent process also
holds several hundred MB of memory. Above all, every session ends in a branch
the person must review; three is about what one person can follow at once.
Refusing rather than queueing keeps the behaviour predictable: nothing starts
later without the person seeing it start.

### 6. The checkpoint

After every turn the worker writes a checkpoint from structured state only, no
model summary (ADR-0007 §3):

```text
# Session checkpoint
session   fix-login (s-mf2k3a) · codex · gpt-5 · turn 2
agent id  01a23af0-1e16-7302-b463-9ee1238090d3
status    done
goal      Fix the login redirect loop
last ask  Now add a test for it
worktree  /path/worktrees/session-s-mf2k3a (branch acp/session-s-mf2k3a)
changed   src/auth/login.ts, tests/login.test.ts
commits   0 on the branch
last said The redirect now checks ... (first 600 characters)
next      Review the branch, or send a follow-up
```

It is stored with the session and printed by `acp sessions <name>`. It is the
input Agent Exchange will read; building the exchange itself is not part of
this decision.

### 7. Storage

Two tables in the existing `.data/acp.sqlite`, opened by the sessions module
itself with a busy timeout, because several worker processes write to it at
the same time:

- `sessions`: id, name, project, agent, model, mode, worktree, branch,
  agent session ID, status, reason, worker PID, created, updated, checkpoint.
- `session_turns`: session, number, request, started, ended, exit code,
  outcome.

The request is stored because it is the session's history. The agent's output
is kept in the log file, not the database, so the database stays small.

### 8. Server API

Data only, no page: `GET /api/sessions`, `GET /api/sessions/:id`,
`GET /api/sessions/:id/output?from=<byte>`, `POST /api/sessions`,
`POST /api/sessions/:id/messages`, `POST /api/sessions/:id/stop`. The `POST`
routes start or stop agents, so they accept only `application/json` and refuse
a request whose `Origin` is not the server itself: a web page in the person's
browser cannot start an agent on their computer.

## Consequences

- Several agents can work in one project at once, each on its own branch,
  and each conversation continues where it was.
- Follow-ups send only the new message. The agent already holds the earlier
  turns, so ACP's memory is sent once, on the first turn (ADR-0002).
- Sessions are kept until the person removes them. `acp clean` does not touch
  them (it removes `acp/run-*` branches only). Removing sessions is not built
  yet.
- Agent-specific session flags live in `src/sessions/agents.ts` next to the
  registry. They should move into `src/providers/registry.ts` once the
  agent-onboarding work there has landed, so one file again holds everything
  about one agent.

## Alternatives considered

- **Use each tool's "continue the latest conversation" flag** (`--continue`,
  `--last`). Rejected: with several sessions in one project, "latest" is
  whichever finished last, so a follow-up could reach the wrong conversation.
- **Keep the conversation in ACP and resend the transcript each turn.**
  Rejected: it costs the whole history in tokens every turn (ADR-0007, problem
  2), and each tool already keeps its own conversation.
- **One long-running ACP daemon that owns all sessions.** Rejected for now: a
  daemon must be started, watched and upgraded. A worker process per turn
  needs nothing running between turns, and the database is the shared state.
- **Queue turns beyond the limit.** Rejected for now: a queued turn would
  start while nobody is watching; refusing is clearer. Can be added later.
- **Put sessions in the existing `tasks` table.** Rejected: tasks belong to
  the older task engine with its plan graph; a session has a different shape
  and lifecycle.
