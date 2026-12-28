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
is `done`; the person reads the answer and decides. An agent that has to ask
uses the tool in §10, which is a recorded fact and not a guess.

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
the list of busy sessions, not queued, unless it already waits in a session's
queue (§9): a queued message waits for a free slot.

Why 3: every session spends the same plan the person already pays for, and
Codex and Claude plans share one rate limit across all their conversations,
so many parallel turns mostly reach the limit sooner. Each agent process also
holds several hundred MB of memory. Above all, every session ends in a branch
the person must review; three is about what one person can follow at once.
Refusing keeps the behaviour predictable: nothing starts later that the
person did not line up themselves.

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

### 9. A visible queue per session

A message sent while the agent works can wait its turn. The person sees what
waits, in order, above the message box, and can edit, remove or move each
message until it starts. When a turn finishes well, the next message starts
as a normal follow-up, one at a time.

**Why this changes the earlier decision.** Queueing was first rejected
because work could start while nobody is watching. That holds for a hidden
queue that starts whatever was refused. It does not hold here:

- the person wrote each message for this session and put it in this order;
- the whole queue is on the page and in `acp sessions <name>`;
- anything unexpected pauses it, with the reason, until the person resumes it.

**What pauses it.** A turn that fails or loses its worker, a Stop, a restart
of the server or the computer, and a message that could not be started (its
agent is signed out, a file it names has gone). The pause is written in the
same transaction that ends the turn, so nothing can start in between. A
message sent while the queue is paused and the agent is idle starts at once
and leaves the queue paused.

**After a restart.** Each message records when the person last agreed to it:
when they added it, or pressed Resume. A queue holding a message agreed to
before the restart is paused by the first command, request or worker that
looks at the sessions, before it can start anything. Only that time counts: a
turn run since, or an edit, is not a Resume. Opening the app counts as a
restart even if only the terminal was used before, so the message shown says
that the work was queued before acp or the computer last started.

A pause keeps its reason until a turn is stopped: a stop that finds nothing
running, or cannot be confirmed, does not replace what the person was told.

**Stop.** Stop cancels the turn that is open. If that turn came from the queue
and its worker had not yet taken it, the message is cancelled with it: it
stays in the thread as a stopped turn, where it can be read and sent again.
Resume carries on with the messages after it.

**Never lost, never sent twice.** One transaction marks the message as
starting and opens its turn, so of several processes trying at once only one
succeeds. The message leaves the queue only when the turn's worker takes the
turn over, before it starts the agent. A turn that ends without that, other
than by a Stop, never reached the agent: it is taken back and its message
returns to its place, paused. The next turn then gets the same number, so each
opening of a turn has an identity of its own, which its worker must show to
take the turn: a worker left from the earlier opening can neither take the
message nor run the words it had read. If the worker is lost after that point ACP cannot know what the agent
read, so the turn stays in the session as needing the person and is not sent
again.

**Who starts the next message.** The worker, after its own turn, so a queue
moves on with the app closed, as a turn does. The server also looks every two
seconds, for a slot freed by a stop or a lost worker, and so does
`acp follow` while the session it follows is idle with messages waiting. With
the app closed, the worker stays until its agent is confirmed gone; if it is
lost before that, `acp follow` and `acp sessions` start what waits. `acp
sessions` starts only what it lists, or the one session it is asked about: a
look at one project starts no agent in another. When
several sessions wait for a slot, the one idle longest goes first.

**Approval.** A turn is opened only if the session has no decision, checked
under the same lock an approval is recorded with. So an approval and a queued
message can never both start. An approval is also refused when a turn has
opened since its changes were read, even one that has already ended. Messages still queued when the thread closes
are not run; the review says so before the person decides, and their text
stays in the thread to copy.

**In the terminal.** `acp send <session>` still refuses a busy session, so
scripts keep their meaning. `acp send <session> --queue "<message>"` waits
instead, `acp send <session> --resume` starts a paused queue again, and
`acp sessions <session>` lists what waits. `acp follow` stays until the queue
is done or paused. Editing and moving messages is done in the app.

**Storage.** `session_queue` holds the messages, `session_queue_pauses` the
reason a queue is paused, and `session_queue_versions` a count of its changes,
so a page can tell which of two answers is newer. Of what was added to a
message with +, only the checked names are kept; they are checked again when
it starts.

**Going back to an older version.** An ACP from before the queue neither shows
nor starts queued messages; they are there again after the next upgrade. If it
ended a turn that was opened for a queued message, the message comes back
paused, with a note to check whether it ran. That note is kept with the
message: it stays beside any newer reason for the pause until the person
resumes the queue or removes the message. The pause's reason repeats it, for an
ACP that has the queue but does not know of notes kept with messages. A turn it finished or stopped is
not sent again. If it stopped a turn, or ended one that needed the person,
what waited behind that turn stays paused until Resume.

### 10. Questions for the person

An agent sometimes needs a decision only the person can give. These agents run
without a terminal, so their own question tools have nobody to ask: one
reports success and shows the question to nobody.

ACP gives each turn one MCP tool instead, `ask_user`. It takes up to eight
questions, each with up to four choices, records them, and tells the agent to
end its turn. The session then shows `needs you`, with the questions above the
message box. The person picks a choice or writes their own words, and the
answers start the next turn of the same conversation.

**Why the turn ends.** An agent that waited for the answer would hold a
session slot and its memory for hours, and a restart would lose the question.
An ended turn survives both.

**The first request says so.** The tool's description was not enough in
practice: the agent asked in its reply, which ends the turn as `done`. A short
note goes with the request that starts a conversation, and only when the agent
was given the tool.

**While a question is open** the queue behind it waits, without a pause of its
own, and any other message waits in the queue. Stop cancels the question. One
transaction takes the question and opens the answer's turn, so an answer is
used once; a turn that never reached the agent leaves the question open again.
An agent that outlives its turn can no longer ask.

**What the tool may do.** Only ask. It is started for one turn, and secrets
and control characters are removed from its text, which is shown as plain
text. It is added to the turn's own settings and never to the person's. Where
it cannot be passed safely (some paths on Windows), the agent runs without it.

**In the terminal.** `acp sessions <session>` shows the questions and
`acp answer <session> "<answer>"...` answers them, in order. The number of a
choice stands for that choice.

**Storage.** `session_questions`: session, turn, questions, state, and the
session as it was, to go back to when the answer's turn does not start.

### 11. Plan first

The person can ask for a plan before anything changes. The agent works that
turn in the read-only mode it already has (§2) and replies with the plan. The
session then shows `needs you`, and the person either goes ahead or says what
to change, which gives a new plan. Only the go-ahead lets the agent edit, in
the session's own worktree as always; the result still needs approval.

**Held by the mode, not by the prompt.** While a plan is wanted the session's
stored mode is `ask`, so each agent's own read-only mode applies: Codex's
sandbox, and the plan modes of Claude Code and OpenCode. The go-ahead sets it
to `edit` in the transaction that opens its turn. An older ACP that opens such
a session therefore also only reads. An agent without a read-only mode is
refused.

**A go-ahead is for the plan that was read.** It names the turn that wrote the
plan and is refused when a newer turn exists. A turn that failed or was stopped
leaves nothing to go ahead with; the next message carries on planning.

**The queue** waits while a plan is ready, and goes on after the go-ahead has
had its turn. Words about the plan do not wait behind it: what is queued was
written for after the work. A message that itself asks for a plan is never
queued, because the queue would lose that wish and let the agent edit; a busy
session refuses it.

**Skills** chosen for the request stay until its plan has been carried out.

**In the terminal.** `acp new <agent> --plan "<request>"` starts with a plan
and `acp go <session>` goes ahead. `acp send` says what to change.

**Storage.** One column, `sessions.plan`: `writing` or `ready`. The plan is
the agent's message in the session's output, not a second copy.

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
- **Queue new sessions beyond the limit.** Rejected: a refused session would
  start later, out of sight. Messages in a session's own visible queue are
  different (§9).
- **Let only the server start queued messages.** Rejected: a queue made in the
  terminal would never move without the app open.
- **Put sessions in the existing `tasks` table.** Rejected: tasks belong to
  the older task engine with its plan graph; a session has a different shape
  and lifecycle.
