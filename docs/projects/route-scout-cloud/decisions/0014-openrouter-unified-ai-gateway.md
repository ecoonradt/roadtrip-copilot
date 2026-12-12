# ADR-0014: OpenRouter Unified AI Gateway, Bedrock Retirement & Per-User Model Settings

* **Date:** 2026-12-11
* **Status:** Accepted
* **Deciders:** Eric, Antigravity
* **Related Work Package:** [`docs/archive/openrouter_provider_and_model_settings.md`](../../../archive/openrouter_provider_and_model_settings.md)

---

## 1. Context & Problem Statement

In practice, Amazon Bedrock in `us-east-2` proved overly restrictive for a driver-facing studio:
* Frontier models (Anthropic, OpenAI, xAI Grok) are gated behind account-level support/sales approvals, lag behind direct vendor releases, and Google Gemini models are unavailable on Bedrock altogether.
* Metering Bedrock calls required maintaining a custom multi-service-code AWS Price List normalizer (`AmazonBedrock`, `AmazonBedrockFoundationModels`, `AmazonBedrockService`), cross-region inference profile aliasing, and a weekly scheduled Lambda (`RefreshBedrockPricingFunction`) with CloudWatch/SNS alerting.
* Meanwhile, Route Scout already integrates external API keys via AWS SSM Parameter Store (`Google Places` and `Brave Search`), so keeping Bedrock solely for a "single AWS bill" compromised AI quality and developer velocity without actually eliminating external vendor bills.

We needed an AI backend that restores day-zero access to frontier models across Google, Anthropic, OpenAI, xAI, and high-value open-weight models, simplifies per-turn cost metering, preserves $0.00/month idle hosting on AWS, and lets users curate which models appear in the studio's model pickers.

## 2. Decision Drivers
* Immediate access to current frontier models (Google Gemini, Anthropic Claude, OpenAI GPT, xAI Grok) plus economical open-weight alternatives behind one unified streaming tool-calling API.
* Zero idle monthly fees ($0.00/month) on the existing AWS serverless stack (S3, CloudFront, Fastify Lambda LWA, Google OIDC, CDK).
* Exact per-call USD cost telemetry without maintaining AWS Price List scrapers or weekly pricing refresh Lambdas.
* User-configurable model visibility in the studio (with curated defaults) synced server-side across sessions.
* Strict fail-loud error handling (no silent fallbacks).

## 3. Considered Options
* **Option A: Request Bedrock Frontier Access via AWS Support / Sales:** Slow, account-gated, still excludes Google Gemini, and retains the complex Price List scraping Lambda.
* **Option B: Bring-Your-Own-Key (BYOK) Multi-Provider UI:** High friction for consumer road-trippers, consumer subscriptions cannot be safely proxied by a multi-user web app, and server-side grounding tools (Google Places, Brave Search) still require per-user spend tracking.
* **Option C: Migrate Hosting + AI to GCP (Cloud Run + Vertex AI):** Heavy infrastructure rewrite (CDK, S3, SSM, CI/CD) and introduces a ~$18/month GCP External Load Balancer idle fee or 60-second Firebase Hosting rewrite timeout on SSE streams.
* **Option D: Keep AWS Hosting & Replace Bedrock with OpenRouter (`OpenRouterHarnessAdapter`) + Per-User Model Settings:** Chosen.

## 4. Decision Outcome

Chosen Option: **Option D (OpenRouter Gateway + AWS Serverless Hosting + Server-Side Model Settings)**.

1. **Unified AI Gateway (`OpenRouterHarnessAdapter`):**
   * `route-builder/server/services/ai/aiRegistry.ts` registers `OpenRouterHarnessAdapter` (`id: 'openrouter'`, `name: 'OpenRouter'`) as the primary provider adapter using Node 24 native `fetch` against `https://openrouter.ai/api/v1/chat/completions` and `https://openrouter.ai/api/v1/models`.
   * Runtime authentication uses `OPENROUTER_API_KEY` locally or `/roadtrip-copilot/openrouter-api-key` (`SecureString`) from AWS SSM Parameter Store in production.
   * Defaults target `~google/gemini-hydrogen-latest` (`OPENROUTER_SCOUT_MODEL_ID`) for Route Scout and `~anthropic/claude-haiku-latest` (`OPENROUTER_COPYWRITER_MODEL_ID`) for alert copywriting, alongside a curated 9-model default enabled set across frontier and value tiers.
2. **Exact Per-Call Cost Metering:**
   * OpenRouter returns `usage.cost` (raw USD) directly in completion responses and final SSE stream chunks (`stream_options: { include_usage: true }`).
   * `OpenRouterHarnessAdapter` converts that exact USD value to integer nanodollars and emits `AiUsageEvent` via `GenerateOptions.onUsage`, matching OpenRouter's Activity ledger 1:1 (OpenRouter's 5.5% credit top-up fee is accounted for in future wallet recovery calibration, not inflated per-token).
3. **Clean Bedrock Retirement:**
   * Removes `server/services/ai/bedrock/`, `server/lambdas/refreshBedrockPricing/`, Bedrock SDK dependencies (`@aws-sdk/client-bedrock*`, `@aws-sdk/client-pricing`), `RefreshBedrockPricingFunction`, its EventBridge Scheduler, CloudWatch Alarm, SNS Topic, and `bedrock:*` IAM permissions from `infra/`.
   * Supersedes [ADR-0001](0001-amazon-bedrock-single-bill-ai.md), [ADR-0010](0010-bedrock-inference-profiles-and-model-catalog.md), and [ADR-0011](0011-bedrock-discovery-with-exclusions-and-lifecycle-integrity.md).
4. **Per-User Settings Persistence (`GET/PUT /api/settings`):**
   * Stores `enabledModelIds`, `scoutModelId`, and `copywriterModelId` atomically per user (`users/{safeEmail}/settings.json` in S3 with `ETag` conditional writes; `itineraries/.settings/{safeEmail}.json` locally with `KeyedMutex`).
   * Studio UI provides an OpenCode-style searchable, filterable **Settings** modal displaying the full OpenRouter text/tool catalog with live per-1M token pricing so users control which models appear in studio dropdowns.

### Positive Consequences
* Immediate frontier model quality across Google, Anthropic, OpenAI, xAI, DeepSeek, and Moonshot without AWS support tickets.
* Eliminates the Bedrock pricing-refresh Lambda, CloudWatch/SNS maintenance, and `npm run refresh:pricing` local bootstrap tax.
* Preserves 100% of the working AWS S3, CloudFront, Lambda LWA streaming, Google OIDC, and CDK deployment stack at $0.00/month idle.

### Negative Consequences / Trade-offs
* Introduces one additional vendor API key (`OPENROUTER_API_KEY`) and OpenRouter's 5.5% platform fee on credit top-ups.
* Route Scout and Copywriting depend on OpenRouter API reachability (consistent with fail-loud policy; missing keys or unreachable catalogs surface `available: false` / HTTP `503`).

## 5. Implementation Notes & Code Touchpoints
* Adapter & catalog: `route-builder/server/services/ai/openrouter/openrouterService.ts`, `route-builder/server/services/ai/openrouter/openrouterCatalog.ts`
* Shared provider-neutral tool helpers: `route-builder/server/services/ai/toolHelpers.ts`
* Registry & types: `route-builder/server/services/ai/aiRegistry.ts`, `route-builder/server/types/ai.ts`, `route-builder/src/types/ai.ts`
* Per-user settings: `route-builder/server/types/settings.ts`, `route-builder/server/services/userSettingsService.ts`, `route-builder/server/routes/settings.ts`, `route-builder/src/components/SettingsModal.tsx`
* Infrastructure: `infra/lib/roadtrip-cloud-stack.ts`, `infra/bin/infra.ts`
