# Route Scout Cloud: Working Model & Multi-Session Execution Protocol

## 1. Motivation: Eliminating Drift & Multi-Round Review Churn

Large architectural initiatives spanning multiple sessions fail when plans become monolithic static checklists or when changes are implemented across too many subsystems without upfront author alignment. Specifically:
1. **Unforeseen discoveries** in early slices cause tactical divergences while rigid downstream specs go stale.
2. **Agent amnesia** between sessions leads incoming sessions to undo deliberate compromises unless discoveries and handoffs are recorded concisely.
3. **Oversized multi-subsystem steps** and mock-heavy unit tests mask real wiring bugs (such as unwired CDK entrypoints, silent opt-out defaults, or deprecated runtimes), triggering days of back-and-forth code review.

This document defines the 3-tier rolling-wave planning structure, ADR hygiene, author-controlled vertical-slice execution loop, and Pre-PR Quality Checklist for the **Route Scout Cloud Architecture** project.

---

## 2. The 3-Tier Rolling Wave Planning Model

Planning is partitioned into three tiers of increasing granularity and freshness:

```mermaid
flowchart TD
    Tier1["Tier 1: Architectural North Star\n(docs/projects/route-scout-cloud/route_scout_cloud_architecture.md)\n• Conceptual architecture, OpenRouter AI, S3 persistence, dual auth\n• Stable reference specification"]
    
    Tier2["Tier 2: The Phase Roadmap\n(docs/projects/route-scout-cloud/plan/ROADMAP.md)\n• Phase milestones & dependency order\n• Strict Definition of Done (DoD) per milestone\n• Zero premature micro-tasks"]
    
    Tier3["Tier 3: The Active Work Package\n(docs/projects/route-scout-cloud/plan/active/WP-XX-*.md)\n• Single active tactical plan (1–2 session horizon)\n• Thin end-to-end vertical slices & verification commands\n• Discoveries & session handoff log"]

    ADRIndex["ADR Index & Table of Contents\n(docs/projects/route-scout-cloud/DECISIONS.md)"]
    ADRFiles["Individual ADR Files\n(docs/projects/route-scout-cloud/decisions/XXXX-*.md)"]

    Tier1 --> Tier2
    Tier2 --> Tier3
    Tier3 -.->|Records architectural pivots| ADRFiles
    ADRFiles -.->|Indexed in| ADRIndex
```

### Tier 1: The Architectural North Star
* **Location:** [`route_scout_cloud_architecture.md`](file:///home/eric/code/roadtrip-copilot/docs/projects/route-scout-cloud/route_scout_cloud_architecture.md)
* **Role:** The comprehensive system specification, data flows, OpenRouter streaming tool-calling design, S3 persistence, and dual-mode auth topology.
* **Update Frequency:** Rarely modified. Represents the long-term vision.

### Tier 2: The Phase Roadmap
* **Location:** `docs/projects/route-scout-cloud/plan/ROADMAP.md`
* **Role:** High-level milestones with strict **Definition of Done (DoD)** and acceptance criteria.
* **Rule:** **Strictly forbids premature micro-tasks for future milestones.** Milestone $N+1$ is never broken down into micro-tasks until Milestone $N$ is merged and verified.

### Tier 3: The Active Work Package
* **Location:** `docs/projects/route-scout-cloud/plan/active/WP-XX-<title>.md`
* **Role:** A concise, just-in-time tactical plan covering 1 to 2 sessions of active coding. Only **ONE** active work package file exists at any time.
* **Required Sections:**
  1. **Objective & Explicit Non-Goals:** What will be built, and what is explicitly out of scope.
  2. **Key Contracts & Invariants:** Essential types/HTTP status codes, async/cleanup invariants, region/security rules, and zero-silent-fallback boundaries (kept concise rather than over-specified).
  3. **Ordered Vertical Slices:** Small, independently reviewable slices (typically 1–4 files + tests) including real entrypoint wiring (`infra/bin/infra.ts`, `server/app.ts`, `aiRegistry.ts`) and exact verification commands.
  4. **Verification Plan:** Concrete commands that must pass (`./scripts/ci_check.sh`, `npm run test:browser`, `cdk synth`).
  5. **Discoveries & Deviations Log:** Records verified external/SDK facts and tactical adjustments in place before continuing edits.
  6. **Next Session Handoff:** Clear status notes on where execution stopped and the exact next slice.

---

## 3. Architecture Decision Records (ADRs) & Documentation Hygiene

ADRs (`decisions/`) are strictly reserved for **high-level, lasting system-architecture choices** (e.g., selecting a cloud service, authentication topology, storage backend, or cross-cutting boundary).

1. **Table of Contents Index ([`DECISIONS.md`](file:///home/eric/code/roadtrip-copilot/docs/projects/route-scout-cloud/DECISIONS.md)):**
   * A compact markdown table of all architectural decisions: ID, Date, Title, Status, 1-line Summary, and link to details.
2. **Individual ADR Files ([`decisions/`](file:///home/eric/code/roadtrip-copilot/docs/projects/route-scout-cloud/decisions/)):**
   * Standalone files created from [`0000-template.md`](file:///home/eric/code/roadtrip-copilot/docs/projects/route-scout-cloud/decisions/0000-template.md) only when a genuine architectural pivot occurs (with user alignment).
   * **Tactical Discoveries Belong in the Active WP, Not ADRs:** Module-level parsing rules, API payload quirks, and step-level implementation details belong in the active Work Package's *Discoveries & Deviations Log* and code comments—never in a new ADR.
3. **Update In-Place & Timeless Durable Artifacts (AGENTS.md Rule 13):**
   * **Update in-place:** While a milestone or decision is in flight, update plans, specs, and ADRs in place. Never append chronological `"Amendment (date)..."` blocks, `"Supersedes earlier draft"` notes, or stories of prior attempts/review rounds.
   * **No ephemeral process references:** Permanent documentation (`AGENTS.md`, `README.md`, Tier-1 blueprints, `DECISIONS.md`, `decisions/*.md`) and source code comments must describe timeless system state. **Never reference milestone IDs, work-package step numbers, or review gates outside `ROADMAP.md` and `plan/active/WP-*.md`.**
4. **Continuous Living Documentation (Zero Stale Non-Project Docs):**
   * Top-level and subproject documentation—specifically [`AGENTS.md`](file:///home/eric/code/roadtrip-copilot/AGENTS.md), [`README.md`](file:///home/eric/code/roadtrip-copilot/README.md), [`route-builder/AGENTS.md`](file:///home/eric/code/roadtrip-copilot/route-builder/AGENTS.md), [`route-builder/README.md`](file:///home/eric/code/roadtrip-copilot/route-builder/README.md), [`docs/reference/directory-layout.md`](file:///home/eric/code/roadtrip-copilot/docs/reference/directory-layout.md), and [`docs/README.md`](file:///home/eric/code/roadtrip-copilot/docs/README.md)—must be updated **at milestone completion** when directory layouts, CLI scripts, environment variables, architectural pillars, or test suites change.

---

## 4. Author-Controlled Vertical-Slice Execution & Pre-PR Quality Protocol

Direct collaboration in the developer's chosen model is the default; multi-agent orchestration (such as Antigravity's native Orchestrator mode or OpenCode's `.opencode/` pipeline) is strictly **opt-in**.

### A. Upfront Design Alignment & Author Slice Gate
Before editing code on any multi-file slice or feature task:
1. **Verify Live Ground Truth:** Read the actual entrypoints and run read-only checks (AWS Region resolution, `package.json` versions, supported Lambda runtimes, existing Playwright fixtures) rather than assuming from memory.
2. **Surface Ambiguities First:** Resolve failure behavior, scope boundaries, and wiring expectations with the user before drafting large specs or touching code.
3. **Present a Concise Slice Brief:** List target files + entrypoint wiring, key types/HTTP status codes, concurrency/cleanup invariants, wiring + unhappy-path tests, and verification commands. Wait for explicit author approval before coding multi-file slices (unambiguous single-file fixes proceed directly).

### B. Opt-In Orchestration & Subagents
When the user explicitly selects an orchestrator mode or requests subagent parallelism:
* Keep task scopes disjoint across parallel workers and pass full file paths, invariants, and negative constraints.
* Never treat a subagent's self-report as proof—the primary session remains accountable for inspecting the full `git diff` and running all verification commands directly.
* Harness-specific rules live in [`.agents/rules/antigravity-harness.md`](file:///home/eric/code/roadtrip-copilot/.agents/rules/antigravity-harness.md) (Antigravity) and [`.opencode/rules/harness.md`](file:///home/eric/code/roadtrip-copilot/.opencode/rules/harness.md) (OpenCode opt-in).

### C. Pre-PR Quality Checklist (Mandatory Before Handing Off Diffs)
Before presenting any slice or PR for review, inspect the complete `git diff` against these 8 checks and fix every confirmed defect:
1. **End-to-End Wiring & Entrypoints:** New props, env vars, SSM parameters, alarms, routes, and adapters are wired in `infra/bin/infra.ts`, `scripts/deploy_cloud.sh`, `.github/workflows/`, `server/app.ts`, and `aiRegistry.ts`—never tested only via mocked unit-test props.
2. **Mock Blind Spots & Safe Defaults:** Test helper options never silently disable production safeguards (pricing, auth, validation) in default composition roots.
3. **Region, Runtime & Bundle Hygiene:** Zero hardcoded `'us-east-1'` fallbacks in regional AWS SDK clients (`new Client(region ? { region } : {})`); CDK Lambda functions use current, non-deprecated runtimes (zero deprecation warnings); CDK `NodejsFunction` bundles stay CJS-safe (no `import.meta.url`) and lightweight; `package-lock.json` stays in sync.
4. **Zero Silent Fallbacks or Mock Degradation (`AGENTS.md` Rule 12):** Catch blocks never swallow upstream errors (OpenRouter, OSRM, Google Places, Brave Search, S3, OIDC) to return mock responses, estimated timings, or `$0` metered records. Invalid inputs fail with `400`; upstream/config failures bubble loudly (`502`/`503`).
5. **Async Races, Stream/Timer Leaks & Error Isolation:** React async handlers guard post-`await` state with `signal.aborted` or monotonic revision counters; SSE routes clear `setInterval`/timeouts in both `finally` and `reply.raw.on('close')`; tool loops have hard iteration caps (`MAX_TOOL_ITERATIONS`); non-critical callbacks (e.g., `onUsage`) are error-isolated and non-blocking.
6. **Prompt & Output Hygiene:** `buildScoutDomainPrompt` stays strictly domain-focused; internal reasoning (`reasoningContent`, `<think>...</think>`, `<thinking>...</thinking>`) and SSE heartbeat comments (`: ping`, `: keep-alive`) never leak into user-visible text or JSON extraction.
7. **UI Geometry & Browser Fixture Compatibility:** No unmocked mount-time `/api/*` fetches that break `route-builder/e2e/appHeader.browser.ts`; single-row `56px` header holds across `1024px–1920px`; zero internal debug text in UI.
8. **Full Verification Matrix (Zero Warnings):** Both `./scripts/ci_check.sh` and `cd route-builder && npm run test:browser` (plus `cd infra && npm test && npx cdk synth` when `infra/` changed) pass cleanly without relaxing tests.

---

## 5. Agent Session Protocol

### Phase A: Session Kickoff
1. Read [`DECISIONS.md`](file:///home/eric/code/roadtrip-copilot/docs/projects/route-scout-cloud/DECISIONS.md) and the active Work Package in `docs/projects/route-scout-cloud/plan/active/`.
   * **Milestone Transition Rule:** When `plan/active/` has no `WP-XX-*.md` file, align with the user and draft the next concise vertical-slice `WP-XX-<slug>.md` before modifying code.
2. Verify external cloud/SDK/runtime assumptions with read-only checks and confirm the next slice with the user.

### Phase B: Slice Execution & Discoveries
1. Present the Slice Brief (for multi-file slices), obtain approval, implement cleanly, and write colocated wiring + unhappy-path tests (preserving `process.env` isolation).
2. **If an unexpected technical constraint or API quirk is discovered:**
   * Update the slice contract in place and log the discovery in the active WP's *Discoveries & Deviations* section—**do not create a new ADR**.
   * Only if a constraint forces a genuine, lasting change to system architecture, stop and align with the user before recording a new ADR in [`decisions/`](file:///home/eric/code/roadtrip-copilot/docs/projects/route-scout-cloud/decisions/) and [`DECISIONS.md`](file:///home/eric/code/roadtrip-copilot/docs/projects/route-scout-cloud/DECISIONS.md) (Rule 13).

### Phase C: Wrap-Up, Pre-PR Audit & Living Docs Sync
1. Audit the full `git diff` against Section 4C and run `./scripts/ci_check.sh` + `cd route-builder && npm run test:browser`.
2. **Sync Non-Project Living Documentation** whenever layouts, scripts, env vars, or commands change: [`AGENTS.md`](file:///home/eric/code/roadtrip-copilot/AGENTS.md), [`README.md`](file:///home/eric/code/roadtrip-copilot/README.md), [`route-builder/AGENTS.md`](file:///home/eric/code/roadtrip-copilot/route-builder/AGENTS.md), [`route-builder/README.md`](file:///home/eric/code/roadtrip-copilot/route-builder/README.md), [`docs/reference/directory-layout.md`](file:///home/eric/code/roadtrip-copilot/docs/reference/directory-layout.md), and [`docs/README.md`](file:///home/eric/code/roadtrip-copilot/docs/README.md).
3. Update the active Work Package's slice checklist and *Next Session Handoff*; once the milestone's Definition of Done is verified, move the WP to `plan/archive/` and update `plan/ROADMAP.md`.
