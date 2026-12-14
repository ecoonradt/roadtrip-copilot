# Route Scout Cloud: Architecture Decision Records (ADRs)

This document is the high-level Table of Contents and index for all Architecture Decision Records (ADRs) made during the **Route Scout Cloud Architecture** project.

> [!TIP]
> **Instructions for AI Agents & Developers (AGENTS.md Rule 13):**  
> Read this table to understand the core architectural decisions that govern this system.  
> * **No Unnecessary ADRs:** Reserve ADRs strictly for lasting, system-level architectural decisions. Tactical implementation details, API payload quirks, and module-level parsing rules belong in the active Work Package (`plan/active/WP-*.md`) and code comments—never in a new ADR unless the system architecture changes (and only with user alignment).  
> * **Update In-Place & Keep ADRs Timeless:** Update in-flight ADRs in place (never append `"Amendment..."` blocks or stories of review rounds). Never reference ephemeral process constructs (`M4.5`, `Step 1`, `Gate 1`, `Gate 2B`) inside ADR files.

---

## Decision Index

| ID | Date | Title | Status | Summary | Details |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **ADR-0001** | 2026-10-17 | Amazon Bedrock for Unified Multi-Model AI Routing | Superseded by [ADR-0014](decisions/0014-openrouter-unified-ai-gateway.md) | Unified multi-provider AI via `@aws-sdk/client-bedrock-runtime` (`ConverseStream`) under a single AWS invoice with zero idle fees. | [0001-amazon-bedrock-single-bill-ai.md](decisions/0001-amazon-bedrock-single-bill-ai.md) |
| **ADR-0002** | 2026-10-17 | Stateless Dual-Mode Google OIDC Authentication | Accepted | Google OIDC SSO (Web Session Cookie + Android Bearer JWT) with admin allowlist gating and zero third-party auth fees. | [0002-stateless-dual-mode-oidc-auth.md](decisions/0002-stateless-dual-mode-oidc-auth.md) |
| **ADR-0003** | 2026-10-17 | Amazon S3 Atomic JSON Persistence | Accepted | S3 object storage for itineraries and user wallets with conditional writes (`If-Match` / `If-None-Match`), ~$0.001/mo, zero DB maintenance. | [0003-s3-atomic-json-persistence.md](decisions/0003-s3-atomic-json-persistence.md) |
| **ADR-0004** | 2026-10-18 | Hybrid Local Feature Development Mode | Accepted | Preserves `npm run dev` for feature engineering: itineraries/state stay strictly on local disk (isolated from prod S3) while AI uses OpenRouter via local `OPENROUTER_API_KEY` (per [ADR-0014](decisions/0014-openrouter-unified-ai-gateway.md)). | [0004-hybrid-local-dev-mode.md](decisions/0004-hybrid-local-dev-mode.md) |
| **ADR-0005** | 2026-10-18 | AWS CDK IaC, GitHub Actions CI/CD & Continuous Deployment | Accepted | Establishes Milestone 0 (`infra/` CDK + `scripts/deploy_cloud.sh` + GitHub Actions) and requires CDK + live AWS deploy + manual check in every milestone. | [0005-cdk-iac-and-github-actions-cicd.md](decisions/0005-cdk-iac-and-github-actions-cicd.md) |
| **ADR-0006** | 2026-10-18 | Scoped IAM CI Deployer Under AWS Project SCP (Migrated to Keyless OIDC) | Accepted | Originally provisioned a scoped IAM machine user due to SCP `DenyIAMRestrictedActions`; updated to keyless GitHub Actions OIDC federation ([Issue #7](https://github.com/ecoonradt/roadtrip-copilot/issues/7)) after activating Advanced Features. | [0006-aws-project-scp-iam-ci-deployer.md](decisions/0006-aws-project-scp-iam-ci-deployer.md) |
| **ADR-0007** | 2026-10-19 | Runtime SSM SecureString Resolution & CloudFront Forwarded Host | Accepted | Resolves `/roadtrip-copilot/*` SSM `SecureString` secrets at runtime via `@aws-sdk/client-ssm` and preserves viewer `Host` via a CloudFront `/api/*` `VIEWER_REQUEST` function. | [0007-ssm-secure-runtime-config-and-cloudfront-forwarded-host.md](decisions/0007-ssm-secure-runtime-config-and-cloudfront-forwarded-host.md) |
| **ADR-0008** | 2026-10-21 | In-Process Keyed Mutex for Local Storage Concurrency | Accepted | Replaces flawed cross-process lockfile protocol with single-process FIFO keyed mutex; S3 conditional writes provide cross-process safety in production. | [0008-local-storage-in-process-lock.md](decisions/0008-local-storage-in-process-lock.md) |
| **ADR-0009** | 2026-10-22 | Authenticated Amazon ECR Public Pulls for Container Builds | Accepted | `deploy_cloud.sh` authenticates Docker to `public.ecr.aws` before the CDK asset build, backed by `ecr-public:GetAuthorizationToken` + `sts:GetServiceBearerToken`, to escape the shared anonymous 500 GB/month pull quota that fails CI with HTTP 429. | [0009-ecr-public-authenticated-pulls.md](decisions/0009-ecr-public-authenticated-pulls.md) |
| **ADR-0010** | 2026-10-22 | Bedrock Inference Profiles, Model Availability & Reasoning Hygiene | Superseded by [ADR-0014](decisions/0014-openrouter-unified-ai-gateway.md) | Uses catalog-listed `us-east-2` defaults (`us.moonshotai.kimi-k3` & `us.amazon.nova-2-lite-v1:0`), normalizes `us.*` inference profile aliases, filters availability via `GetFoundationModelAvailability` + `ListInferenceProfiles`, grants IAM on both `foundation-model/*` and `inference-profile/*`, and strips `reasoningContent` / `<thinking>` tags. | [0010-bedrock-inference-profiles-and-model-catalog.md](decisions/0010-bedrock-inference-profiles-and-model-catalog.md) |
| **ADR-0011** | 2026-10-23 | AWS-Driven Bedrock Model Discovery with Explicit Exclusions | Superseded by [ADR-0014](decisions/0014-openrouter-unified-ai-gateway.md) | Supersedes ADR-0010's curated catalog/admission policy with AWS-driven discovery, compatibility/account-access checks, explicit exclusions, and validation against discovered eligibility. | [0011-bedrock-discovery-with-exclusions-and-lifecycle-integrity.md](decisions/0011-bedrock-discovery-with-exclusions-and-lifecycle-integrity.md) |
| **ADR-0012** | 2026-10-25 | Verified Place Evidence, Not Search-Query Echoes | Accepted | Ground branch qualifiers in returned entity names/addresses, never the model's echoed search input; preserve exact-ID precedence and conservative no-match behavior. | [0012-grounding-evidence-provenance.md](decisions/0012-grounding-evidence-provenance.md) |
| **ADR-0013** | 2026-11-01 | Per-User Spend Tracking & Provider-Neutral AI Spend Seam | Accepted | Exposes normalized per-call usage/cost via `GenerateOptions.onUsage` on `AiHarnessAdapter`, encapsulates provider pricing inside each adapter, prices tools/infra at list rates in atomic `users/{email}/spend.json` ledgers, and surfaces read-only Web Studio spend visibility with a display-only recovery buffer. | [0013-per-user-spend-tracking.md](decisions/0013-per-user-spend-tracking.md) |
| **ADR-0014** | 2026-12-11 | OpenRouter Unified AI Gateway, Bedrock Retirement & Per-User Model Settings | Accepted | Replaces Amazon Bedrock and its weekly pricing-refresh Lambda with `OpenRouterHarnessAdapter` (using SSM `/roadtrip-copilot/openrouter-api-key` and direct per-call `usage.cost` metering) plus per-user `settings.json` model curation. | [0014-openrouter-unified-ai-gateway.md](decisions/0014-openrouter-unified-ai-gateway.md) |

---

## How to Record a New ADR
1. Copy [`decisions/0000-template.md`](decisions/0000-template.md) to `decisions/XXXX-<slug>.md` (incrementing the 4-digit number).
2. Fill out Context, Decision Drivers, Considered Options, Outcome, and Implementation Notes.
3. Add a row to the table above with status, summary, and relative file link.
4. Record the decision in the active work package under `docs/projects/route-scout-cloud/plan/active/`.
