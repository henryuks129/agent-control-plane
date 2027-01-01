# Run acp yourself

This guide goes from nothing to a working thread, three ways: in the
**desktop app**, the **web app** in your browser, or the **terminal**. All
three run the same acp and share the same threads, so you can start in one
and carry on in another.

A *thread* is one conversation with one agent about one piece of work. The
agent works in its own copy of your project (a Git worktree), so nothing in
your project changes until you approve it.

## What you need

- **Git**, and **Node.js** 22.15 or newer on the 22.x line, or 23.10 or newer.
  Check with `git --version` and `node --version`.
- **At least one coding agent, installed and signed in.** Threads work with
  Claude Code, Codex and OpenCode. No paid plan? OpenCode has free models
  ([Free models](free-models.md)).
- **A project in Git with at least one commit**, because a thread starts from
  a commit. For a new folder:

  ```bash
  mkdir my-project && cd my-project
  git init
  echo "# My project" > README.md
  git add README.md
  git commit -m "First commit"
  ```

## Step 1: get acp (once)

In a folder of your choice, not inside your project:

```bash
git clone https://github.com/henryuks129/agent-control-plane.git
cd agent-control-plane
npm install
npm run build
npm link
```

`npm run build` builds acp's server, the `acp` command and the web app.
`npm link` makes the `acp` command work in any folder. Check it with
`acp help`.

## Step 2: check your agents

From your project folder:

```bash
acp agents
```

Each agent shows whether it is installed, signed in and ready, and what to
do if it is not. To sign in to one, run `acp connect <agent>`, for example
`acp connect claude`.

## The desktop app

The desktop app is acp in its own window, with acp's server running inside
it. Once a release is published, you can download an installer instead of
building it: [The desktop app](desktop.md) says which file to pick and how to
open it the first time. To run it from the code, from the
`agent-control-plane` folder (after step 1):

```bash
cd desktop
npm ci
npm start
```

The first `npm start` downloads Electron, so it takes a while. Then:

1. The app asks for a project folder. Choose your project.
2. Click **New thread**.
3. Under the message box, open **Choose an agent** and pick one that says
   *ready*.
4. Type what you want, for example *Say in one sentence what README.md
   contains*, and press Enter.

The thread opens and shows the agent's work as it goes. To switch projects later, use **File → Open Project…** or **File → Open
Recent**. Installers for macOS, Windows and Linux
are described in [desktop/README.md](../../desktop/README.md), which also
covers a start-up problem on Ubuntu 24.04 and later.

## The web app

From your project folder:

```bash
acp start
```

acp prints its address, `http://127.0.0.1:4317`. Open it in your browser,
or run `acp open` in another terminal to open it for you. A browser run by
your own user account connects by itself. On Windows, for now, click the link
`acp start` prints instead; it works once, and `acp open` gives a new one.
Then:

1. Click **New thread**. Your project is already selected.
2. Under the message box, open **Choose an agent** and pick one that says
   *ready*.
3. Type what you want and press Enter.

The thread shows the agent's work as it goes, and threads you started in the
terminal appear in the list on the left. To stop acp, press Ctrl+C in the
terminal where it runs. To run it in Docker instead, see [Docker](docker.md).

## The terminal

From your project folder, start a thread with an agent and a request:

```bash
acp new opencode "Say in one sentence what README.md contains."
```

acp prints the thread's name, for example `say-in-one-sentence`, and the
commands to follow it. Then:

```bash
acp follow say-in-one-sentence
acp send say-in-one-sentence "Now say how many lines it has."
acp sessions
```

- `acp follow` prints the agent's work as it goes. It ends when the agent
  stops, or press Ctrl+C.
- `acp send` sends a follow-up to the same thread.
- `acp sessions` lists the threads in this project and what each is doing.
  `acp sessions <name>` shows one, with its checkpoint.
- `acp stop <name>` stops a thread that is working. Its worktree is kept.

Without `--edit` the agent only reads and answers. Add `--edit` to let it
change files in its own worktree, for example
`acp new opencode --edit "Fix the failing test"`.

## When a thread stops and says it needs you

The thread shows why. The most common reasons:

- **The agent's sign-in was refused.** `acp agents` can still say the agent
  is ready, because it only checks that the agent is signed in, not that the
  sign-in still works. Sign in again with `acp connect <agent> --again`, then
  send a follow-up.
- **"Model not found" or "model not supported".** The agent's own default
  model is not on your plan. Change the default in the agent's own settings,
  or, in the terminal, name a model:
  `acp new opencode --model opencode/big-pickle "..."`. `acp agents` lists
  each agent's models.

## What next

- Review and approve the changes a thread made: **Review** in the app.
- [Connect your agents](agents.md): every agent, and what each can do
- [Project memory](memory.md): what every agent is told about your project
- [All the documentation](../README.md)
