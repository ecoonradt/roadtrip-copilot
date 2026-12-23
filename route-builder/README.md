# Roadtrip Co-Pilot: Route Builder Web Studio

A full-stack, desktop-first itinerary planning and authoring studio for **Roadtrip Co-Pilot**. It allows you to design custom road trip itineraries on an interactive OpenStreetMap canvas, compute road routing and timeline cascades, scout scenic corridors with an AI assistant, and sync custom trips directly to your Android device.

---

## Key Features

* **Interactive Map Canvas & Routing:** OpenStreetMap canvas powered by Leaflet and backend OSRM routing proxies with in-memory caching.
* **Timeline Schedule Engine:** Computes arrival and departure times across all stops, automatically rippling dwell time changes downstream and shifting local times at state and timezone boundaries while keeping UTC milestones chronological. Includes a backward "Catch-up" deadline solver.
* **Route Scout Conversational Co-Pilot & Grounding Tools:** An interactive route intelligence advisor in a slide-out drawer backed by an 8-tool server-side discovery, deterministic domain grounding, and structured suggestion library (`search_web`, `read_url_content`, `resolve_and_standardize_place` via Google Places API New, `snap_to_highway_corridor`, `calculate_detour_impact`, `simulate_schedule_cascade`, `audit_corridor_waypoints`, and `propose_waypoint_actions`). Audits daily driving pace, discovers scenic vistas, local food, and fuel stops along your driving corridor, and emits verified `add_waypoint`, `update_waypoint`, and `delete_waypoint` suggestion cards with 1-click timeline integration.
* **AI Heads-Up Generation:** Instant generation of Android Auto heads-up cards (titles up to 30 characters, messages up to 2 lines) and natural spoken phonetic TTS scripts (15-25 words, spoken within 8-12 seconds) with trigger radii clamped between 0.3 and 6.0 miles.
* **Multi-Stop Google Maps Navigation Links:** Constructs Google Maps driving URLs with route-shaping waypoints to prevent Google Maps from rerouting onto standard highways. Routes exceeding 9 intermediate stops are automatically partitioned into continuous driving legs with dedicated QR codes.
* **1-Click Device Handoff:** Directly push itineraries to connected Android phones over ADB, download via local Wi-Fi QR codes, or export JSON files for Android Storage Access Framework (SAF) import.
* **Atomic Cloud & Local Persistence:** Multi-day itineraries are persisted either in Amazon S3 (`users/{email}/itineraries/*.json`) with conditional write safety (`If-Match` / `If-None-Match` & `ETag`) when `S3_STORAGE_BUCKET` is configured, or on local disk (`itineraries/*.json`) for isolated offline development.
* **Compact Account Controls:** The single-row header keeps planning actions in view. Click your avatar or initials in the top-right for your name, email, **Total Spend** (opening the read-only **Usage & Spend** breakdown modal), Settings, and Sign out; the popover also supports keyboard navigation. Route Scout also displays a live per-session spend summary in its drawer footer.

---

## Getting Started

### Prerequisites

* **Node.js:** v24 LTS (`>=24`, standardized across CI, Docker, and AWS Lambda)
* **npm:** v10.0.0 or newer
  * **Linux:** `sudo apt install -y nodejs npm` (or via NodeSource)
  * **macOS:** `brew install node`
  * **Windows:** `winget install OpenJS.NodeJS.LTS`
* **Android Debug Bridge (Optional, for 1-Click ADB Push):** `adb` available in system PATH.

### Installation

```bash
cd route-builder
npm install
```

### Running in Development Mode

```bash
npm run dev
```

This runs both servers concurrently:
1. **Fastify Backend:** `http://localhost:3001`
2. **Vite Frontend:** `http://localhost:5173`

Open `http://localhost:5173` in your browser.

In authentication-enabled deployments, slow session checks show connection feedback after a short delay. A check that exceeds 15 seconds displays a connection error with **Retry Connection**, rather than leaving the screen blank.

---

## AI Configuration (Route Scout & Alert Generation)

The core Route Builder (map planning, OSRM routing, timeline cascade calculations, and device sync) works 100% offline with zero configuration.

To use the **AI Heads-Up Alert Copywriter** or the **Route Scout Conversational Co-Pilot**, configure your **OpenRouter** API key:

* **OpenRouter Unified Gateway (`OPENROUTER_API_KEY`):** Uses OpenRouter's Chat Completions API and live `/api/v1/models` catalog with per-model pricing and tool-calling capabilities. Defaults to **Google Gemini Hydrogen Latest** (`~google/gemini-hydrogen-latest`) for Route Scout and **Anthropic Claude Haiku Latest** (`~anthropic/claude-haiku-latest`) for alert copywriting, with a curated 9-model default set across Google, Anthropic, OpenAI, xAI, DeepSeek, and Moonshot AI.
* **User Model Curation (`Settings`):** Open **Settings** (from the Account popover or header gear button, or the gear icon next to any model picker) to search the full OpenRouter catalog, filter by provider or Route Scout tool support, sort by token cost, and choose which models appear in your pickers. Preferences sync per user via `/api/settings` (`users/{email}/settings.json` in S3 or `../itineraries/.settings/{email}.json` locally).
* **Authentication & Tool Keys (`.env`):** Copy `.env.example` to `.env` (`cp .env.example .env`) and set `OPENROUTER_API_KEY` for AI features, plus optional `GOOGLE_PLACES_API_KEY` (for `resolve_and_standardize_place`) and `BRAVE_SEARCH_API_KEY` (for `search_web`). `server/loadEnv.ts` loads `route-builder/.env` automatically on startup; in cloud deployments, these keys are resolved from AWS SSM Parameter Store (`SecureString` under `/roadtrip-copilot/*`).
* **Provider seam:** The backend talks to an AI *provider* through `AiHarnessAdapter` (`server/services/ai/aiService.ts`), registered in `server/services/ai/aiRegistry.ts`. Specific provider implementations are encapsulated in subdirectories (`server/services/ai/openrouter/`), keeping Route Scout domain logic and UI state cleanly decoupled.
* **No offline AI copy:** If the provider is unreachable or returns an unusable payload, AI actions are disabled or fail with an error. The studio never substitutes canned alert or Route Scout text. Map planning, timeline cascading, manual alert authoring, and device sync continue to work without AI.


---

## Best Practices: Human-in-the-Loop Route Verification

> [!TIP]
> **Route Scout is a Powerful Advisor, Not an Autopilot.**
> AI language models are exceptionally skilled at discovering scenic overlooks, recommending pacing strategies, finding hidden roadside diners, and identifying fuel deserts. However, real-world geography is intricate—divided highway medians, newly opened service stations, remote vista pull-offs without postal street addresses, and ambiguous multi-location commercial brands can easily mislead a zero-shot geocoder.
> 
> **The best practice for a flawless road trip is an interactive verification loop:** verify critical waypoints on Google Maps, and collaborate with Route Scout or the inline editor to lock them in.

### The Recommended 3-Step Verification Workflow

1. **Discover & Stage with Route Scout:**
   * Ask Route Scout for advice (e.g. *"Where should we refuel before heading into the mountains?"* or *"Audit my day 2 waypoints for Google Maps issues"*).
   * Review the candidate cards (`add_waypoint`, `update_waypoint`, or `delete_waypoint`) with their on-map pin previews, and click **Add to Route**, **Update Stop**, or **Remove Stop** to integrate them into your timeline cascade.

2. **Verify on Google Maps ("Test on Google Maps"):**
   * Open the **Edit Waypoint** modal (pencil icon) on any physical stop (fuel, meals, lodging, viewpoints).
   * Click the **"Test on Google Maps"** link button next to the establishment name or Place ID.
   * Verify that Google Maps resolves the exact intended entrance or parking area without prompting with ambiguous *"Did you mean:"* disambiguation pickers.

3. **Refine Interactively or Manually:**
   * **Decoupled Names (`name` vs. `place_name`):** Keep your personalized, descriptive titles in **Name** (e.g. `"Maverik (West Main St)"` or `"Flagstaff / Little America Hotel"`). Store the clean, exact establishment title in **Place Name** (e.g. `"Maverik"` or `"Little America Hotel"`). The link engine automatically uses `place_name` for Google Maps queries to prevent search confusion.
   * **1-Click Google Place ID Paste:** If you locate a place directly on Google Maps in your browser, copy its URL and paste it directly into the **Google Place ID** field in the Edit Waypoint modal. The studio automatically extracts the verified 20-byte base64url Place ID (`ChIJ...`) from the URL.
   * **Collaborate in Chat:** You can also ask Route Scout to fix waypoints in natural language (e.g. *"Change the fuel stop to the Maverik on 2701 W Main St in Farmington"*), and it will emit an updated suggestion card with corrected coordinates and notification copy.

---

## Device Sync & Phone Handoff

Once your itinerary is ready, transfer it to your Android device using any of three methods:

* **1-Click ADB Push:** Directly pushes the itinerary `.json` to connected phones at `/sdcard/Android/data/com.roadtrip.copilot/files/itineraries/`.
* **Local Wi-Fi QR Code:** Serves the file locally (`GET /api/device/download/:filename`) with an on-screen QR code for instant camera scanning and download over your local network.
* **Google Maps Leg QR Codes:** Scannable on-screen QR codes to instantly launch Google Maps turn-by-turn navigation on your car display with route-shaping anchors intact.
* **In-App File Import (SAF):** Download the `.json` file in your browser and import it via the Android app's Storage Access Framework file picker.

---

## Environment Variables & Configuration

The core planning studio works locally with zero configuration; cloud deployments resolve secrets and auth settings from AWS SSM Parameter Store. Customize behavior using the following environment variables:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `3001` | Fastify backend listening port. |
| `AUTH_ENABLED` | `false` | Set to `true` in cloud production to enforce Google OIDC + `ALLOWED_EMAILS` gating (`false` in `npm run dev` for local bypass). |
| `ALLOWED_EMAILS` | *(None)* | Comma-separated allowlist of authorized Google account emails when `AUTH_ENABLED=true` (or resolved from SSM `/roadtrip-copilot/allowed-emails`). |
| `GOOGLE_CLIENT_ID` | *(None)* | Google OAuth 2.0 Web Client ID (or resolved from SSM `/roadtrip-copilot/google-client-id`). |
| `GOOGLE_CLIENT_SECRET` | *(None)* | Google OAuth 2.0 Web Client Secret (or resolved at runtime from SSM SecureString `/roadtrip-copilot/google-client-secret`). |
| `JWT_SECRET` | *(None)* | Server HMAC-SHA256 secret for signing session cookies and Bearer JWTs (or resolved at runtime from SSM SecureString `/roadtrip-copilot/jwt-secret`). |
| `OPENROUTER_API_KEY` | *(None)* | OpenRouter API key for AI copywriting and Route Scout (or resolved at runtime from SSM SecureString `/roadtrip-copilot/openrouter-api-key`). |
| `OPENROUTER_SCOUT_MODEL_ID` | `~google/gemini-hydrogen-latest` | Default OpenRouter model ID for the Route Scout co-pilot. |
| `OPENROUTER_COPYWRITER_MODEL_ID` | `~anthropic/claude-haiku-latest` | Default OpenRouter model ID for waypoint alert & day-title copywriting. |
| `OPENROUTER_EXCLUDED_MODEL_IDS` | *(None)* | Optional comma-separated list of OpenRouter model IDs to exclude from catalog discovery. |
| `GOOGLE_PLACES_API_KEY` | *(None)* | Google Places API (New) key for Route Scout `resolve_and_standardize_place` tool (or resolved at runtime from SSM SecureString `/roadtrip-copilot/google-places-api-key`). |
| `BRAVE_SEARCH_API_KEY` | *(None)* | Brave Search API key for Route Scout `search_web` tool (or resolved at runtime from SSM SecureString `/roadtrip-copilot/brave-search-api-key`). |
| `SPEND_LEDGER_LOCAL_DIR` | `../itineraries/.spend` | Directory for local per-user spend ledgers when `S3_STORAGE_BUCKET` is unset. |
| `SPEND_RECOVERY_FACTOR` | `1.25` | Optional display-only recovery multiplier (`>= 1.0`) applied at read time for UI spend summaries (persisted `spend.json` stays raw list rates). |
| `GOOGLE_PLACES_COST_USD` | `0.035` | Optional per-call USD list rate override for Google Places HTTP 2xx tool calls. |
| `BRAVE_SEARCH_COST_USD` | `0.005` | Optional per-call USD list rate override for Brave Search HTTP 2xx tool calls. |
| `LAMBDA_GB_SECOND_USD` | `0.0000166667` | Optional AWS Lambda compute list-rate override (USD per GB-second) in cloud spend metering. |
| `LAMBDA_REQUEST_USD` | `0.0000002` | Optional AWS Lambda request list-rate override (USD per request) in cloud spend metering. |
| `S3_GET_OR_HEAD_USD` | `0.0000004` | Optional Amazon S3 GET/HEAD request list-rate override in cloud spend metering. |
| `S3_PUT_OR_LIST_USD` | `0.000005` | Optional Amazon S3 PUT/LIST request list-rate override in cloud spend metering. |
| `CLOUDFRONT_REQUEST_USD` | `0.000001` | Optional Amazon CloudFront request list-rate override in cloud spend metering. |
| `CLOUDFRONT_EGRESS_GIB_USD` | `0.085` | Optional Amazon CloudFront egress list-rate override (USD per GiB) in cloud spend metering. |
| `AWS_REGION` | *(SDK credential chain)* | AWS region for S3 and SSM clients. Deployment uses `us-east-2`. |
| `NODE_ENV` | `development` | Set to `production` for production builds. |

---

## Testing & Quality Gates

The codebase enforces strict TypeScript (`strict: true`, **zero `any` types**) and is covered by Vitest unit/integration tests and Playwright browser acceptance tests:

```bash
npm run lint          # ESLint architectural boundary checks
npm test              # All Vitest suites (src/ and server/)
npm run test:frontend # src/ only
npm run test:backend  # server/ only
npm run test:browser  # Browser geometry, account interactions, and session recovery
npm run typecheck     # Typecheck both production code and test suites
npm run build         # Production compile (client Vite bundle + backend tsc)
npm run spend -- --local   # Inspect local spend ledger (or --cloud for S3 spend.json)
```

Browser tests require Node.js 24+ and a one-time `npx playwright install chromium` (on Linux CI, use `npx playwright install --with-deps chromium`). They start their own frontend on `127.0.0.1:5174`, use local API fixtures, and need no running backend, AWS credentials, or Google sign-in. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to use an existing compatible Chromium executable instead. These tests run separately from `npm test` and the unified CI script.

### Full-Stack CI Verification & Cloud Deployment
From the repository root, run the unified verification pipeline and cloud deployment scripts:
* **Full Verification Pipeline (`../scripts/ci_check.sh`):** Runs Route Builder ESLint architectural boundary checks, Vitest suites, test typechecks, and production build, `infra/` AWS CDK unit assertions and CloudFormation synthesis, and Android unit tests.
* **AWS Serverless Deployment (`../scripts/deploy_cloud.sh`):** Deploys the application to AWS using AWS CDK (`infra/`), bundling the Fastify backend as a Node.js 24 zip `NodejsFunction` with the AWS Lambda Web Adapter (LWA) layer for response streaming, hosting the static React frontend on S3 behind CloudFront, and executing a live `/api/health` smoke check.

---

## How It Works (Architecture Summary)

The Route Builder is architected as a decoupled client-server application:

* **Frontend (`src/`):** React 18, TypeScript, Tailwind CSS, and Leaflet map rendering. Implements the deterministic timeline cascade engine, schedule ripple math, Route Scout chat drawer, and Google Maps URL chunking.
* **Backend (`server/`):** Fastify REST server with zero-key LRU-cached routing proxies (OSRM, Nominatim), extensible AI harness adapters, Route Scout streaming SSE service, and ADB device synchronization.
* **Testing:** Vitest files sit next to the module they cover, under `src/` and `server/`. Cross-component React workflow tests live in `src/integration-tests/`, shared fixtures live in `src/test-helpers/` and `server/test-helpers/`, and Playwright tests in `e2e/` verify header geometry and account/session interactions in a real browser.

For detailed developer specifications, directory layouts, and design contracts, see [AGENTS.md](AGENTS.md) and [docs/archive/route_builder_research_and_architecture.md](../docs/archive/route_builder_research_and_architecture.md).
