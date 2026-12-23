# Deploy Your Own — AWS CDK (`infra/`)

This directory contains the AWS Cloud Development Kit (CDK) blueprint (`RoadtripCopilotCloudStack`) for running your own isolated, serverless copy of the **Route Builder Web Studio** on AWS with ~\$0/month idle cost.

---

## Stack Overview

* **Static Hosting:** Private S3 bucket (`StaticSiteBucket`) served via CloudFront with Origin Access Control (OAC) and SPA fallback routing.
* **App Data Storage:** Private S3 bucket (`AppDataBucket`) storing per-user itineraries, model settings, and spend ledgers (`users/{safeEmail}/*.json`) with `ETag` conditional writes.
* **Backend API:** Bundled Node.js 24 / Fastify Lambda (`NodejsFunction`) with the AWS Lambda Web Adapter layer (`LambdaAdapterLayerX86`) for native SSE response streaming behind CloudFront `/api/*`.
* **Auth & Secrets:** Dual-mode Google OIDC authentication (`ALLOWED_EMAILS` allowlist) with runtime secrets resolved from AWS Systems Manager Parameter Store (`/roadtrip-copilot/*`) and an origin verification header (`x-copilot-origin-verify`) between CloudFront and Lambda.
* **AI Gateway:** OpenRouter (`OPENROUTER_API_KEY` from SSM) with per-user model curation and exact per-call cost metering.

---

## Day-0: Deploy to Your Own AWS Account

### 1. Prerequisites
* An AWS account and CLI credentials (`aws sts get-caller-identity`).
* Node.js 24 LTS (`>=24`) and npm 10+.
* A **Google OAuth 2.0 Web Client** (you'll add your CloudFront callback URL `https://<distribution>.cloudfront.net/api/auth/callback/google` after the first deploy).
* An **OpenRouter API key** (optional: also Google Places API New and Brave Search API keys for Route Scout grounding tools).

### 2. Bootstrap AWS CDK
Replace `<ACCOUNT_ID>` and `<REGION>` (e.g., `us-east-2`):
```bash
npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION>
```

### 3. Populate SSM Parameter Store (`/roadtrip-copilot/*`)
Create the following parameters in your target region (use `--type SecureString` for secrets):

| SSM Parameter | Type | Purpose |
| :--- | :--- | :--- |
| `/roadtrip-copilot/google-client-id` | `String` | Google OAuth 2.0 Web Client ID |
| `/roadtrip-copilot/google-client-secret` | `SecureString` | Google OAuth 2.0 Web Client Secret |
| `/roadtrip-copilot/jwt-secret` | `SecureString` | Random HMAC-SHA256 signing secret for session cookies & Bearer JWTs |
| `/roadtrip-copilot/allowed-emails` | `String` | Comma-separated allowlist of authorized Google email addresses |
| `/roadtrip-copilot/origin-verify-secret` | `String` | Random shared secret sent by CloudFront to Lambda (`x-copilot-origin-verify`) |
| `/roadtrip-copilot/openrouter-api-key` | `SecureString` | OpenRouter API key for AI copywriting & Route Scout |
| `/roadtrip-copilot/google-places-api-key` | `SecureString` | *(Optional)* Google Places API (New) key for place resolution |
| `/roadtrip-copilot/brave-search-api-key` | `SecureString` | *(Optional)* Brave Search API key for web search |

### 4. Bootstrap Keyless GitHub Actions OIDC *(for CI/CD)*
Run from the repository root to create the GitHub OIDC provider and scoped deployment IAM role (`roadtrip-copilot-github-actions-deploy`):
```bash
./scripts/bootstrap_ci_oidc.sh <owner>/<repo> <REGION>
```

### 5. Configure GitHub Actions Variables & Secrets
In your fork/repository (**Settings → Secrets and variables → Actions**):

* **Variables:**
  * `AWS_ROLE_ARN` = `arn:aws:iam::<ACCOUNT_ID>:role/roadtrip-copilot-github-actions-deploy`
  * `AWS_REGION` = `<REGION>` (e.g., `us-east-2`)
  * `ALLOWED_HOSTS` *(optional)* — comma-separated allowed viewer hostnames
  * `PUBLIC_BASE_URL` *(optional)* — custom public base URL if using a custom domain
* **Secrets:**
  * `ORIGIN_VERIFY_SECRET` *(optional)* — if passing directly during deploy

Static `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` secrets are not required.

> **Fork note:** `.github/workflows/deploy.yml` skips automatic deployment on push when `AWS_ROLE_ARN` is unset, so forks run CI verification cleanly without failed deploy checks.

---

## Deploying & Operating

### Automated GitHub Actions Deploys
Once `AWS_ROLE_ARN` and `AWS_REGION` are set, pushes to `main` (and manual `workflow_dispatch` runs) execute CI verification and run `./scripts/deploy_cloud.sh`.

### Manual Deploy from Workstation
```bash
AWS_REGION=<REGION> ./scripts/deploy_cloud.sh
```
Builds Route Builder, deploys `RoadtripCopilotCloudStack`, syncs static assets to S3, invalidates CloudFront, and runs a `/api/health` smoke check.

### Spend Inspection & Diagnostics
```bash
./scripts/check_spend.sh --cloud                  # Raw list-rate per-user spend from S3
./scripts/check_spend.sh --cloud --aws-bill --aws-metrics
```

### CDK Verification Tests
```bash
cd infra
npm test            # Vitest CDK stack assertions
npx cdk synth       # Synthesize CloudFormation template
```
