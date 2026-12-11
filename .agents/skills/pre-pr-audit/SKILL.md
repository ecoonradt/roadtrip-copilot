---
name: pre-pr-audit
description: Use before declaring any feature, Work Package slice, or PR ready for review. Audits the full git diff against Roadtrip Co-Pilot's recurring review-churn traps and runs the full verification matrix.
---

# Pre-PR Audit & Verification

Catch wiring gaps, mock blind spots, runtime warnings, and contract drift **before** handing a diff to the author. Never trust a prior subagent summary or a happy-path unit test alone.

## 1. Inspect the Full Workspace Delta
1. Run `git status` and `git diff` (and `git diff --cached` if staged) covering all modified and untracked files.
2. Check lockfile consistency if `package.json` changed in `route-builder/` or `infra/` (e.g., verify `npm ci --dry-run --ignore-scripts` passes cleanly).

## 2. 8-Point Pre-Review Trap Checklist
Audit every changed file against these recurring failure modes:

1. **End-to-End Wiring & Entrypoints:**
   Are new props, env vars, SSM parameters, alarms, routes, or adapters wired in `infra/bin/infra.ts`, `scripts/deploy_cloud.sh`, `.github/workflows/`, `route-builder/server/app.ts`, and `aiRegistry.ts`—or were they only passed explicitly inside unit tests?
2. **Mock Blind Spots & Safe Defaults:**
   Do test-friendly constructor defaults silently disable production safeguards (pricing, auth, validation)? Verify production composition roots use strict defaults and tests don't mask broken wiring.
3. **Region, Runtime & Bundle Hygiene:**
   - Zero hardcoded `'us-east-1'` fallbacks in regional AWS SDK clients (`new Client(region ? { region } : {})`).
   - CDK Lambda functions use current, non-deprecated runtimes (aligned with Node 24 LTS / active AWS support) and emit zero deprecation warnings during synth/tests.
   - CDK `NodejsFunction` bundles avoid `import.meta.url` (CJS-safe) and don't accidentally pull heavy dependencies like Fastify into standalone Lambdas.
4. **Zero Silent Fallbacks (`AGENTS.md` Rule 12):**
   No `catch` block swallows OpenRouter, OSRM, Google Places, Brave Search, S3, or OIDC failures to return mock content, fallback routes, or `$0` metered records. Invalid inputs fail with `400`; upstream/config failures bubble loudly (`502`/`503`).
5. **Async Races, Stream/Timer Leaks & Error Isolation:**
   - React async effects/handlers guard post-`await` state updates with `signal.aborted` or monotonic revision counters.
   - SSE and streaming routes clear `setInterval`/timeouts in both `finally` and `reply.raw.on('close')`, and cap tool loops (`MAX_TOOL_ITERATIONS`).
   - Non-critical callbacks (e.g., `onUsage`) are error-isolated and don't stall streams or fail already-billed responses.
6. **Prompt & Output Hygiene:**
   `buildScoutDomainPrompt` stays strictly domain-focused; `<thinking>`/`<think>` blocks and SSE heartbeat comments never leak into driver-facing UI or JSON parsing.
7. **UI Geometry & Browser Fixture Compatibility:**
   No unmocked mount-time `/api/*` calls that break `route-builder/e2e/appHeader.browser.ts`; single-row `56px` header holds across viewports; zero internal debug text in UI.
8. **Living Docs & Rule 13 Hygiene:**
   `AGENTS.md`, `README.md`, `route-builder/AGENTS.md`, `docs/reference/directory-layout.md`, and `docs/README.md` reflect any new files/scripts/env vars; zero ephemeral step/milestone/gate IDs appear in permanent docs or code comments.

## 3. Run the Verification Matrix (Zero-Warnings Bar)
Run the checks directly and observe full output:
1. **Unified CI check (always):**
   ```bash
   ./scripts/ci_check.sh
   ```
2. **Playwright browser acceptance suite (when `route-builder/src/`, API routes, auth, or headers changed):**
   ```bash
   cd route-builder && npm run test:browser
   ```
3. **CDK synth & bundle check (when `infra/` or `route-builder/server/lambdas/` changed):**
   ```bash
   cd infra && npm test && npx cdk synth
   ```
   Confirm zero runtime deprecation or bundling warnings.

## 4. Report Format
- Fix every confirmed defect before presenting the diff. Never weaken, skip, or delete tests to force green.
- In your handoff summary, report exact commands run, observed pass counts, any warnings, and explicitly distinguish checks deferred for live AWS credentials from verified local checks.
- Update the active WP's checklist and Handoff section (or archive the WP and update `ROADMAP.md` if its Definition of Done is complete).
