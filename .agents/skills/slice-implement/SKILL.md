---
name: slice-implement
description: Use when implementing a feature slice, Work Package step, or multi-file change. Enforces the Author Slice Gate before editing, end-to-end wiring, unhappy-path tests, and direct verification.
---

# Slice Implementation (Author-Gated Direct Execution)

Implement one bounded vertical slice with high first-pass quality and full author visibility.

## 1. Read Whole Relevant Scope
1. Check `git status` to preserve unrelated user changes.
2. Read the active WP/task slice (if applicable), the target modules in full, and their callers/composition roots (`infra/bin/infra.ts`, `server/app.ts`, `aiRegistry.ts`, `src/App.tsx`).
3. Verify any platform/runtime constraints against `AGENTS.md` and `route-builder/AGENTS.md` (e.g., Node 24 LTS, zero `any`, OSRM literal `;`, Android 100% offline drive loop).

## 2. Author Slice Gate (Pause Before Coding Multi-File Slices)
Before editing code on any multi-file slice or feature task (unless the user already approved the exact slice brief in the current conversation), present a **concise Slice Brief** (5–8 lines max) and wait for explicit approval:
- **Files & Wiring:** Target files + exact entrypoint/DI/CDK wiring files.
- **Contracts & Failure Behavior:** Key types, HTTP status codes (`400`/`401`/`403`/`412`/`502`/`503`), and loud error handling (zero silent fallbacks).
- **Concurrency & Cleanup:** `AbortController`/revision guards (UI) or `finally` + `reply.raw.on('close')` cleanup (streams/timers).
- **Tests & Verification:** Specific wiring + unhappy-path tests to add, plus exact commands to run.

Skip this pause only for small, unambiguous single-file fixes or direct targeted instructions.

## 3. Execute Directly (Orchestration Opt-In Only)
- **Direct by default:** Write the code and tests directly in the active model (e.g., Gemini 4 Hydrogen). Do **not** spawn subagents unless the user selected Orchestrator mode or explicitly requested delegation/parallelism.
- **When delegation is explicitly requested:** Give parallel subagents (`invoke_subagent` / `swarm`) strictly disjoint file sets, omit `Model` (or pass `'inherit'`)—never hardcode `'flash'`—and audit all resulting diffs personally.
- **Wire completely:**
  - Connect new CDK props/alarms/env vars in `infra/bin/infra.ts` (and `scripts/deploy_cloud.sh` / `.github/workflows/` if operator-configured).
  - Never silently disable production safeguards in constructors when optional test dependencies are passed; require explicit opt-out flags if tests need them.
  - Isolate non-critical telemetry/usage callbacks (`try/catch` or promised collection) so they never turn a completed/billed API call into a false request failure or stall SSE streams.
  - Keep CDK `NodejsFunction` bundles CJS-safe (no `import.meta.url`) and use current, non-deprecated Lambda runtimes.

## 4. Write Wiring & Unhappy-Path Tests
- Colocate Vitest tests (`*.test.ts(x)`) next to modules; do not recreate `route-builder/tests/`.
- Test **real wiring and edge cases**, not just mocked props:
  - Unknown/excluded IDs returning `400`, missing upstream config/pricing returning `503`, upstream failures returning `502`.
  - Mid-stream abort/disconnect cleaning up timers and recording partial state once.
  - Stale async UI responses suppressed via `AbortController` or revision counters.
  - Snapshot/restore `process.env` in `beforeEach`/`afterEach`.

## 5. Verify & Log Discoveries
1. Run focused tests (`npx vitest run <file>` or `./gradlew testDebugUnitTest`), `npm run lint`, and `npm run typecheck` (including `typecheck:tests`).
2. If an API/SDK surprise forced a tactical adjustment, log it in the active WP's Discoveries section and update the slice contract in place; stop and consult the user before making any architectural pivot (`AGENTS.md` Rule 13).
3. Before declaring the slice or PR ready for review, run the `pre-pr-audit` skill.
