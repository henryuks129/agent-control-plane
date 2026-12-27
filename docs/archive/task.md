# Task Protocol

> **Archived.** Kept as a record only. It describes an earlier plan, or the task engine that has since been removed, not acp as it is today. See [docs/README.md](../README.md) for current pages.


A task is the unit of work and context boundary.

Required:
- id
- title
- type
- objective
- scope.allowed
- acceptance
- review.required

Optional:
- dependencies
- design.required
- architecture.required
- priority
- model_preferences

Agents must not expand scope without recording a reason and requesting orchestration approval.
