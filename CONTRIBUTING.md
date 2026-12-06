# Contributing to Agent Control Plane (ACP)

Thanks for helping. This page tells you how to get a change accepted.

## What ACP is

A free, open-source workspace where the coding agents you already use share
one memory, work in parallel, and change nothing until a person approves it.
The [README](README.md) has the overview and the roadmap. The reasons behind
each decision are in [docs/decisions](docs/decisions).

## Set up

You need Node.js 22.15 or newer on the 22.x line, or 23.10 and newer and Git. Docker is optional.


```bash
git clone https://github.com/henryuks129/agent-control-plane.git
cd agent-control-plane
npm install
npm run typecheck
npm run build
npm run web:build
npm test
```

To run the app: `acp start`, then open
<http://127.0.0.1:4317>. While working on the app itself, `npm run web:dev`
serves it with live reload and passes `/api` to that server. To run it in Docker, follow
[docs/guides/docker.md](docs/guides/docker.md).

## What we accept from outside the team

**ACP does not accept feature pull requests from people outside the team.**
Bug fixes are welcome from anyone. If you have an idea for a feature, open an
issue and describe the problem it solves; the team decides whether and how to
build it. The team is everyone with write access, listed in
[.github/TRIAGE_EXEMPTIONS.td](.github/TRIAGE_EXEMPTIONS.td). Being on the
vouch list does not change this.

- **A bug fix** makes ACP do what it already claims to do: the README, the
  docs, the CLI help, or a test describe the behaviour, and ACP does
  something else. It adds no new command, option, setting, screen or
  integration. Title it `fix: …`, and include a test that fails without
  your fix.
- **A feature** adds something ACP does not do yet, or changes what it is
  meant to do: a new command, option, setting, screen, provider, agent or
  integration, or a change to how an existing one behaves on purpose. Title
  it `feat: …`.
- **Not sure?** Open an issue first and ask. Documentation fixes, typo fixes
  and test-only changes are welcome from anyone and are not features.

A pull request from outside the team whose title starts with `feat` is
labelled `outside-feature` (see [How pull requests are triaged](#how-pull-requests-are-triaged)).
A team member may close it with a pointer to an issue. Do not retitle a
feature as a fix to get past the label; the team reads the change, not only
the title.

## How a change reaches users

```text
your branch → pull request → dev → pull request → main
```

1. Branch from `dev` (or fork the repository). Name the branch for what it
   does: `fix/…`, `feat/…`, `docs/…`, `chore/…`.
2. Open a pull request into `dev`. It is the default, so you do not have to
   choose it.
3. The required checks must pass. They are the gate: no approval is
   required. Then someone on the team (see [Who merges](#who-merges))
   merges it. Nobody pushes to `dev` or `main` directly.
4. Pull requests into `dev` are squashed into one commit.
5. When `dev` is known to be free of bugs, the maintainer opens a pull
   request from `dev` into `main` and decides when it merges. `main` accepts changes from nowhere else,
   and the website is published from it.
6. Your branch is deleted automatically when its pull request is merged or
   closed. It can be restored from the pull request page.

## Who merges

The checks decide whether a pull request *can* merge; the team decides
whether it *should*.

- **The required checks** are "Typecheck, build and test" and "Docker image
  starts and is healthy", plus "Only dev merges into main" for `main`. A pull
  request with a failing or missing check cannot merge, whoever you are.
- **The team** is everyone with write access, listed in
  [.github/TRIAGE_EXEMPTIONS.td](.github/TRIAGE_EXEMPTIONS.td). Anyone on the
  team may merge a pull request into `dev` once its checks pass. Reviews are
  welcome and encouraged, but none is required. The maintainer is asked for
  a review automatically ([.github/CODEOWNERS](.github/CODEOWNERS)); that is
  a request, not a gate.
- **Automated reviewers.** CodeRabbit ([.coderabbit.yaml](.coderabbit.yaml))
  and GitHub Copilot review pull requests into `dev` and `main`. Their
  comments are advice: they never approve or request changes, and neither
  is a required check. They are asked to label each finding as evidence or
  opinion; treat opinion as optional.
- `dev` and `main` cannot be deleted or force-pushed. `dev` takes squash
  merges only and `main` takes merge commits only.

## How pull requests are triaged

Bots label every pull request so reviewers can see at a glance what it is.
The labels do not block a merge.

- **Who opened it.** `vouch:trusted` for the team, bots, and people listed in
  [.github/VOUCHED.td](.github/VOUCHED.td); `vouch:unvouched` for everyone
  else; `vouch:denounced` for accounts the vouch list denounces. A team
  member vouches for someone by adding them to `VOUCHED.td` in a pull
  request. Comment `/recheck-vouch` on a pull request to relabel it.
- **Features from outside the team.** A pull request whose title starts
  with `feat` (`feat:`, `feat(scope):`, `feat!:`) from anyone not on the
  team, vouched or not, gets `outside-feature`. Renaming the pull request
  updates the label. Nothing is closed automatically yet; the workflow only
  logs that it would close it.
- **How big it is.** `size:XS` (under 10 changed lines) through `size:XXL`
  (1,000 or more). Test files are not counted unless the pull request only
  changes tests, so adding tests never makes a change look bigger.
- **Limits for people outside the team and the vouch list.** At most 3 open
  pull requests at a time; a 4th is closed with a note and can be reopened
  later. A pull request that conflicts with its base branch gets
  `needs-rebase`, and is closed if it still conflicts after 7 days with no
  activity. A team member can add `keep-open` to stop that. These limits
  only log what they would do until the maintainer turns them on with the
  repository variable `PR_LIMITS_ENFORCE`.

The rules live in [.github/scripts/pr-rules.cjs](.github/scripts/pr-rules.cjs)
and are tested in `tests/pr-rules.test.ts`.

## Pull requests

Fill in the template. It has four parts:

- **Problem:** what is wrong or missing, and who it affects.
- **Change:** what you changed, in a few lines.
- **Scope:** which files or areas change, and what you left out on purpose.
- **Verification:** the exact commands you ran and what they printed. For a
  bug fix, show a test that fails before your change and passes after.

Keep a pull request to one purpose. Small ones are reviewed sooner.

## Commit messages and pull request text

- Start with the kind of change: `feat:`, `fix:`, `docs:`, `ci:`, `chore:`,
  `test:`, `refactor:`. Then say what changed, in the present tense.
- Do not add dates or timestamps. Git records them.
- Do not add tool or AI attribution lines such as "Generated with…" or
  "Co-authored-by" for an assistant. The person who opens the pull request
  is responsible for it, whatever tools they used.
- Describe ACP on its own terms. Do not name or compare other products.

## Code

- TypeScript, Node built-ins first. Ask before adding a dependency.
- Comment the *why*: the reason for a decision, a limit, or a trap. Leave
  out comments that repeat what the code already says.
- Add or update tests for behaviour you change. Tests live in `tests/` and
  run with `npm test`.
- Never commit secrets. `.env` files are ignored; keep it that way. Secrets
  must not appear in task state, checkpoints, logs, prompts or Git.

## Rules that do not bend

These come from [AGENTS.md](AGENTS.md) and apply to people and agents alike:

1. An agent gets only the context its task needs, never the whole repository
   by default.
2. Git is the source of truth for code.
3. Agents work in their own Git worktrees.
4. Every meaningful change passes deterministic checks before it merges.
5. Review findings keep evidence apart from model opinion.
6. Reuse the design library before inventing a component. Changes to the
   canonical library need approval.
7. Which provider or model is used is configuration, not logic in the code.

## Using AI agents to contribute

You are welcome to. The same rules apply: one purpose per pull request, real
verification output, and you have read and understood what you submit.

## Reporting a problem

Open an issue and say what happened, what you expected, and how to make it
happen again. Leave out keys and passwords. For a security problem, do not
open a public issue; use GitHub's private vulnerability reporting on the
repository's Security tab.

## Licence

ACP is [MIT licensed](LICENSE). By contributing, you agree your contribution
is released under the same licence.

If a limit job has already sent a close request when you restore `keep-open`, wait for that job to finish, then reopen the pull request with `keep-open` still attached. The reopened event preserves the exemption.

If an open-limit run fails while reading current state, it leaves the request open rather than guessing. A maintainer must rerun that failed workflow after the API recovers, or enforce the limit manually. The scheduled conflict sweep does not retry open-limit enforcement.
