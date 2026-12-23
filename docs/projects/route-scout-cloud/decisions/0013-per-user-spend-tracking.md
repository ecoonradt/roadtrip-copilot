# ADR-0013: Per-User Spend Tracking & Provider-Neutral AI Spend Seam

* **Date:** 2026-11-01
* **Status:** Accepted (updated for OpenRouter per [ADR-0014](0014-openrouter-unified-ai-gateway.md))
* **Deciders:** Eric, Antigravity
* **Related Work Package:** [`WP-04.5`](../plan/archive/WP-04.5-user-spend-tracking.md)

> **AI Provider Update:** This ADR originally included an internal AWS Bedrock Price List S3 cache, weekly EventBridge Lambda, CloudWatch/SNS `ALERT_EMAIL` alarm, and `npm run refresh:pricing`. [ADR-0014](0014-openrouter-unified-ai-gateway.md) retired Amazon Bedrock and its pricing-refresh infrastructure in favor of `OpenRouterHarnessAdapter` reporting OpenRouter's direct per-call `usage.cost`. The provider-neutral `onUsage` callback seam on `AiHarnessAdapter`, external tool/AWS infra list-rate constants, atomic `users/{email}/spend.json` ledger, and inspection endpoints remain active unchanged.

---

## 1. Context & Problem Statement

Before opening the application to multiple users in Phase 2 (Milestone 5: Stripe Prepaid Checkout & S3 Wallet Ledger), the owner wants to instrument the Phase 1 single-user deployment to track per-user spend across:
1. **AI model invocations** across all AI endpoints (`/api/copilot/generate`, `/api/copilot/day-title`, `/api/ai/scout/chat`, `/api/ai/scout/chat/stream`).
2. **Paid external grounding tool requests** (`resolve_and_standardize_place` via Google Places Text Search and `search_web` via Brave Search).
3. **Per-request AWS infrastructure usage** (Lambda compute duration and request count, S3 `GET`/`PUT`/`LIST`/`DELETE` operations, and CloudFront HTTPS request count and egress bytes).

Observing real per-user unit costs during single-user usage provides concrete empirical data to calibrate Phase 2 user pricing without promotional credits or free-tier allowances masking true marginal costs.

At the same time, the application's AI layer is built around the provider-neutral `AiHarnessAdapter` seam (`route-builder/server/services/ai/aiService.ts`). `OpenRouterHarnessAdapter` is the active adapter shipped today, while future adapters may integrate other AI backends that report usage and pricing through different mechanisms (such as returning dollar cost directly in response payloads, querying provider pricing endpoints, or applying token rate tables).

## 2. Decision Drivers

* **Strict Provider Neutrality at the `AiHarnessAdapter` Seam:** The adapter interface must expose normalized usage and cost data without leaking provider-specific concepts (such as OpenRouter catalog formats, AWS regions, `Converse` API internals, or price-list refresh mechanics).
* **Encapsulated Adapter Cost Resolution:** Each `AiHarnessAdapter` computes exact integer nanodollars internally—`OpenRouterHarnessAdapter` reads `usage.cost` directly from OpenRouter's completion/streaming responses (`stream_options: { include_usage: true }`) without adding latency or maintaining external price-list scrapers.
* **True Marginal Unit Costs (List-Rate Valuation):** All AI, tool, and infrastructure usage must be valued at standard list rates (using exact integer nanodollars, $1\text{ USD} = 10^9\text{ nanos}$) rather than subtracting monthly free tiers or promotional credits.
* **Zero-Drop Turn Accounting & Simple Atomic Storage:** Usage incurred during a turn—including earlier iterations of a multi-step tool loop or calls that subsequently fail output validation or abort—must be captured and persisted atomically to a single human-readable per-user JSON ledger (`users/{email}/spend.json` in S3; `itineraries/.spend/{safeEmail}.json` in local dev) following [ADR-0003](0003-s3-atomic-json-persistence.md).
* **Lightweight Read-Only Web Studio Visibility & Raw Ledger Fidelity:** Spend inspection is served via an authenticated `GET /api/spend` endpoint, a terminal helper script (`scripts/check_spend.sh`), and a lightweight read-only Web Studio UI (Account popover Total Spend, `SpendDetailsModal`, and the Route Scout session footer). Persisted `spend.json` ledgers strictly retain raw standard list-rate nanodollars, while read-time API and UI summaries apply a configurable display-only fee & overhead recovery buffer (`SPEND_RECOVERY_FACTOR`, default `1.25` as a provisional estimate for provider top-up fees, payment processing, and platform overhead—with no wallet or actual billing yet).

## 3. Considered Options

* **Option A: Expose pricing tables and rate-calculation methods on `AiHarnessAdapter`:** Rejected. Leaks token-rate-table assumptions and provider-specific pricing structures into the provider-neutral adapter contract.
* **Option B: Hardcode a static model price table in source code:** Rejected. Requires manual code changes and redeployments whenever providers add models or update token prices.
* **Option C: Provider-neutral `onUsage` callback on `AiHarnessAdapter`, adapter-encapsulated cost calculation (`OpenRouterHarnessAdapter` `usage.cost`), configurable global constants for tools/infra, and atomic `spend.json` ledger:** Chosen.

## 4. Decision Outcome

Chosen Option: **Option C**.

1. **Provider-Neutral `AiHarnessAdapter` Spend Seam:**
   * `GenerateOptions` (`route-builder/server/types/ai.ts`) accepts an optional `onUsage?: (event: AiUsageEvent) => void | Promise<void>` callback.
   * Each `AiHarnessAdapter` implementation is internally responsible for determining the cost of its own model invocations and emitting a normalized `AiUsageEvent` (`providerId`, `modelId`, token counts, `costNanos`, `pricingStale`, `usageComplete`) immediately as each underlying model request completes.
   * How an adapter determines cost is strictly an internal implementation detail of that adapter.

2. **OpenRouter Direct Cost Metering Inside `OpenRouterHarnessAdapter`:**
   * `OpenRouterHarnessAdapter` requests `stream_options: { include_usage: true }` on streaming turns and reads `usage.cost` (exact raw USD) returned directly by OpenRouter's completion and final SSE usage payloads, converting it to integer nanodollars via `spendMath.ts`.
   * If a call aborts or fails after dispatch before provider usage metadata arrives, `OpenRouterHarnessAdapter` emits `AiUsageEvent` with `costNanos: 0` and `usageComplete: false`. *(Historical note: this section originally specified an S3/local Bedrock pricing cache and weekly EventBridge refresh Lambda, both retired under [ADR-0014](0014-openrouter-unified-ai-gateway.md).)*

3. **Configurable Global Service Constants for External Tools & AWS Infrastructure:**
   * Because neither Google Places (by field mask) nor Brave Search exposes a public machine-readable pricing API, and standard AWS Lambda/S3/CloudFront unit rates rarely change, per-unit list rates for external tools (`Google Places Text Search = $0.035/call`, `Brave Web Search = $0.005/call`) and AWS infrastructure (`Lambda 512 MB GB-s & requests`, `S3 GET/PUT/LIST`, `CloudFront HTTPS requests & egress GiB`) are maintained as documented constants in `spendMath.ts` with environment variable overrides.

4. **Atomic Per-User Spend Ledger (`users/{email}/spend.json`):**
   * At the completion of each tracked request (`finally` block), the accumulated AI usage events, paid tool calls, and request infrastructure metrics (elapsed handler duration, S3 command counts, and response payload bytes) are merged into `users/{email}/spend.json` in S3 using `ETag` conditional writes (`If-Match` / `If-None-Match`) and `KeyedMutex` (or `itineraries/.spend/{safeEmail}.json` in local dev).
   * The ledger maintains lifetime `totals`, `byMonth` (`YYYY-MM`), `byDay` (`YYYY-MM-DD`), `byModel`, `byOperation`, and bounded `recentTurns` (last 200 turns).

5. **Inspection Surface (`GET /api/spend`, Read-Only Web Studio UI & `scripts/check_spend.sh`):**
   * `GET /api/spend` (protected by `authGuard`) returns the authenticated user's raw `UserSpendLedger` alongside a read-time `billing` summary applying `SPEND_RECOVERY_FACTOR` (`1.25` default provisional display-only estimate; `spend.json` itself remains raw list-rate).
   * The Web Studio surfaces read-only spend visibility in the Account popover (`Total Spend`), `SpendDetailsModal` (lifetime/monthly/daily estimates, 4 cost pillars, per-feature/per-model/recent-activity tabs), and the Route Scout session footer (`turnSpend` snapshot attached to Scout responses/SSE events).
   * `scripts/check_spend.sh` (`npm run spend`) formats cloud or `--local` raw list-rate spend in the terminal for calibration and supports optional `--aws-bill` (Cost Explorer `UnblendedCost` vs. `NetUnblendedCost` comparison) and `--aws-metrics` (CloudWatch/S3/ECR summary) flags.

## 5. Implementation Notes & Code Touchpoints

* Work Package: [`WP-04.5-user-spend-tracking.md`](../plan/archive/WP-04.5-user-spend-tracking.md)
* Spend types & math: `route-builder/server/types/spend.ts`, `route-builder/server/services/spendMath.ts`
* OpenRouter usage metering: `route-builder/server/services/ai/openrouter/openrouterService.ts`
* Ledger & instrumentation: `route-builder/server/services/spendLedgerService.ts`, `route-builder/server/services/ai/aiService.ts`, `route-builder/server/services/scout/scoutService.ts`, `route-builder/server/services/scout/scoutTools.ts`, `route-builder/server/services/itineraryStorageService.ts`
* Inspection API & script: `route-builder/server/routes/spend.ts`, `scripts/check_spend.sh`
* Read-only Web Studio spend UI: `route-builder/src/utils/spendFormat.ts`, `route-builder/src/components/SpendDetailsModal.tsx`, `route-builder/src/components/AccountMenu.tsx`, `route-builder/src/components/RouteScoutDrawer.tsx`
