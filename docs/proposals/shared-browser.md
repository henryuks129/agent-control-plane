# Proposal: one shared browser for all agents

**Status:** For discussion. Nothing here is decided or built. Artifacts are
out of scope.

## Terms used once

- **MCP (Model Context Protocol):** how coding agents call outside tools. acp
  already runs one MCP server, `acp mcp`, for memory (`docs/guides/mcp.md`).
- **Browser MCP server:** an MCP server that drives a real browser so an agent
  can open pages, click, type, read the page and take screenshots. Two common
  ones are Playwright MCP (https://github.com/microsoft/playwright-mcp) and
  Chrome DevTools MCP (https://github.com/ChromeDevTools/chrome-devtools-mcp).
- **Profile:** the folder where a browser keeps cookies, sign-ins and history.
  Whoever controls the profile is signed in as the person on those sites.
- **Accessibility snapshot:** a text outline of a page (buttons, links, text)
  that a model can read for far fewer tokens than an image.
- **Evidence:** in acp, what a review shows as fact, kept apart from a model's
  judgment (AGENTS.md rule 12, ADR-0004).

## The problem

Agents should check their work in a real browser: does the page load, does
the button work, what does it look like. Today each agent brings its own
browser tool, or none. That means different behaviour per agent, a separate
profile and sign-ins per agent, screenshots scattered in each tool's own
folder, and nothing acp can attach to a review. Henry wants one browser that
every agent uses, possibly imported from the tool the person already uses.

## What exists today

- No browser tool in acp. `acp mcp` offers memory and checkpoint tools only
  (`src/mcp/server.ts:62-157`).
- ADR-0007 names the problem: browser and computer use "are locked to the
  vendor that ships them" (lines 24-25).
- ADR-0007 §5 decides that acp ships its own browser, computer-use and
  terminal tools **for bare API models only**, and that "vendor-built
  features stay with their vendor" (lines 180-182). A browser shared by every
  agent, including vendor agents, would change that decision. It is still an
  open action item (line 413).
- Review findings carry an `evidence` field (`src/core/types.ts:166`), so a
  screenshot path or page snapshot could be attached as evidence without a
  new concept.
- Every task runs in its own Git worktree (AGENTS.md rule 6), so several
  agents may need a browser at the same time, each on its own preview.

## How the existing browser servers work (from their official docs)

- **Playwright MCP** reads pages through Playwright's accessibility tree
  rather than pixels; screenshots are a separate tool, and clicking by
  coordinates needs the `vision` capability. By default it keeps a
  persistent profile; `--isolated` keeps the profile in memory only;
  `--storage-state` loads saved sign-ins into an isolated session;
  `--cdp-endpoint` attaches to a browser that is already running; `--port`
  runs it as one HTTP server several clients can connect to, and
  `--shared-browser-context` shares one browser context across them.
  `--allowed-origins` and `--blocked-origins` exist, but the README warns
  they are not a security boundary and do not affect redirects.
  `--save-session` and `--output-dir` keep session output; video and tracing
  are tools the agent calls. (https://github.com/microsoft/playwright-mcp)
- **Chrome DevTools MCP** adds performance traces, network requests and
  console messages besides screenshots. `--browser-url` connects to a
  running Chrome with remote debugging on; `--autoConnect` connects to a
  local Chrome 144+ after the person clicks Allow; `--isolated` uses a
  temporary profile deleted on close. Its default profile is
  `~/.cache/chrome-devtools-mcp/chrome-profile`, reused across runs, one
  browser at a time. It warns that it "exposes content of the browser
  instance to the MCP clients". Usage statistics are collected by default
  (`--no-usage-statistics` turns it off), and performance tools may send
  trace URLs to a Google service unless `--no-performance-crux` is set.
  (https://github.com/ChromeDevTools/chrome-devtools-mcp, `docs/configuration.md`,
  `docs/advanced-usage.md`)

Both are usable by any agent that speaks MCP, so "one browser for all agents"
does not need acp to write a browser from scratch.

## Options

### Option 1: acp runs one browser service and gives it to every agent

acp starts one browser MCP server (for example Playwright MCP over HTTP on
`127.0.0.1`) and connects every agent it launches to it, alongside `acp mcp`.
Each task gets its own tab group or isolated context; acp stores every
screenshot, snapshot and console log in the task's run folder.

- **Token cost:** low if agents read accessibility snapshots and take
  screenshots only when asked; screenshots as images are the expensive part.
- **Privacy:** one place to control what the browser can reach and what is
  kept. Usage statistics can be switched off centrally.
- **Effort:** medium (start/stop, per-task isolation, attaching to agents,
  storing evidence). Attaching servers to agents automatically is not built
  yet (`docs/guides/mcp.md`, "Not built yet").
- **What breaks:** changes ADR-0007 §5 for vendor agents. Agents that also
  have their own browser may use that instead unless told not to; acp can
  instruct, but cannot always remove a vendor's built-in tool.

### Option 2: import the browser tool the person already uses

acp reads which browser MCP server the person has set up in their current
agent and registers the same one for every other agent.

- **Token cost:** same as the tool itself.
- **Privacy:** inherits whatever that tool collects, and possibly the
  person's own signed-in profile.
- **Effort:** small per agent, but each agent stores its config differently,
  and a browser built into an agent (not an MCP server) cannot be moved.
- **What breaks:** still one browser per agent process unless the tool runs
  as a shared server; evidence still lands in different places.

### Option 3: hybrid — acp's shared browser by default, person may point it at their own

Option 1, plus a setting to attach the shared service to a browser the person
already runs (`--cdp-endpoint` / `--browser-url` / `--autoConnect`) when they
need their real sign-ins.

- **Effort:** medium, slightly more than Option 1.
- **What breaks:** attaching to the person's real browser gives agents their
  real sessions (see Security).

### Profiles and sign-ins (applies to all options)

- **(a) A clean acp profile per project, kept between runs.** The person signs
  in once inside it for test accounts. No access to their everyday browser.
- **(b) Isolated per task**, signed-in state loaded from a saved file
  (`--storage-state`). Clean every time; needs that file kept secret.
- **(c) The person's real browser profile.** Everything is already signed in;
  every agent can act as the person on every site.

### Screenshots and recordings as review evidence

- Keep per task: final screenshot of each page checked, accessibility
  snapshot, console errors, and failed network requests. Recording video and
  traces only when the person asks, because they are large.
- Store under the run's artifacts (`.data/artifacts`, `src/core/config.ts:84`),
  and link them from the finding's `evidence`, so a reviewer sees what the
  agent saw, separate from what the agent concluded.
- Scan text evidence for secrets before saving (AGENTS.md rule 11); images
  can show secrets too, so they should never be committed to Git.

### Security

- Bind the browser service to `127.0.0.1` only, with a token per agent.
- Default to an allow-list of local preview addresses; any other site needs
  the person's approval. The origin flags are not a security boundary on
  their own (Playwright MCP README), so acp would also need to say so plainly.
- Treat page content as untrusted: a page can contain text that tries to
  instruct the agent. Agents must not act on page text as instructions.
- Never type passwords or payment details for the person; sign-ins are done
  by the person inside the acp profile.
- Turn off third-party usage statistics by default.

## Recommendation (my judgment, not a decision)

Option 3 with profile (a): acp runs one shared browser service for all
agents (built on an existing browser MCP server rather than a new browser),
using a clean acp profile per project and local preview addresses only, and
an advanced setting to attach to the person's own browser. Evidence
(screenshot, snapshot, console errors) is saved with the run and linked from
review findings. This gives one place for sign-ins, privacy settings and
evidence, which Option 2 cannot. It does mean revising ADR-0007 §5.

## Questions for Henry

1. Should the shared browser apply to vendor agents too, which reverses
   ADR-0007 §5 ("vendor-built features stay with their vendor")? Or only to
   agents acp runs as bare API models?
2. If an agent has its own built-in browser, should acp ask it to use the
   shared one instead, or leave the choice to the agent?
3. Which base: Playwright MCP, Chrome DevTools MCP, or both (Playwright for
   checking pages, DevTools for performance and network)?
4. Is "import from my current tool" a must, or is acp's own shared browser
   enough with an option to attach to your real browser?
5. Which profile by default: a clean acp profile per project, isolated per
   task, or your real browser?
6. Which sites may agents open without asking: only local previews, also the
   pull-request preview address, or any site?
7. What evidence should be kept for every check: screenshot only, or also
   snapshot, console and network errors? Should video be kept, and for how
   long?
8. Should a review be allowed to pass a UI change without browser evidence?
9. Should acp ever let agents sign in to sites on your behalf, or must you
   always do sign-ins yourself?
