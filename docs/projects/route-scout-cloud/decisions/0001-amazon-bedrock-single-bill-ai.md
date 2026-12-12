# ADR-0001: Amazon Bedrock for Unified Multi-Model AI Routing Under a Single AWS Invoice

* **Date:** 2026-10-17
* **Status:** Superseded by [ADR-0014](0014-openrouter-unified-ai-gateway.md)
* **Deciders:** Eric, Antigravity
* **Related Work Package:** N/A (Foundational Blueprint)

> [!NOTE]
> **Superseded by [ADR-0014](0014-openrouter-unified-ai-gateway.md):** Amazon Bedrock was retired in favor of `OpenRouterHarnessAdapter` because `us-east-2` Bedrock gated frontier models behind sales approvals, lacked Google Gemini, and required maintaining an AWS Price List normalizer and weekly pricing-refresh Lambda. This document is preserved for historical context.

---

## 1. Context & Problem Statement
Roadtrip Co-Pilot's Route Scout and alert copywriter require frontier intelligence (OpenAI GPT-6 series, Anthropic Claude Sonnet 5.5, xAI Grok) with streaming tool calling (OSRM snapping, Google Places, cascade math, web search). Previously, local prototyping relied on the Antigravity CLI (`agy`) or separate API vendor accounts requiring multiple billing relationships and external API keys stored in environment variables.

We needed a cloud AI inference solution that supports multi-model selection and streaming function calling while consolidating all cloud costs onto a single monthly invoice with zero idle fees.

## 2. Decision Drivers
* Single consolidated billing relationship on AWS alongside S3, CloudFront, and Lambda.
* Zero idle monthly cost ($0.00/mo base fee) with strictly per-token on-demand pricing.
* Zero external API keys in `.env` files; authentication handled via AWS IAM execution roles.
* Standardized SDK and streaming tool calling interface across multiple frontier providers.
* Runtime model selection allowing the user to select fast models (GPT-6 Luna) vs. deep reasoning models (Claude Sonnet 5.5).

## 3. Considered Options
* **Option A: Multi-Vendor Direct APIs (OpenAI + Anthropic + Google AI Studio directly):** Requires managing 3+ separate API keys, multiple credit cards, distinct SDK schemas, and secret storage in AWS Secrets Manager.
* **Option B: Amazon Bedrock ConverseStream API:** AWS-managed gateway hosting frontier models (OpenAI, Anthropic, xAI, Moonshot) behind a single unified SDK (`@aws-sdk/client-bedrock-runtime`), authorized via IAM roles, appearing on the single AWS monthly bill.
* **Option C: Self-Hosted Open-Weights Models on EC2 / ECS (vLLM / Ollama):** Extremely expensive continuous hourly GPU instance costs ($200–$800/mo), violating zero-idle-cost constraints.

## 4. Decision Outcome
Chosen Option: **Option B (Amazon Bedrock)**.

Fastify implements `AwsBedrockHarnessAdapter` implementing `AiHarnessAdapter` via `@aws-sdk/client-bedrock-runtime` (`ConverseStreamCommand`). Models are addressed via configurable IDs (`BEDROCK_SCOUT_MODEL_ID`, `BEDROCK_COPYWRITER_MODEL_ID`) with UI runtime selection support.

### Positive Consequences
* Single monthly AWS invoice covers all compute, storage, CDN egress, and AI inference.
* IAM role authentication means zero AI keys stored in container environments.
* Unified `ConverseStream` schema eliminates provider-specific adapter glue.
* Zero idle base fee ($0.00/month).

### Negative Consequences / Trade-offs
* Bedrock model access must be toggled on in the AWS Bedrock Console (one-time setup per region/account).
* Bedrock Converse streaming payload formats must be strictly adhered to by Fastify tool dispatchers.

## 5. Implementation Notes & Code Touchpoints
* Blueprint: [route_scout_cloud_architecture.md](../route_scout_cloud_architecture.md) (historical Bedrock specification superseded by [ADR-0014](0014-openrouter-unified-ai-gateway.md))
* Adapter & tool services to build: `route-builder/server/services/ai/bedrock/bedrockService.ts`, `route-builder/server/services/scout/scoutTools.ts`
* Existing files to extend:
  * `route-builder/server/services/ai/aiService.ts` & `route-builder/server/types/ai.ts`: `AiHarnessAdapter` is the provider contract (see §6); `AiEngineId` is a string provider id resolved through the adapter registry, with runtime model selection via `GET /api/ai/status` and the optional `generateStreamWithTools()` hook.
  * `route-builder/server/services/ai/aiRegistry.ts`: Composition root that registers `AwsBedrockHarnessAdapter` as the primary provider.
  * `route-builder/server/services/scout/scoutService.ts`: Route streaming tool-call execution through the resolved adapter's `generateStreamWithTools`, with no direct concrete-adapter import and no local CLI path.
* Environment variables: `BEDROCK_SCOUT_MODEL_ID`, `BEDROCK_COPYWRITER_MODEL_ID`, `AWS_REGION`

---

## 6. Amendment (2026-10-23): No Offline Copy Engine; Provider-Only Adapter Seam

M3 briefly carried a `'template'` engine alongside `'bedrock'` as a residual of the old Bedrock → `agy` → `cloud` → template fallback chain. It has been removed, and this ADR is amended as follows:

* **No offline AI copy engine.** The deterministic template generators and `AiEngineType` are deleted. A provider failure or unusable payload surfaces as an error (HTTP 502 for malformed output, HTTP 400 for an unknown provider/model); the studio never substitutes canned alert or Route Scout copy.
* **Adapters model providers, not models or CLIs.** `AiHarnessAdapter` is a required-member contract (`id`, `name`, `isAvailable`, `generate`, `validateModelId`, `getAvailableModels`, `getModelCatalog`, `decorateScoutPrompt`, `sanitizeResponse`; only `generateStreamWithTools` is optional). A provider exposes a multi-model catalog at different price points.
* **`AiService` is provider-agnostic.** `aiRegistry.ts` is the sole composition root binding `AwsBedrockHarnessAdapter` as primary; `preferredEngine`/`engine` use `AiEngineId = string` validated against the registry. Swapping providers is a registry change, not a change to generation, parsing, Scout, or UI code.
* **Provider-neutral UI.** AI-disabled copy lives in `src/constants/aiCopy.ts` and names no vendor.
