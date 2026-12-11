# Antigravity Harness & Gemini 4 Workflow Rules

Scope: Antigravity-specific execution conventions implementing [`AGENTS.md`](../../AGENTS.md) Section 6.

## 1. Default Mode: Direct Collaboration
* Work directly in the user's selected session model (e.g., Gemini 4 Hydrogen). Do **not** spawn subagents or force a custom orchestrator-worker split by default.
* **Author Slice Gate:** Before editing code on multi-file slices or feature work, present a concise **Slice Brief** (target files & wiring, key contracts/status codes, failure behavior, tests, verification commands) and wait for explicit author approval. Execute small, unambiguous single-file fixes directly without extra ceremony.

## 2. Gemini 4 Prompting & Execution Hygiene
* **Whole-context reading:** Read complete relevant files, callers, and composition roots (`infra/bin/infra.ts`, `route-builder/server/app.ts`, `aiRegistry.ts`) before planning or patching—never extrapolate from partial snippets or old specs.
* **Verify live ground truth:** Check actual SDK/runtime/region configs (`package.json`, `aws configure get region`, CDK targets) instead of copying stale defaults (e.g., never introduce deprecated Lambda runtimes). When checking live AWS state or cloud deployment status in `us-east-2` (CloudFormation stack `RoadtripCopilotCloudStack`, S3 objects, Bedrock metadata, CloudWatch alarms), prefer `aws-mcp` (`aws___run_script`) over Bash `aws` CLI per `aws-mcp` instructions, falling back to `aws` CLI only if `aws-mcp` is unavailable—and never invoke paid Bedrock inference (`Converse`/`ConverseStream`) unless explicitly instructed (`AGENTS.md` Rule 14).
* **No silent fallbacks or mocked-out wiring:** Wire new options/props/env vars end-to-end in the same slice, fail loudly on upstream errors (`AGENTS.md` Rule 12), and write tests that cover real wiring and unhappy paths—not only mocked props.
* **Modular workflows via skills:** Activate the `.agents/skills/` workflows (`slice-planning`, `slice-implement`, `pre-pr-audit`) when planning initiatives, executing slices, or preparing a PR.

## 3. Opt-In Orchestration & Subagents (Argon Orchestrator / `invoke_subagent` / `swarm`)
Only delegate when the user explicitly selects Antigravity's Orchestrator mode or asks for parallel subagents/swarm:
* **`invoke_subagent` parameters:** Call with `TypeName` (`'self'` for edits/commands, `'research'` for read-only exploration), `Role` (2–5 word title), `Prompt` (self-contained: Goal, Exact File Paths, Constraints, Verification), `Workspace` (`'inherit'` or `'branch'`).
* **Model discipline:** Omit `Model` (defaults to `'inherit'`) so the user's chosen model or native Orchestrator routing applies. **Never hardcode `'flash'` for code implementation.** Use `'research'` for read-only codebase exploration when needed.
* **Disjoint ownership & personal verification:** Give parallel workers strictly non-overlapping files. A subagent's self-report is never sufficient—personally inspect `git diff` and run verification commands (`./scripts/ci_check.sh`, `npm run test:browser`) before reporting completion.
