# Roadtrip Co-Pilot

An open-source, self-deployable road trip planning studio and optional Android Auto background companion.

Plan multi-stop trips, cascade driving schedules, scout scenic stops with AI, and export route-shaping **Google Maps navigation links** (works on any phone, including iPhone). If you use **Android Auto**, the companion app adds offline GPS-triggered spoken alerts and heads-up cards alongside Google Maps without displacing your map or music.

---

## Components

| Directory | Component | Details |
| :--- | :--- | :--- |
| [`route-builder/`](route-builder/) | **Route Builder Web Studio** | Full-stack web app (React + Fastify): interactive map canvas, OSRM routing, timeline cascading, AI Route Scout (OpenRouter + grounding tools), Google Maps multi-leg export, and per-user spend tracking. |
| [`android/`](android/) | **Android Auto Co-Pilot** *(optional)* | Native Kotlin foreground service and Android Auto companion app: 100% offline GPS milestone triggers, audio pause/ducking for spoken alerts, MessagingStyle heads-up cards, and live pace telemetry. |
| [`infra/`](infra/) | **AWS CDK Deployment Blueprint** | Reference serverless stack (`us-east-2` / any region): S3 + CloudFront + Fastify on Lambda (response streaming) + Google OIDC allowlist + SSM Parameter Store secrets. Scales to ~\$0/month idle. |

---

## Quick Start

### 1. Run Route Builder locally
No cloud account or API keys are required for map planning, routing, timeline calculations, and Google Maps link export.

```bash
cd route-builder
npm install
npm run dev
```

Open `http://localhost:5173` (backend runs on `:3001`). To enable AI features (Route Scout & alert copywriting), copy `route-builder/.env.example` to `route-builder/.env` and add your `OPENROUTER_API_KEY` (plus optional `GOOGLE_PLACES_API_KEY` and `BRAVE_SEARCH_API_KEY`).

See **[route-builder/README.md](route-builder/README.md)** for full setup, AI configuration, environment variables, and tests.

### 2. Deploy your own copy (Bring Your Own Deploy)
This project does **not** operate a centrally hosted commercial service or billing backend. Each operator deploys their own isolated copy using their own AWS account, Google OAuth client, and API keys:

* **AWS Serverless Blueprint:** See **[infra/README.md](infra/README.md)** for `cdk bootstrap`, OIDC CI/CD setup, SSM parameters (`/roadtrip-copilot/*`), and GitHub Actions variables.
* **Fork behavior:** `.github/workflows/deploy.yml` skips automatic deployment on forks until `AWS_ROLE_ARN` is configured, so CI verification stays green out of the box.

### 3. Build the Android Auto companion *(optional)*
Requires JDK 17 and the Android SDK:

```bash
cd android
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

See **[android/README.md](android/README.md)** for prerequisites, Desktop Head Unit (DHU) testing, sideload settings, and in-car features.

---

## Verification & Utility Scripts

```bash
./scripts/ci_check.sh                # Route Builder lint/test/build + CDK synth + Android unit tests
./scripts/deploy_cloud.sh            # Deploy CDK stack, sync S3 assets, invalidate CloudFront, smoke-test
./scripts/check_spend.sh --local     # Inspect raw list-rate spend ledger (or --cloud, --aws-bill, --aws-metrics)
```

---

## Documentation

* **[route-builder/README.md](route-builder/README.md)** — Web Studio features, AI/env configuration, device sync, and test suites.
* **[android/README.md](android/README.md)** — Android Auto app setup, DHU emulation, and in-car controls.
* **[infra/README.md](infra/README.md)** — "Deploy Your Own" AWS CDK guide.
* **[docs/README.md](docs/README.md)** — Architecture docs, active projects, ADRs, and backlog.
* **[AGENTS.md](AGENTS.md)** — Developer & coding-agent handbook and engineering guardrails.

---

## License & Disclaimer

Licensed under the **[MIT License](LICENSE)** — provided **"as is" without warranty of any kind**.

Roadtrip Co-Pilot and Route Scout are **trip-planning aids only**, not turn-by-turn navigation or safety systems. Always verify road conditions, closures, fuel availability, and suggested stops independently, obey traffic laws, and keep your attention on the road.
