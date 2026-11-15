---
name: slice-planning
description: Use when planning a feature, multi-session project milestone, or tactical task in Roadtrip Co-Pilot. Aligns on design with the author upfront and breaks work into small, vertical, end-to-end slices with concrete verification plans.
---

# Slice Planning (Author-Aligned Vertical Slices)

Plan work into small, reviewable vertical slices so large initiatives achieve high first-pass quality without multi-day code-review churn.

## 1. Ground Truth & Context First
1. Read governing project docs (`AGENTS.md`, plus `route-builder/AGENTS.md` for web studio work, or `docs/projects/<project>/DECISIONS.md`, `plan/ROADMAP.md`, and any active `WP-XX`).
2. Read the actual entrypoints and wiring roots you will touch (`infra/bin/infra.ts`, `route-builder/server/app.ts`, `route-builder/server/services/ai/aiRegistry.ts`, `route-builder/src/App.tsx`, `app/src/main/...`).
3. Verify external/environment assumptions with read-only checks before designing (e.g., AWS region resolution, `package.json` dependency versions, current supported Lambda runtimes, existing Playwright fixtures in `route-builder/e2e/`). Never trust stale spec assumptions from memory.

## 2. Align With the Author Before Writing the Plan
Surface ambiguities, design trade-offs, failure modes, and scope boundaries to the user **before** writing a full Work Package or code. Use `ask_question` (one decision at a time with a recommended option) or concise direct questions to resolve:
- Error and failure behavior (confirm loud failures; never design silent fallbacks without explicit user approval per `AGENTS.md` Rule 12).
- Scope boundaries and explicit non-goals.
- Real-world wiring (how new env vars, secrets, CLI flags, UI controls, or CDK props reach production entrypoints).

## 3. Decompose Into Thin Vertical Slices
Break the milestone or feature into small, independently reviewable slices:
- **Right size:** Each slice should map cleanly to one focused PR or reviewable diff (typically 1–4 tightly related files + colocated tests). Avoid monolithic steps that span CDK + Lambda + backend routes + frontend UI all at once unless they are tiny and inseparable.
- **End-to-end wiring inside the slice:** If a slice adds a CDK prop, environment variable, route, or service capability, include its real entrypoint wiring (`infra/bin/infra.ts`, `scripts/deploy_cloud.sh`, `.github/workflows/`, `server/app.ts`, `aiRegistry.ts`) in that same slice—never defer wiring to a later slice where unit-test mocks hide an unwired feature.
- **No speculative future micro-tasks:** Only detail the immediate initiative or active milestone (`ROADMAP.md` rule).

## 4. Write Compact Planning Docs
- **Multi-session projects (`docs/projects/<project>/plan/active/WP-XX-<slug>.md`):**
  Keep the WP concise and high-signal (avoid 400-line over-specified prose that drifts from code):
  1. **Objective & Explicit Non-Goals**
  2. **Key Contracts & Invariants** (literal interfaces/HTTP codes where boundaries matter, async/timer cleanup, region/security rules, zero silent fallbacks)
  3. **Ordered Vertical Slices** (each slice lists Target Files & Entrypoint Wiring, Key Behavior, and Exact Verification Command)
  4. **Verification Plan** (`./scripts/ci_check.sh`, `npm run test:browser` if applicable, `cdk synth`)
  5. **Discoveries & Handoff Log**
- **Smaller tactical tasks (`docs/tasks/<slug>.md`):** Single concise markdown file with Goal, Slice Breakdown, Verification, and Findings.
- **Rule 13 hygiene:** Reserve ADRs (`decisions/`) strictly for lasting architectural pivots after aligning with the user. Never reference ephemeral step or milestone IDs inside permanent docs (`AGENTS.md`, `README.md`, `DECISIONS.md`) or code comments.

## 5. Stop for Author Sign-Off
Present the proposed slices and any remaining trade-offs to the user, and wait for explicit approval before moving to `slice-implement`.
