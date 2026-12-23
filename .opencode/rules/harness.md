# OpenCode Harness Adapter

Scope: OpenCode mechanics for AGENTS.md Section 6C. Engineering rules live in AGENTS.md and the
subproject handbooks (auto-loaded into every session, including subagents) — this file adds only
harness-specific mechanics and never restates project rules. Orchestration is opt-in; direct
collaboration is the default.

## Delegation tool: `subagent`
* `agent` — built-ins: `general` (broad tools; cannot spawn subagents) and `explore` (read-only
  search). Checked-in profiles: `diff-reviewer` and `plan-reviewer` (read-only, permission-enforced;
  edit only `tmp/**` findings). Do NOT shadow built-ins with same-id agent files.
* `prompt` — the full task. Workers start with fresh context but inherit AGENTS.md and this file.
  Implementation prompts use the Contract-First shape below. Reviewer prompts stay neutral: the
  diff/base or plan path, pointers to the objective and rules, and a unique `tmp/` findings path —
  never a fix list, earlier findings, or an expected-bug checklist.
* `model` — pass only on an explicit user request or to satisfy the independence check below;
  otherwise let the profile/session default apply. Subagents run in the background; continue with
  non-overlapping work and never poll.
* `sessionID` — continue a specific worker conversation. Never reuse an implementation worker's
  session as a reviewer (or vice versa).

## Model resolution
* Resolve model ids from the live catalog at dispatch time (the `models` tool). Never pin
  subscription model ids, quota estimates, or provider mixes in checked-in files — they drift.
* The main session's model is always the user's manual choice; nothing here binds it.
* Independence: a subagent's underlying model must differ from the main session's, and an
  independent reviewer's must differ from every implementation model used on the same change.
  Underlying id = catalog id after `provider/`, with `#variant` and a trailing `-free` stripped.
* Fail loud (AGENTS.md rule 12): on quota, permission, or launch failure, stop, preserve partial
  work and findings, report the exact model and raw error, and let the user choose a replacement.
  Never substitute a model silently.

## Contract-First worker prompt shape

```text
Task: <one-sentence objective, plus how to reproduce it>
Files (only these): <paths>
Required behavior: <literal signatures / status codes / data shapes / migrations>
Invariants: <abort, timers, cleanup, concurrency, region/offline rules>
Do not: <project-specific negatives>, write placeholder bodies, `// TODO` stubs, `...`
         ellipses, or superficial mocks, spawn nested agents, commit, push, deploy,
         run destructive git commands, or make unrelated edits
Tests: add a failing regression first, then run: <exact commands>
Report: files changed, exact commands, raw results, anything unresolved.
```

## Hard limits
* No nesting: the reviewer profiles carry `subagent -> deny`, and `general` cannot spawn subagents.
* A worker's success report is not verification. Personally audit the full diff and run the
  repository's required suites (`./scripts/ci_check.sh`, `cd route-builder && npm run test:browser`).
