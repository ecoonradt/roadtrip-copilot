# Task: OpenRouter AI Provider, Bedrock Retirement & Per-User Model Settings

* **Status:** Complete (Local Verification Green; Ready to Branch & Commit)
* **Related ADR:** [`ADR-0014`](../projects/route-scout-cloud/decisions/0014-openrouter-unified-ai-gateway.md)

## Goal
Replace Amazon Bedrock with OpenRouter (`OpenRouterHarnessAdapter`) while keeping the existing AWS serverless hosting stack (S3, CloudFront, Fastify Lambda LWA, Google OIDC, CDK), cleanly retire Bedrock and its pricing-refresh Lambda, and add server-side per-user model settings (`GET/PUT /api/settings`) plus a searchable, filterable **Settings** modal in Route Builder.

## Slice Breakdown
- [x] **Slice 1:** Provider-neutral Scout tool helpers (`toolHelpers.ts`), AI type extensions (`pricing`, `contextLength`, `supportsTools`, `defaultEnabledModelIds`), and `OpenRouterHarnessAdapter` + unit tests.
- [x] **Slice 2:** Switch `aiRegistry.ts` to OpenRouter, remove Bedrock code/Lambda/fixtures/SDK deps, update CDK/entrypoints, and add `ai.openrouter.test.ts`.
- [x] **Slice 3:** Per-user `settings.json` persistence (`GET/PUT /api/settings` in S3 and local `itineraries/.settings/`) with `KeyedMutex`, `ETag` conditional writes, and validation tests.
- [x] **Slice 4:** OpenCode-style `SettingsModal.tsx` (search, provider filter, cost sort, provider grouping toggle, defaults reset), header/picker wiring, Playwright browser checks, and living documentation sync.

## Verification Plan
- `./scripts/ci_check.sh`
- `cd route-builder && npm ci --dry-run --ignore-scripts && npm run test:browser`
- `cd infra && npm test && AWS_REGION=us-east-2 npx cdk synth`

## Findings
- `.git/` is mounted read-only in the automated sandbox, so the workspace changes remain uncommitted on `main` ready for `git checkout -b feat/openrouter-ai-provider`.
- Removing `@aws-sdk/client-bedrock`, `@aws-sdk/client-bedrock-runtime`, and `@aws-sdk/client-pricing` reduced the bundled Fastify Lambda artifact in CDK tests (`1.9mb`) and eliminated `RefreshBedrockPricingFunction`, its weekly EventBridge schedule, CloudWatch alarm, and SNS topic.
- Live OpenRouter inference and AWS cloud deployment were deliberately not invoked per project rules; all checks ran offline against fixture-backed suites.
