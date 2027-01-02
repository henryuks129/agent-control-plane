# Security

## Reporting a vulnerability

Please do not open a public issue, discussion or pull request for a security
problem.

Report it privately on GitHub: open the repository's **Security** tab and
choose **Report a vulnerability**. Only the maintainers see the report.

If that button is missing, open an issue titled **Security contact
request** with no details at all. The maintainer will open a private
security advisory and invite you to it, and you report there.

Include what you can of:

- what an attacker can do, and what they need first (for example "a web page
  the user has open", "a malicious skill", "another user on the same
  computer");
- the version or commit, and your operating system;
- steps to reproduce, or a test that fails;
- any idea of a fix.

Leave real keys, tokens and passwords out of the report. Use made-up values.

## What happens next

- We confirm we have the report within 7 days.
- We tell you whether we accept it and how severe we think it is, and we keep
  you informed while we fix it.
- We fix accepted problems on a private branch and publish the fix with a
  GitHub security advisory. You are credited unless you ask not to be.
- Please give us 90 days, or until a fix is released if that is sooner,
  before you talk about the problem in public.

## Supported versions

ACP has not had a stable release yet. Fixes go into the `dev` branch and
then `main`. Use the latest `main`.

## Scope

What ACP protects, and from whom, is in
[docs/security/threat-model.md](docs/security/threat-model.md). In scope:
this repository's code, its CI workflows, the Docker image built from it,
and the site in `site/`.

Out of scope: the coding agents ACP starts (Claude Code, Codex and the
others) and their own sign-in. Report problems in those to their makers.
Problems that need an attacker who already controls the user's account on
the computer are also out of scope.
