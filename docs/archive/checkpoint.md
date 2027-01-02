# Checkpoint Protocol

> **Archived.** Kept as a record only. It describes an earlier plan, or the task engine that has since been removed, not acp as it is today. See [docs/README.md](../README.md) for current pages.


Checkpoints are compact resumability records, not chat transcripts.

Required fields:
- task_id
- phase
- completed
- current
- changed
- tests
- blockers
- next_action

Target: hundreds of tokens, not thousands. Never store secrets or full prompts.
