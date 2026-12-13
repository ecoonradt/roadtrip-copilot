# AGENTS.md — Route Builder Web Studio Handbook

## 1. Subproject Scope & Purpose
* **Scope:** This handbook governs the `route-builder/` web studio subproject.
* **Role:** A desktop-first React + Fastify itinerary authoring studio for **Roadtrip Co-Pilot**. It allows users to author multi-stop road trip itineraries, cascade schedules, generate AI waypoint alerts, preview TTS audio, and sync directly with mobile devices.

---

## 2. Architectural Pillars

### A. Strict TypeScript & Typing Discipline
* `tsconfig.json` and `tsconfig.server.json` enforce `strict: true` with **zero `any` types**.
* Error handling must use `catch (err: unknown)` narrowed with `err instanceof Error`.
* Fastify route contracts use typed generic schemas for params, queries, and bodies.

### B. Routing Protocol & OSRM Semicolon Rule
* Coordinate paths sent to the upstream OSRM routing engine must use literal `;` delimiters (e.g. `/${formattedCoords}?overview=...`).
* **Never URL-encode semicolons as `%3B` in OSRM path segments**, as the router rejects `%3B` with HTTP 400 `InvalidUrl`.
* In-memory LRU caching (`routeCache.ts`) deduplicates routing requests rounded to 5 decimal places.

### C. Human-Centered UI/UX Principles
* **Clean Visual Hierarchy:** Scannable cards in `TimelineSidebar.tsx` with progressive disclosure for deep edits.
* **Zero Technical Jargon:** Never render internal verification tags, debug counters, or raw mathematical formulas in primary UI.
* **Responsive Workspace:** Resizable sidebar (320px–680px) with `localStorage` persistence and double-click reset.
* **Single-Row Header:** Keep the trip title shrinkable and compact secondary controls at narrower widths. Account details and Sign out live in a click-to-open avatar/initials popover with keyboard support; never hide overflowing actions with clipping.

### D. Pluggable AI Harness Adapters & Organization
* AI generation adheres to the `AiHarnessAdapter` provider contract (`server/services/ai/aiService.ts`). Adapters model **providers that expose multiple models at different price/performance points**, never a single CLI or a single model ([ADR-0014](../docs/projects/route-scout-cloud/decisions/0014-openrouter-unified-ai-gateway.md)).
  * Required members: `id`, `name`, `isAvailable`, `generate`, `validateModelId`, `getAvailableModels`, `getModelCatalog`, `decorateScoutPrompt`, `sanitizeResponse`. Only `generateStreamWithTools` is optional.
  * **Folder Organization:**
    * `server/services/ai/`: Contains provider-agnostic abstractions, shared tool/sanitization helpers, and contracts (`aiService.ts`, `promptBuilder.ts`, `schemaParser.ts`, `toolHelpers.ts`), plus the composition root (`aiRegistry.ts`).
    * `server/services/ai/<provider>/`: Dedicated directory for each provider implementation (e.g. `server/services/ai/openrouter/` containing `openrouterService.ts`, `openrouterCatalog.ts`, and their test suite).
  * **Guidance for Adding New AI Providers:**
    1. Create a dedicated folder `server/services/ai/<provider>/`.
    2. Implement `AiHarnessAdapter` modeling the provider's multi-model catalog and execution lifecycle.
    3. Keep all provider-specific SDK clients, pricing calculation logic, and rate caches private to that directory.
    4. Register the new adapter instance in `server/services/ai/aiRegistry.ts`. Never leak provider-specific classes or types into domain logic, routes, or frontend UI.
  * `AiService` is provider-agnostic: it owns the adapter registry and resolves `preferredEngine` (`'auto'`/undefined → the primary adapter; anything else must be registered, else HTTP 400). `server/services/ai/aiRegistry.ts` is the sole composition root and registers `OpenRouterHarnessAdapter` as the primary provider. Swapping providers is a registry change, not a change to generation, parsing, Scout, or UI code.
  * `OpenRouterHarnessAdapter` (`server/services/ai/openrouter/openrouterService.ts`): The primary adapter shipped today. Uses OpenRouter's Chat Completions API (`https://openrouter.ai/api/v1/chat/completions`) and model catalog (`GET /api/v1/models`) via Node 24 native `fetch`, authenticates via `OPENROUTER_API_KEY` or SSM SecureString `/roadtrip-copilot/openrouter-api-key`, defaults to `~google/gemini-hydrogen-latest` for Route Scout and `~anthropic/claude-haiku-latest` for alert copywriting (`ADR-0014`) with a curated 9-model default enabled set, exposes per-1M pricing/context/tool capabilities, emits normalized `AiUsageEvent` records using OpenRouter's exact per-call `usage.cost`, and fails loudly (`HTTP 503`) if the key is missing or the catalog is unreachable.
  * There is no offline AI copy path: a provider failure or malformed payload surfaces as an error (HTTP 502 for malformed output, HTTP 503 for unavailable provider), never as substitute content.
  * Provider-neutral UI: all AI-disabled copy lives in `src/constants/aiCopy.ts` and names no vendor in unavailable states; users curate exposed models in `SettingsModal.tsx` persisted via `GET`/`PUT /api/settings` (`users/{safeEmail}/settings.json` in S3 or `itineraries/.settings/{safeEmail}.json` locally).
  * Graceful UI Disabling: AI features (alert copywriting and Route Scout) require the active provider to be reachable with an account that can invoke the selected model; when unavailable, the studio disables all AI buttons with informative tooltips. `/api/ai/status` reports `available: false` and the upstream error rather than advertising unverified models.
* Enforces constraints: titles $\le 30$ chars, spoken messages 15–25 words ($\le 2$ lines), trigger radii clamped to $[0.3, 6.0]$ miles. Client-side `AiQueue` limits concurrency.

### E. Route Scout Conversational Co-Pilot & Adapter Seam
* **Role & Scoping:** A dedicated conversational road-trip co-pilot (`RouteScoutDrawer.tsx`, `services/scout/scoutService.ts`, `services/scout/scoutTools.ts`, `/api/ai/scout/*`) operating in two distinct scopes:
  * **Day Scope:** Evaluates overall driving pace, scenic corridors, overlook opportunities, and meal/fuel deserts.
  * **Waypoint Scope:** Audits road accessibility (paved vs. dirt), parking pull-offs, lighting/golden hour timing, and coordinate precision.
* **Pluggable Adapter Seam:** The core road-trip domain prompt (`buildScoutDomainPrompt`) is kept strictly pure and harness-agnostic. All harness-specific tool permissions and execution rules live behind the `AiHarnessAdapter` lifecycle hooks:
  * `OpenRouterHarnessAdapter.generateStreamWithTools`: Executes multi-turn OpenAI-compatible SSE tool loops (`MAX_TOOL_ITERATIONS = 10`, `MAX_TOOLS_PER_ITERATION = 8`, `SCOUT_MAX_TOKENS = 8192`, native `system` + multi-turn `messages`, wrap-up synthesis nudge at tool budget, parallel `Promise.all` tool dispatch) with `activity`, `thought`, and `delta` SSE streaming and `<thinking>`/`<think>` reasoning tag hygiene.
  * `decorateScoutPrompt(domainPrompt)`: Returns the domain prompt unchanged. Harness-specific tool allowlists and execution rules live in the adapter/dispatcher seam, never in `buildScoutDomainPrompt`.
  * `sanitizeResponse(rawText)`: Strips internal harness preambles, `<thinking>`/`<think>` XML blocks, and trailing meta-commentary from driver-facing prose. `ScoutService` passes it into `buildScoutDomainPrompt` / `parseScoutResponse` as an optional sanitizer, so the domain layer defaults to identity and stays provider-neutral.
* **Discovery, Grounding & Suggestion Tool Library (`services/scout/scoutTools.ts` & `services/scout/tools/`):** Provides 8 server-side tools executed in parallel (`Promise.all`) during tool turns:
  * **Web Discovery (`search_web`, `read_url_content`):** Queries the Brave Search API (`BRAVE_SEARCH_API_KEY` or SSM `/roadtrip-copilot/brave-search-api-key`) and fetches external HTTP/HTTPS pages with strict SSRF, DNS-rebinding, redirect, port, content-type, and 512 KB response size guards.
  * **Deterministic Domain Grounding & Structured Suggestions (`resolve_and_standardize_place`, `snap_to_highway_corridor`, `calculate_detour_impact`, `simulate_schedule_cascade`, `audit_corridor_waypoints`, `propose_waypoint_actions`):** Resolves physical establishments via Google Places API (New) Text Search (`GOOGLE_PLACES_API_KEY` or SSM `/roadtrip-copilot/google-places-api-key`) with a strict `X-Goog-FieldMask` and 50 km radius clamp, snaps scenic pull-offs and route anchors to OSRM highway geometry (`/nearest/v1/driving`) and the active trip's OSRM route corridor polyline with highway designator disambiguation (`US-89` vs `I-89` vs `AZ-89`), computes exact detour distance/duration deltas via `RouteService`, simulates schedule cascades and timezone crossings in memory, audits corridor waypoints with bounded concurrency (`MAX_AUDIT_CONCURRENCY = 4`), and accepts schema-validated `propose_waypoint_actions` cards stored in the per-turn grounding cache.
* **Server-Side Suggestion Hydration & Interactive Cards (`add_waypoint` / `update_waypoint` / `delete_waypoint`):** Per-turn `TurnGroundingCache` deterministically hydrates `add_waypoint` and `update_waypoint` suggestion cards with verified `ChIJ...` Place IDs (`services/scout/placeId.ts`), clean `place_name`, street `address`, and entrance coordinates resolved during the turn without cross-request leakage. Supports 1-click **Add to Route**, **Update Stop**, and **Remove Stop** (`delete_waypoint`) with dynamic map preview pins, an in-app "Test on Google Maps" query link, and automatic Place ID extraction from pasted Maps URLs.
* **SSE Streaming & Keep-Alive Heartbeats:** Streams tokens over `/api/ai/scout/chat/stream` with immediate `: ping\n\n` and periodic `: keep-alive\n\n` SSE comments to keep CloudFront and Lambda Function URL streams alive during multi-turn tool calls.

### F. Timeline Cascade, Navigation Links & Device Handoff
* **Timeline Schedule Cascade:** Recalculates arrival/departure times across waypoints; modifying dwell time on stop $k$ ripples through stops $k+1 \dots n$. Supports backward scheduling from destination deadlines ("Catch-up" mode) and timezone border offset jumps.
* **Google Maps Links & Place Decoupling:** Generates multi-stop driving links with route-forcing anchors. Drives exceeding 9 intermediate stops are automatically partitioned into consecutive legs ($\le 9$ intermediate stops each) with dedicated QR codes. Decouples human-friendly display titles (`name`) from clean Google Maps queries (`place_name`), supports positional intermediate `waypoint_place_ids` (`|ChIJ...||`), and auto-extracts base64url Place IDs directly from pasted Maps URLs in the edit drawer.
* **Device Handoff & Discovery:** Supports instant 1-scan QR code phone handoff via Google Code Scanner, local/cloud download staging (`GET /api/device/download/:filename`), and Android SAF file picker import. Discovers workspace itineraries via Fastify `/api/itineraries` and supports multi-day navigation tabs (`DayTabBar.tsx`).

### G. Dual-Mode Google OIDC Authentication & Allowlist Gating
* **Zero-Trust Cloud Gate (`AUTH_ENABLED === 'true'`):** Protects `/api/*` endpoints via `authGuard.ts` (`preHandler` hook) supporting both browser sessions (`HTTP-Only`, `SameSite=Lax`, `Secure` cookie `copilot_session`) and native Android clients (`Authorization: Bearer <jwt>`), verified against `ALLOWED_EMAILS` (`401 Unauthorized` when unauthenticated, `403 Forbidden` when not allowlisted).
* **Hybrid Local Dev Bypass (`AUTH_ENABLED !== 'true'`):** Automatically bypasses OIDC enforcement and injects a deterministic local developer user (`local-dev@localhost`) during `npm run dev` and automated tests.
* **Session Recovery:** Startup and retry checks remain fail-closed, with delayed connection feedback, a 15-second deadline, and a connection-error Retry action. Superseded requests must not replace the current session state.
* **Runtime SSM Secret Resolution:** Resolves `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `JWT_SECRET`, and `ALLOWED_EMAILS` from direct environment variables first, falling back to cached AWS SSM Parameter Store `SecureString` lookups (`/roadtrip-copilot/*`) on Lambda cold start.

### H. Amazon S3 Atomic Itinerary Persistence & ETag Concurrency Safety
* **Dual-Mode Persistence (`S3_STORAGE_BUCKET`):** When `S3_STORAGE_BUCKET` is configured, `ItineraryStorageService` delegates to `S3ItineraryStorageService` (`s3://<bucket>/users/{email}/itineraries/{slug}.json`), scoping itineraries to the authenticated user's email prefix. No bundled sample file is read, listed, protected, or deleted: the sample route is generated in code by `src/engine/sampleTrip.ts` and is only surfaced when starting a new route.
* **Single Storage Source of Truth:** The service treats every stored file generically (the only protection rule is "writes outside the primary write directory are read-only"). `listItineraries` returns exactly the user's objects; a missing active route is a plain `404` that opens the route chooser rather than loading a fallback route.
* **Hybrid Local Dev Isolation:** When `S3_STORAGE_BUCKET` is unset (default in `npm run dev` and automated tests), `ItineraryStorageService` delegates to `LocalFileSystemStorageService` (`itineraries/*.json`), ensuring local development never touches or corrupts production S3 data.
* **Atomic Conditional Writes (`ETag` / `If-Match` / `If-None-Match`):** Both storage backends and `/api/itineraries/*` endpoints enforce HTTP `ETag` headers and conditional writes (`If-Match` and `If-None-Match: *`). Stale writes and race conditions are safely rejected with `HTTP 412 Precondition Failed`.

---

## 3. Subproject Architecture & Boundaries

The canonical, annotated repository directory layout is maintained in [`docs/reference/directory-layout.md`](../docs/reference/directory-layout.md) as the **single source of truth**.

`route-builder/` is organized into three architectural boundaries:

* **`server/` (Fastify TypeScript Backend on `:3001`):**
  Houses the standalone HTTP API, dual-mode Google OIDC authentication pre-handler (`hooks/authGuard.ts`), OSRM routing proxies (`routes/routing.ts`), Route Scout conversational co-pilot (`routes/scout.ts` and `services/scout/`), per-user model settings (`routes/settings.ts` and `services/userSettingsService.ts`), AI abstraction & provider adapters (`services/ai/` and `services/ai/openrouter/`), per-user spend tracking & inspection (`routes/spend.ts`, `services/spendMath.ts`, `services/spendInfraMeter.ts`, `services/spendLedger.ts`, `services/spendLedgerService.ts`), shared per-user JSON persistence (`services/userJsonStore.ts`), and itinerary storage (`services/itineraryStorageService.ts`). Operates under `server/tsconfig.json` (editor LSP) and `tsconfig.server.json` (production build).
* **`src/` (React Frontend on `:5173`):**
  Houses the Leaflet map studio, timeline sidebar, itinerary parsing/cascade engine (`engine/`), spend formatting utilities (`utils/`), and interactive UI components (`components/`, including `SpendDetailsModal`). Vitest unit tests live file-adjacent to their modules (`src/**/*.test.tsx`), while cross-component workflow tests live in `src/integration-tests/`. Operates under `tsconfig.json`.
* **`e2e/` (Playwright Acceptance Tests):**
  Contains fixture-backed Chromium acceptance tests (`*.browser.ts`) validating layout geometry, responsive wrapping, and user interactions without requiring cloud credentials.

> **Local dev workspace:** user-authored routes are written to the repo-root `itineraries/` directory
> (git-ignored, `.gitkeep` only), and local spend ledgers are written to `itineraries/.spend/{safeEmail}.json`
> (overridable via `SPEND_LEDGER_LOCAL_DIR`, isolated automatically in Vitest). `LocalFileSystemStorageService`
> resolves it as `../itineraries` from `route-builder/`; no sample file is bundled there.

---

## 4. Development & Testing Commands

```bash
# Start both Frontend (:5173) and Backend (:3001)
npm run dev

# Run ESLint architectural boundary checks
npm run lint

# Run all Vitest suites (frontend src/ and backend server/)
npm test

# One tree only
npm run test:frontend  # src/
npm run test:backend   # server/

# Browser acceptance tests (one-time setup: npx playwright install chromium)
npm run test:browser

# Production compile (client Vite bundle + backend tsc)
npm run build

# Typecheck application and test suites
npm run typecheck        # both app and tests
npm run typecheck:tests  # test suites only (tsconfig.test.json & tsconfig.test.server.json)

# Inspect local or cloud per-user spend ledger (wraps ../scripts/check_spend.sh)
npm run spend -- --local

# Full verification pipeline across route-builder, infra CDK, and Android (invoked from repo root)
./scripts/ci_check.sh

# On-demand AWS CDK serverless deployment (invoked from repo root)
./scripts/deploy_cloud.sh
```

---

## 5. Rules for Contributing Developers & Agents
1. **Maintain Directory Layout in Section 3:** Whenever adding, removing, or relocating files within `route-builder/`, update the Directory Layout in Section 3 so developers and agents can navigate the module without scanning the entire tree.
2. **Strict TypeScript:** Never use `any`. Always supply strict types for new endpoints, hooks, and utilities.
3. **No URL-Encoding on OSRM Path Semicolons:** Always use literal `;` in coordinate path parameters.
4. **Preserve Backward Compatibility:** Any changes to exported itinerary JSON must conform to the V2 schema expected by the Android native co-pilot service.
5. **Preserve Route Scout Prompt Purity:** Keep `buildScoutDomainPrompt` strictly domain-focused without harness-specific tool bans or shell commands. All harness-specific tool permissions, guardrails, and response cleaning must be implemented through the `AiHarnessAdapter` seam (`decorateScoutPrompt` and `sanitizeResponse`).
6. **No Silent Fallbacks or Mock Degradation:** Never implement silent fallbacks (such as catching a failure in OpenRouter, S3, OSRM, or Google OIDC and falling back to mock templates, client-side mocks, or local CLI tools). Silent fallbacks mask real system failures and fail completely in cloud environments. External API failures must fail loudly, immediately, and transparently with proper HTTP status codes (`502 Bad Gateway`, `503 Service Unavailable`, `400 Bad Request`). Silent fallbacks are almost always wrong; check with the user and obtain explicit approval before building any fallback mechanism.
7. **Colocate tests; do not recreate `tests/`.**
   * **Unit Tests:** Vitest unit tests live file-adjacent to the module they test (`src/**/*.test.ts(x)`, `server/**/*.test.ts`). Prefer one test file per module. Splitting a unit test file is the exception, not a normal implementation step: do it only when one file has become hard to navigate, roughly past 1,000 lines, splitting by functional area without changing production code to make the split possible.
   * **Frontend Integration Tests:** Cross-component React workflow tests (such as full `<App />` state cascades, schedule export orchestration, and auth gating) live in `src/integration-tests/`. Integration tests run alongside unit tests under `npm test` and `npm run test:frontend` without requiring separate scripts.
   * **Shared Test Helpers & Fixtures:** Reusable UI fixtures, mocks, and test harnesses live in `src/test-helpers/` (e.g. `testHarness.tsx`, `aiFixtures.ts`). Each tree maintains its own test helpers to preserve architectural boundary isolation.
   * **E2E Browser Tests:** Playwright end-to-end browser acceptance tests live in `e2e/` (`*.browser.ts`).
   * **Test Typechecking:** Tests and test helpers are typechecked via dedicated project configs (`tsconfig.test.json` for `src/`, `tsconfig.test.server.json` for `server/`) with balanced strictness (`strict: true`, `noImplicitAny: true`, but relaxed unused variables and nullable assertions for mocking ergonomics). Tests are excluded from production compiler builds.
   * **Targeted Runs:** A narrow test run is `npx vitest run <file>`, not a topic script.
