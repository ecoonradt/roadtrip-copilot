# Cloud Architecture Blueprint: Next-Generation Route Studio, Auth, Billing & AWS Deployment

> [!NOTE]
> Sections of this blueprint describing total-cost-recovery billing and prepaid Stripe wallets (`wallet.json`) were written prior to the open-source Bring-Your-Own-Deploy (BYOD) shift. Multi-user Stripe billing is deferred indefinitely; the rest of the architecture (OpenRouter, S3 itineraries/settings/spend ledgers, dual-mode OIDC, and Lambda/CloudFront) reflects the deployed system.

This document defines the production cloud architecture for **Roadtrip Co-Pilot**. It records the platform's transition from local CLI tooling to an ultra-fast, multi-provider cloud architecture hosted on **Amazon Web Services (AWS)**—using **OpenRouter** (`OpenRouterHarnessAdapter`, [ADR-0014](decisions/0014-openrouter-unified-ai-gateway.md)) as the unified frontier AI gateway, **Amazon S3** for zero-maintenance persistence (itineraries, per-user model settings, and spend/wallet ledgers), **zero-trust dual-mode authentication** (serving both the Web Studio and the Android app), **total-cost-recovery billing**, and **zero-idle-cost cloud deployment**.

---

## 1. Executive Summary: What the App Has Become

When early cloud research was conducted, Route Scout was an experimental prototype and the Route Builder was in its infancy. Today, Roadtrip Co-Pilot has matured into a multi-platform ecosystem with a **Cloud Backend on AWS** serving two clients—the **Route Builder Web Studio** and the **Android Co-Pilot App**—while keeping the **In-Car Drive Loop 100% offline-capable**:

```mermaid
flowchart LR
    subgraph Clients["Multi-Platform Clients"]
        Studio["Route Builder Web Studio\n(React SPA on S3 + CloudFront)"]
        AndroidOnline["Android App: Online Mode\n(On-the-Fly Route Scout & Cloud Sync)"]
    end

    subgraph CloudHosted["Cloud-Hosted Backend on AWS (Fastify on Lambda + S3 + OpenRouter)"]
        AuthGate["Zero-Trust Dual-Mode Auth Gate\n(Google OIDC · Web Cookies & Mobile Bearer JWT)"]
        Scout["Route Scout Conversational Co-Pilot\n(Day Scope & Waypoint Scope)"]
        Copywriter["Copilot Alert & Audio Copywriter\n(Single & Batch Generation)"]
        BackendTools["Discovery & Domain Grounding Tools\n(Web Search, Google Places, OSRM, Cascade)"]
        AIRouter["Unified AI Gateway: OpenRouter\n(Chat Completions SSE · Per-User Curated Frontier Models)"]
        S3Store["Amazon S3 Persistence Layer\n(User Itineraries, Model Settings & Spend/Wallet Ledgers)"]
        BillingEngine["Token & Tool Metering Engine\n(Prepaid Usage Credit Pool + Fee Recovery)"]
    end

    subgraph OfflineCar["Android App: In-Car Runtime (100% Offline-Capable & Free)"]
        LocalEdit["Tier 1 Local Route Editor\n(Offline Delete/Skip/Dwell, Cascade & Maps URL)"]
        Service["Android Foreground Service\n(LocationTracker, AudioDuckEngine)"]
        AutoUI["Android Auto Coolwalk UI\n(MessagingStyle Heads-Up Cards)"]
        PaceEngine["Pace & Schedule Telemetry Engine\n(Ahead/Behind Schedule)"]
    end

    Studio --> AuthGate
    AndroidOnline --> AuthGate
    AuthGate --> Scout
    AuthGate --> Copywriter
    AuthGate --> S3Store
    Scout --> BackendTools
    Scout --> AIRouter
    Copywriter --> AIRouter
    AIRouter --> BillingEngine
    BackendTools --> BillingEngine
    BillingEngine --> S3Store
    S3Store <-->|2-Way Cloud Sync / QR / SAF| LocalEdit
    LocalEdit --> Service
    Service --> AutoUI
    Service --> PaceEngine
```

### The Architectural Divide: Offline-First Core, Cloud-Enhanced Authoring
1. **The In-Car Drive Loop (`app/`) Remains 100% Offline-Capable:**
   * Operates under **Rule 1**: *Never add cloud API dependencies to the Android in-car drive loop*. In national parks, mountain passes, and desert corridors, cellular connectivity drops to zero. Android Auto heads-up cards, audio ducking, GNSS location tracking, schedule telemetry, and Tier 1 on-the-fly route adjustments (deleting or skipping a stop, adjusting dwell time, and regenerating Google Maps links) run entirely on-device without internet access.
2. **The Cloud Backend (`route-builder/server/`) Moves to AWS & Serves Both Web and Android:**
   * **Web Client:** Planners design, edit, and audit multi-day road trips via desktop browsers, tablets, or mobile web without installing Node.js, Python, or any local AI CLI tooling.
   * **Android Client (When Online):** When cellular or Wi-Fi connectivity is available, the Android app acts as a second native client to the same Fastify cloud API—enabling 2-way cloud itinerary sync from S3 and on-the-fly conversational Route Scout queries from the passenger seat, rest stop, or hotel. (See [android_route_editing_and_cloud_client.md](../android-route-client/android_route_editing_and_cloud_client.md) for the dedicated Android client specification.)

### Advanced Domain Capabilities Acquired by the App
The modern cloud AI system natively understands and honors core road-trip domain constraints:
* **Anticipatory TTS Voice Scripts:** 15–25 word conversational speech scripts strictly written in *anticipatory future tense* ("Approaching...", "Coming up ahead in half a mile..."), never present or past tense.
* **In-Transit Scenic Notification Triggers vs Physical Stops:** In-transit cues (`dwell = 0m`, `scenic_drive_by`) must lie *directly on the highway centerline* without taking the driver off-ramp. Physical stops (meals, fuel, lodging) must have verified parking entrances and authentic street addresses.
* **Route-Forcing Anchors (`is_route_anchor`):** Strategic pass-through waypoints that steer Google Maps along scenic corridors (e.g. AZ-179, Route 66) rather than interstate bypasses, while avoiding divided highway roundabout U-turn hazards.
* **Clean Place Decoupling & Protobuf Place IDs:** Decouples human-facing display names (`name`) from clean navigation queries (`place_name`) and enforces binary protobuf validation (`isValidGooglePlaceId`) on Google Place IDs.
* **Commercial Brand Verification for Fuel Stops:** Validates recognized service station brands (Maverik, Love's, Pilot) with restrooms and traveler amenities, rejecting coordinates in residential zones.
* **Full Lifecycle Suggestion Actions (`add_waypoint`, `update_waypoint`, `delete_waypoint`):** Route Scout emits structured `json:suggestions` cards supporting adding new stops, updating existing stops, or deleting stops when schedules tighten.
* **Cascade Schedule Ripple Math:** Downstream arrival/departure cascade, cross-state timezone boundary detection, and backward scheduling from destination deadlines ("Catch-up" mode).

---

## 2. The Tool Calling Reality: Web Discovery + Deterministic Domain Grounding

A common misconception in early AI design is assuming cloud models "run tools in the cloud." In modern frontier LLM architectures, **models do not execute tools—they only predict function names and JSON arguments.**

### The Two-Stage Tool Philosophy: Discovery vs. Grounding
Road-trip planning requires two fundamentally different kinds of intelligence, and the tool architecture must treat both as first-class citizens:

1. **Stage 1: Open-Ended Discovery & Road-Trip Intelligence (`search_web`, `read_url_content`):**
   * **Why Web Search Remains Essential:** You cannot ask a structured map or places database *"Where is the scenic pull-off on US-89A where the highway first climbs into the pines?"*, *"What are the best local non-chain lunch spots along this corridor?"*, *"Is Tioga Pass closed for snow?"*, or *"What is the geological history of this mesa for the spoken audio script?"*
   * Web search and URL reading are the primary discovery engines for scenic overlooks, hidden gems, local dining recommendations, highway milepost transitions, seasonal advisories, and storytelling context.
2. **Stage 2: Deterministic Grounding, Standardization & Schedule Math (Bespoke Domain Tools):**
   * Once Route Scout discovers a physical venue or scenic milestone (via `search_web` or user input), it should **never** waste turns running secondary web searches trying to scrape a Google Place ID, guess entrance coordinates, or do mental schedule math.
   * Instead, the model invokes fast, deterministic backend domain tools (`resolve_and_standardize_place`, `snap_to_highway_corridor`, `calculate_detour_impact`, `simulate_schedule_cascade`) that ground the discovery into verified coordinates, standardized `place_name` / `address` / `ChIJ...` Place IDs, and exact cascade timing in under 100ms.

### The Tool Execution Lifecycle
In standard function calling (OpenRouter OpenAI-compatible Chat Completions API), tool execution is a coordinated, turn-based loop where **your app's Fastify backend executes all tools**:

```mermaid
sequenceDiagram
    autonumber
    actor Driver as Planner / Driver (Web or Android)
    participant Client as Web Studio / Android App
    participant Fastify as Fastify Server (AWS Lambda Container)
    participant OpenRouter as OpenRouter (Chat Completions SSE)
    participant Tools as Web Search + Google Places + OSRM

    Driver->>Client: "Find a great local pie or lunch stop near Capitol Reef and add it"
    Client->>Fastify: POST /api/ai/scout/chat/stream (SSE)
    Fastify-->>Client: SSE comment ": ping\n\n" (Immediate TTFB heartbeat for CloudFront)
    Fastify->>OpenRouter: POST /v1/chat/completions (stream + tools)
    OpenRouter-->>Fastify: tool_calls: [search_web("best local lunch pie near Torrey Capitol Reef UT")]
    
    Fastify->>Client: SSE event: activity ("Searching web for local lunch spots near Capitol Reef...")
    Fastify->>Tools: Execute web search
    Fastify->>OpenRouter: Send tool role results (Discovers "Hunt & Gather" / "Gifford Homestead")
    
    OpenRouter-->>Fastify: tool_calls: [resolve_and_standardize_place("Hunt & Gather, Torrey, UT"), calculate_detour_impact(...)]
    Fastify->>Client: SSE event: activity ("Verifying Google Place ID, entrance coordinates & detour...")
    Fastify->>Tools: Parallel Promise.all: Google Places API (New) + OSRM /route (<90ms)
    Fastify->>OpenRouter: Send tool role results: { place_name: "Hunt & Gather", google_place_id: "ChIJ...", address: "...", detour_mins: 2 }
    
    OpenRouter-->>Fastify: Stream tokens + propose_waypoint_actions / json:suggestions (add_waypoint)
    Fastify->>Client: SSE event: delta (text) + hydrated suggestions (JSON cards)
    Client->>Driver: Render prose + 1-click Apply card with verified Place ID
```

### Why Backend Tool Execution is a Massive Advantage
Having tools executed on the Fastify backend—rather than inside a generic CLI sandbox—gives Roadtrip Co-Pilot major advantages:

1. **Direct Access to App Road Graphs & Geometry:** No cloud model knows about the current route polyline, cached OSRM highway nodes, or waypoint sequences. The Fastify backend has instantaneous access to all of them in memory.
2. **Sub-100ms Deterministic Grounding:** In-memory OSRM queries, Haversine calculations, and Google Places API lookups execute in **15 to 90 milliseconds**, compared to 15,000–45,000 milliseconds for a CLI agent spawning bash scripts and scraping URLs.
3. **Parallel Tool Dispatch:** When a model asks to verify 4 candidate waypoints simultaneously, Fastify executes all 4 checks concurrently using `Promise.all`.
4. **Server-Side Suggestion Hydration Backstop:** Because Fastify executes `resolve_and_standardize_place` during the turn, Fastify caches the verified `google_place_id`, `place_name`, `address`, and `lat`/`lng`. When parsing the LLM's final `json:suggestions` output, Fastify deterministically validates and hydrates those exact fields—guaranteeing zero hallucinated Place IDs and zero malformed Google Maps links.
5. **Real-Time UI Activity Streaming:** As Fastify executes each tool, it immediately streams an SSE `activity` event to the client (`RouteScoutDrawer.tsx` or Android sheet), so the user sees live progress badges without delay.

### The 8 Core Fastify Tools (2 Discovery + 6 Domain Grounding & Suggestion)

| Category | Tool Name | Parameters | Backend Implementation | Output to Model |
| :--- | :--- | :--- | :--- | :--- |
| **Discovery** | **`search_web`** | `query: string` | Web Search API (Brave Search API) | Ranked web snippets & URLs for discovering scenic overlooks, best local restaurants, road conditions, mile markers, and local history. |
| **Discovery** | **`read_url_content`** | `url: string` | Fast HTTP fetch + HTML-to-Markdown extractor | Clean article/page text from travel guides, NPS advisories, or venue pages. |
| **Grounding** | **`resolve_and_standardize_place`** | `query: string, lat?: number, lng?: number, radius_miles?: number` | **Google Places API (New)** (`places:searchText` with targeted `fieldMask`) + `isValidGooglePlaceId` | Authoritative `google_place_id` (`ChIJ...`), standardized clean `place_name` (decoupled from display `name`), verified street `address`, entrance `lat`/`lng`, and operating hours. |
| **Grounding** | **`snap_to_highway_corridor`** | `lat: number, lng: number, road_name?: string` | Queries OSRM `/nearest` and active trip route polyline strictly (fail-loud per Rule 12) | Exact coordinate on highway centerline, snapped distance (meters), road name. Guarantees `scenic_drive_by` triggers never leave the highway. |
| **Grounding** | **`calculate_detour_impact`** | `candidate_lat: number, candidate_lng: number, after_waypoint_id: string` | Runs OSRM `/route` comparing current leg vs leg with detour | Extra driving miles and minutes added to the itinerary. Enables Scout to warn: *"This stop adds 18 minutes of driving."* |
| **Grounding** | **`simulate_schedule_cascade`** | `action: 'add' \| 'update' \| 'delete', target_waypoint_id: string, dwell_minutes?: number` | Runs in-memory `cascade.ts` engine | Shifted arrival/departure times for all downstream stops, timezone boundary crossings, and sunset warnings. |
| **Grounding** | **`audit_corridor_waypoints`** | `day_number?: number` | Batch-checks all stops on active day against highway polyline, speed anomalies (<30 mph), and Place ID validity | Structured diagnostic report of off-highway drive-bys, missing physical addresses, or notification/category mismatches. |
| **Suggestion** | **`propose_waypoint_actions`** | `actions: ScoutSuggestionInput[]` | Schema-validated structured action tool stored in per-turn grounding cache | Deterministic `add_waypoint`, `update_waypoint`, or `delete_waypoint` suggestion cards hydrated with verified `google_place_id` and coordinates. |

### Google Places API (New) & Routing Cost Strategy
* **Phase 1 (Single User — $0.00/Month):**
  * You are already creating a Google Cloud Project for **Google OAuth SSO**. Enabling **Google Places API (New)** in that exact same project provides **5,000 to 10,000 free requests per month** under Google's permanent monthly free tier.
  * Using a strict HTTP header `X-Goog-FieldMask: places.id,places.displayName,places.formattedAddress,places.location,places.types,places.regularOpeningHours` restricts billing to the lowest tier SKU and avoids unnecessary payload data.
  * **Hard Quota Cap:** Configure a daily/monthly request quota cap in the Google Cloud Console strictly below the free-tier threshold so **it is impossible for Google Cloud to ever bill a single cent during Phase 1**.
* **Phase 2 (Multi-User Paid Wallets — 100% Cost Recovery):**
  * When paid user wallets are enabled, Fastify tracks the exact number of `resolve_and_standardize_place` and `search_web` calls executed during a turn and adds their exact per-call API cost (~$0.017 per Places lookup once past the free tier) to the OpenRouter AI cost (`usage.cost`) deduction.
* **Strict Fail-Loud Routing (OSRM Only — Rule 12):**
  * Public OSRM (`router.project-osrm.org`) serves all corridor snapping and detour calculations. Per `AGENTS.md` Rule 12 (no silent fallbacks), upstream OSRM failures bubble transparently to the caller rather than falling back to alternative routing providers or synthetic estimates.

---

## 3. Unified Multi-Provider AI Gateway: OpenRouter & Per-User Model Settings

**OpenRouter** (`OpenRouterHarnessAdapter` in `route-builder/server/services/ai/openrouter/openrouterService.ts` and `openrouterCatalog.ts`) provides unified, pay-per-token access to current frontier models across Google, Anthropic, OpenAI, xAI, DeepSeek, and Moonshot behind one OpenAI-compatible Chat Completions SSE contract using Node 24 native `fetch`.

> [!NOTE]
> **Architectural Evolution — Why OpenRouter Replaced Amazon Bedrock ([ADR-0014](decisions/0014-openrouter-unified-ai-gateway.md)):**  
> Roadtrip Co-Pilot originally launched its cloud AI layer on Amazon Bedrock (`AwsBedrockHarnessAdapter`) to keep hosting and AI tokens on one AWS bill. In practice, Bedrock in `us-east-2` gated frontier models (Anthropic, OpenAI, xAI) behind account-level sales/support approvals, lacked Google Gemini models entirely, and required maintaining a custom multi-service-code AWS Price List normalizer and weekly scheduled pricing-refresh Lambda (`RefreshBedrockPricingFunction`). Because Route Scout already retrieves external API keys from AWS SSM Parameter Store (Google Places, Brave Search), switching to OpenRouter restored day-zero frontier model access across all major labs, provides exact per-call `usage.cost` directly in API responses, eliminates the pricing-refresh Lambda, and preserves **$0.00/month idle AWS hosting**.

```mermaid
flowchart TD
    Fastify["Fastify on AWS Lambda\n(Node 24 native fetch · SSM SecureString Key)"] -->|"OpenAI-Compatible SSE + Tools\nUser-Curated Model ID"| OpenRouterGateway{"OpenRouter AI Gateway\nModel Selection & Routing"}
    
    OpenRouterGateway -->|"Primary Route Scout Default\nBalanced Speed & Tool Grounding"| GeminiHydrogen["~google/gemini-hydrogen-latest\nDefault Route Scout Model"]
    OpenRouterGateway -->|"Primary Copywriter Default\nFast Low-Cost Alert Generation"| ClaudeHaiku["~anthropic/claude-haiku-latest\nDefault Copywriter Model"]
    OpenRouterGateway -->|"Deep Planning & Reasoning\nRecommended Frontier Tiers"| FrontierTiers["~anthropic/claude-sonnet-latest · ~openai/gpt-sol-latest\n~x-ai/grok-latest"]
    OpenRouterGateway -->|"Best Value & Long-Context\nUser-Curated Catalog"| ValueTiers["~deepseek/deepseek-flash-latest · ~moonshotai/kimi-pro-latest\nFull Searchable Settings Catalog"]
```

### Why OpenRouter Fits This Project
1. **Immediate Multi-Provider Frontier Access:** A single `https://openrouter.ai/api/v1/chat/completions` integration unlocks current models from **Google (Gemini)**, **Anthropic (Claude)**, **OpenAI (GPT)**, **xAI (Grok)**, **DeepSeek**, and **Moonshot AI (Kimi)** without AWS account gating or per-vendor SDK glue.
2. **Exact Per-Call Cost Telemetry (`usage.cost`):** Requesting `stream_options: { include_usage: true }` returns OpenRouter's exact raw USD `usage.cost` in completion payloads and final SSE stream chunks. `OpenRouterHarnessAdapter` converts that exact figure to integer nanodollars via `AiHarnessAdapter`'s `onUsage` callback—eliminating AWS Price List scrapers and weekly pricing-refresh Lambdas.
3. **Environment Defaults & Per-User Model Settings (`GET/PUT /api/settings`):**
   * **Server Defaults:** `OPENROUTER_SCOUT_MODEL_ID` defaults to `~google/gemini-hydrogen-latest` and `OPENROUTER_COPYWRITER_MODEL_ID` defaults to `~anthropic/claude-haiku-latest`, alongside a curated 9-model default enabled set (`DEFAULT_ENABLED_OPENROUTER_MODEL_IDS`).
   * **Per-User Settings Persistence:** Users open the searchable, filterable **Settings** modal (`SettingsModal.tsx`) to inspect live per-1M token pricing from `GET /api/v1/models`, enable/disable any tool-capable text model, and set personal default Scout and Copywriter models—stored atomically per user (`users/{safeEmail}/settings.json` in S3 with `ETag` conditional writes; `itineraries/.settings/{safeEmail}.json` locally).
4. **SSM Parameter Store Security & Fail-Loud Semantics:** Local dev reads `OPENROUTER_API_KEY` from `route-builder/.env`; production Lambda resolves `/roadtrip-copilot/openrouter-api-key` (`SecureString`) via cached AWS SSM lookups. Missing keys or unreachable OpenRouter catalogs surface explicitly (`available: false` / `HTTP 503`) with zero silent fallbacks.
5. **Zero Idle Base Fee ($0.00/Month):** OpenRouter bills strictly on consumed tokens (`$0.00/month` idle fee).

### Default & Recommended OpenRouter Model Tiers

| Model ID | Provider | Role in Roadtrip Co-Pilot | Positioning |
| :--- | :--- | :--- | :--- |
| **`~google/gemini-hydrogen-latest`** | Google | **Primary Route Scout Default** (`Best Overall`) | Default balanced model for multi-turn tool calling, corridor grounding, and anticipatory voice scripts. |
| **`~anthropic/claude-haiku-latest`** | Anthropic | **Primary Copywriter Default** (`Fast Copywriter`) | Low-latency, low-cost generation ideal for single and batch waypoint alert copywriting. |
| **`~anthropic/claude-sonnet-latest`** | Anthropic | **Deep Planning** | High-precision agentic tool execution, negative constraints, and complex corridor audits. |
| **`~openai/gpt-sol-latest`** | OpenAI | **Strong Reasoning** | Repeatable multi-step reasoning, schedule math, and itinerary trade-off analysis. |
| **`~x-ai/grok-latest`** | xAI | **Fast & Capable** | Responsive agentic web discovery and live corridor verification. |
| **`~deepseek/deepseek-flash-latest`** | DeepSeek | **Best Value** | Economical high-throughput reasoning and discovery turns. |
| **`~moonshotai/kimi-pro-latest`** | Moonshot AI | **Long-Context Corridor Engine** | Extended-context itinerary reviews and multi-day corridor analysis. |

### Architectural Flexibility: Adapter Seam Preserved
Because Fastify uses the `AiHarnessAdapter` pattern, the app maintains complete architectural freedom:
* **Primary Cloud Adapter:** `OpenRouterHarnessAdapter` (`route-builder/server/services/ai/openrouter/openrouterService.ts`).
* **Adapter Seam Preserved:** `AiHarnessAdapter` remains the extension point for additional providers. `OpenRouterHarnessAdapter` is the sole adapter registered through the `aiRegistry.ts` composition root (after retiring the initial `AwsBedrockHarnessAdapter` per [ADR-0014](decisions/0014-openrouter-unified-ai-gateway.md) and removing legacy local CLI/template fallbacks under Rule 12). The Web Studio names no AI vendor in unavailable-state UI copy (`src/constants/aiCopy.ts`).

---

## 4. Authentication & Access Gating: Dual-Mode Zero-Trust (Web + Android)

Deploying the backend to the public internet with metered OpenRouter AI inference and external APIs (Google Places, Brave Search) attached to your backend requires immediate, airtight access gating. Furthermore, because **both the Web Studio and the Android App** will call `/api/*`, the authentication gate must cleanly support both browser sessions and native mobile clients.

```mermaid
flowchart TD
    Request([Incoming Request to /api/*\nFrom Web Browser or Android App]) --> ExtractToken{Fastify Auth preHandler\nExtract Credentials}
    
    ExtractToken -->|Web Browser| Cookie[Read HTTP-Only Session Cookie]
    ExtractToken -->|Android App| Bearer[Read Authorization: Bearer Header]
    ExtractToken -->|Neither Present| Reject401[HTTP 401 Unauthorized]
    
    Cookie --> VerifySignature{Verify JWT Signature\nSigned by Server JWT_SECRET}
    Bearer --> VerifySignature
    
    VerifySignature -->|Tampered / Expired| Reject401
    VerifySignature -->|Valid Signature| VerifyAllowlist{Email in Admin Allowlist?\nALLOWED_EMAILS / Active Account}
    
    VerifyAllowlist -->|Email NOT Authorized| Reject403[HTTP 403 Forbidden\n'Roadtrip Co-Pilot is in private preview']
    VerifyAllowlist -->|Email Verified| GrantAccess[HTTP 200 / Execute Route, Sync & AI Tools]
```

### The Anti-Spoofing Guarantee: Cryptographically Signed IdP Claims
A critical security question is: *What email is this allowlist checked against, and could a malicious actor spoof that email?*

**No, spoofing is cryptographically impossible.** In both Web and Android flows, the email claim is acquired and verified strictly through Google's OpenID Connect (OIDC) protocol:

1. **Web Studio Flow (OAuth2 Redirect + `HTTP-Only` Cookie):**
   * Fastify redirects the browser to `accounts.google.com` with a one-time `state` token and PKCE challenge.
   * Google redirects back to `/api/auth/callback/google` with a single-use `authorization_code`.
   * Fastify performs a server-to-server backchannel exchange with Google (`oauth2.googleapis.com/token`), verifies Google's cryptographically signed `id_token`, checks `email_verified === true` and `ALLOWED_EMAILS`, and issues an `HTTP-Only`, `Secure`, `SameSite=Lax` JWT cookie signed with `JWT_SECRET`.
2. **Android Native Client Flow (Android Credential Manager + Bearer JWT):**
   * On Android, browser redirects are clunky. Instead, the Android app uses Google's official native **Credential Manager (`Sign in with Google`)** to obtain a Google-signed OIDC `id_token` directly from the OS.
   * The Android app sends that `id_token` to `POST /api/auth/mobile/google`.
   * Fastify verifies the `id_token` signature against Google's public JWKS keys, confirms the email is in `ALLOWED_EMAILS`, and returns a signed session JWT that the Android app stores in `EncryptedSharedPreferences` and passes via `Authorization: Bearer <token>`.

### Why Stateless Dual-Mode JWT is the Ideal Fit
* **100% Free Forever:** Zero third-party SaaS auth subscriptions (no Clerk, no Auth0, no Cognito MAU tiers).
* **Zero Database Overhead:** Fastify validates either the Web Cookie or the Android Bearer header in under 1ms using `@fastify/jwt` and `@fastify/cookie`.

---

## 5. Payment Architecture: Total Cost Recovery & Multi-Client Wallet

While payment is deferred during Phase 1 (when Eric is the sole authorized user), the architecture guarantees **Total Cost Neutrality** before opening the app to other users in Phase 2.

### The Total Cost Neutrality Principle
This system is not about high-margin SaaS subscriptions. The non-negotiable rule is: **Eric must never spend a single cent of his own money for other people to use his app.**

To achieve true cost neutrality, user payments must cover **all four operational cost pillars**:
1. **AI Inference Spend:** OpenRouter per-call charges (reported directly via `usage.cost`, plus OpenRouter's 5.5% credit top-up fee factored into wallet recovery calibration).
2. **External Tool Call Spend:** Per-call costs for Google Places API (`resolve_and_standardize_place`) and Web Search (`search_web`) once past monthly free tiers.
3. **Payment Processing Fees:** Stripe transaction fees ($0.30 + 2.9%).
4. **Cloud Infrastructure Overhead:** AWS Lambda compute, S3 storage/requests, and CloudFront data egress.

```mermaid
flowchart LR
    subgraph PaymentFlow["Phase 2: Total Cost-Neutral User Wallet (Web Top-Up)"]
        User([New User]) --> GoogleSSO[Google SSO Login]
        GoogleSSO --> Checkout[Stripe Checkout on Web: $10 Deposit]
        Checkout --> StripeFee[Stripe Fee: $0.30 + 2.9% = $0.59]
        Checkout --> S3Ledger[Credit User Wallet in S3\nusers/email/wallet.json]
    end

    subgraph DeductionFlow["Live Multi-Client Usage Deduction Engine (Web & Android)"]
        S3Ledger --> AIRequest[User runs Route Scout on Web OR Android]
        AIRequest --> CheckFunds{"Wallet Balance > $0.00?"}
        CheckFunds -->|No| BlockAI[HTTP 402 Payment Required\n'Top up wallet in Web Studio']
        CheckFunds -->|Yes| ExecuteTurn[Execute OpenRouter AI + Places/Web Tools]
        ExecuteTurn --> ReadUsage[Sum OpenRouter usage.cost + Tool Call Costs]
        ReadUsage --> Deduct[Deduct Total Cost × Recovery Factor\nAtomic S3 Conditional Write]
    end
```

### Why the Prepaid Credit Wallet is the Only Safe Pattern
Under the **Prepaid Credit Wallet pattern**:
* Users deposit $5.00 or $10.00 upfront via Stripe Checkout.
* Funds are captured before a single AI token or paid Places lookup is executed.
* When the user's credit balance reaches $0.00, AI features immediately lock (`HTTP 402`) across both the Web Studio and the Android app until they top up.
* **Zero Financial Risk:** It is mathematically impossible for a user to incur debt on Eric's credit card.

### Covering Stripe, OpenRouter, Tool & Infrastructure Fees
When a user pays via Stripe, Stripe charges **2.9% + $0.30** per transaction ($0.59 on a $10.00 deposit).

> [!NOTE]
> **Owner Preference & Trade-off Consideration:**  
> Eric prefers **Option B (Recovery Markup Factor)** for its simplicity to the end user (depositing $10 shows an even $10 balance), while noting the cash-flow nuance that if a user deposits $10 and never uses AI, Stripe collects the $0.59 fee immediately. Both options remain supported by the ledger formula:

* **Option A (Net Balance Crediting — Zero Owner Float):**
  * User deposits $10.00 $\to$ Wallet credited with net proceeds (**$9.41**).
  * Turns deduct exact OpenRouter AI cost + exact tool call cost (calibrated for OpenRouter top-up fees).
* **Option B (Recovery Markup Factor — User Preferred):**
  * User deposits $10.00 $\to$ Wallet credited with **$10.00**.
  * Each AI turn deducts:
    $$\text{Turn Deduction} = (\text{OpenRouter AI Cost} + \text{Tool Call Cost}) \times 1.25$$
  * That $1.25\times$ recovery multiplier absorbs the Stripe fee, OpenRouter's 5.5% credit top-up fee, and AWS Lambda/S3/CloudFront overhead automatically as credits are consumed.

### Multi-Client Wallet Consumption (Avoiding Play Store 30% Tax)
When the Android app uses Route Scout in Phase 2, how does billing work without triggering Google Play Store's 15–30% commission or requiring the Google Play Billing SDK?
* **Web Top-Up, Everywhere Consumption:** Users manage and top up their prepaid credit wallet via Stripe on the **Web Studio**.
* The Android app simply authenticates with the same Google account, displays their remaining credit capacity, and consumes their existing cloud wallet balance when making Route Scout calls (with zero links or buttons to external Stripe checkout inside the Android APK, complying with Google Play's multi-platform consumption rules).

---

## 6. Deployment & S3 Persistence Architecture on AWS ($0.00/Month Idle)

On AWS Lambda, container memory and `/tmp` disk are ephemeral—they disappear whenever the container scales to zero. To persist user itineraries and wallet balances with **simplicity, easy debugging, and near-zero cost**, the architecture uses **Amazon S3** as its unified persistence layer alongside static asset hosting.

```mermaid
flowchart TD
    WebUser([Web Browser]) --> CloudFront[AWS CloudFront CDN\n• Free SSL via ACM\n• 1 TB/mo Free Egress]
    AndroidApp([Android Co-Pilot App]) -->|HTTPS /api/*\nBearer JWT| CloudFront
    
    CloudFront -->|Path: /* (Static SPA)| S3Static[Amazon S3: Static Web Assets\n• route-builder/dist/]
    
    CloudFront -->|Path: /api/* (API & SSE Stream)| LambdaContainer[AWS Lambda with Web Adapter\n• Fastify Node.js Container\n• Scales to 0 when idle ($0.00/mo)\n• Immediate SSE Heartbeat (: ping)]
    
    LambdaContainer -->|Read/Write JSON| S3Data["Amazon S3: App Data Prefix\n• users/{email}/itineraries/*.json\n• users/{email}/settings.json\n• users/{email}/spend.json & wallet.json\n• Cost: ~$0.001/mo"]
    LambdaContainer --> OpenRouter["OpenRouter AI Gateway\n• SSM SecureString Key · Exact usage.cost"]
    LambdaContainer --> ExternalTools["Google Places API · Web Search · OSRM"]
```

### Component Breakdown on AWS

#### 1. Amazon S3: Dual Role for Static SPA Hosting + JSON Persistence
Why use **Amazon S3** instead of DynamoDB or RDS for storing itineraries and user wallets?
* **Effortless Troubleshooting:** Every itinerary and wallet ledger is a plain, human-readable `.json` file in your S3 bucket (`s3://roadtrip-copilot-storage/users/{email}/itineraries/{slug}.json` and `users/{email}/wallet.json`). You can inspect, download, back up, or edit any file directly in the AWS S3 Console in seconds.
* **Practically $0.00/Month Cost:** S3 Standard costs **$0.023 per GB/month**. Storing 1,000 full multi-day road trip itineraries (~50 MB total) costs **$0.0011/month** (one-tenth of a penny), and hundreds of `GET`/`PUT` sync requests cost less than **$0.01/month**.
* **Atomic Conditional Writes (`If-Match` / `ETag`):** S3 natively supports conditional writes using object `ETag` headers. When deducting credits from `users/{email}/wallet.json` or syncing an itinerary, Fastify passes `If-Match: <etag>`, guaranteeing atomic updates with zero race conditions and zero database servers.

#### 2. AWS CloudFront + S3 (Frontend & Single-Domain API Gateway)
* **Free Tier Allowance:** CloudFront includes **1 TB of data transfer out and 10,000,000 HTTP/HTTPS requests per month FREE forever**, plus free automated SSL certificates via AWS Certificate Manager (ACM).
* **Single-Domain Routing:**
  * Route `/*` $\to$ Origin 1: S3 Static Web Bucket (`route-builder/dist/`).
  * Route `/api/*` $\to$ Origin 2: Lambda Function URL (Fastify API container).
* **CloudFront Origin Timeout Mitigation (SSE Heartbeat):**
  * While AWS Lambda supports 15-minute execution timeouts, CloudFront enforces a 30–60 second `OriginReadTimeout` between bytes.
  * To guarantee CloudFront never drops a connection during a cold start or multi-tool Route Scout turn, Fastify **immediately flushes HTTP response headers and writes an initial SSE comment (`: ping\n\n`)** the millisecond `/api/ai/scout/chat/stream` is invoked, followed by periodic keep-alive comments every 15 seconds while tools execute.

#### 3. Backend: Fastify Container on AWS Lambda with Web Adapter
* **How it Works:** Package the Fastify server into a standard Docker container with the official **AWS Lambda Web Adapter** (`aws-lambda-adapter`) and `AWS_LWA_INVOKE_MODE=response_stream`.
* **True Scale-to-Zero ($0.00/Month Base Cost):** Scales to 0 when idle. Includes AWS Lambda's perpetual free tier (**1,000,000 requests and 3,200,000 compute-seconds free every month**).

### Local Feature Development Mode vs. Production AWS Runtime
Even after the application is deployed to AWS for primary production use, **running the web application locally (`npm run dev`) remains a permanent requirement for developing and testing new features before opening a PR and deploying**.

To prevent local development instances from colliding with or mutating the production data store, the backend enforces a clean separation between **Local Dev Mode** and **Production AWS Mode**:

| Subsystem | Local Feature Development (`npm run dev`) | Production Cloud Runtime (AWS) | Rationale |
| :--- | :--- | :--- | :--- |
| **Itinerary & State Persistence** | **Local Filesystem (`itineraries/*.json`)** | **Amazon S3 (`s3://.../users/{email}/...`)** | Guarantees strict data store isolation so local feature work never reads, overwrites, or races against production S3 data. |
| **AI Inference (Scout & Copywriter)** | **OpenRouter** (`OPENROUTER_API_KEY` in `route-builder/.env`; injected mock adapters in tests) | **OpenRouter** (via AWS SSM `SecureString` `/roadtrip-copilot/openrouter-api-key`) | Identical OpenRouter Chat Completions API and model catalog in both environments so AI behavior matches production. |
| **Authentication & Wallet Gate** | **Local Dev Bypass** (`AUTH_ENABLED !== 'true'`, optional toggle when testing auth) | **Google OIDC + `ALLOWED_EMAILS` + S3 Wallet** | Eliminates OAuth redirect and billing friction during routine UI/engine feature development. |
| **Routing, Cascade & Grounding Tools** | **Local Fastify Process** (OSRM, Nominatim, Places, Web Search) | **Lambda Fastify Container** | Stateless outbound discovery/grounding calls work identically in both environments. |

---

## 7. Performance Benchmark: AWS Cloud Architecture vs. Local Harness

The cloud architecture on AWS is **10x to 30x faster** than the local CLI harness:

| Performance Dimension | Local CLI Harness (historical prototype) | Production Cloud Architecture on AWS | Improvement Factor |
| :--- | :--- | :--- | :--- |
| **Process Startup & Init** | 1,500ms – 3,000ms (Spawns Node/Python child process, resolves paths) | **0ms** (Warm container instance) | **Instant** |
| **Time to First Token (TTFT)** | 12,000ms – 25,000ms (CLI agent sets up ReAct environment) | **350ms – 600ms** (Immediate SSE `: ping` + OpenRouter SSE stream) | **20x–40x Faster** |
| **Place ID & Address Grounding** | 10,000ms – 30,000ms (Scrapes web search results trying to find `ChIJ...`) | **60ms – 90ms** (`resolve_and_standardize_place` via Google Places API) | **200x Faster & Deterministic** |
| **Highway Corridor Snapping** | 5,000ms – 15,000ms (Agent writes bash scripts, runs curl/python) | **15ms – 45ms** (Fastify OSRM `/nearest` + Haversine) | **300x Faster** |
| **Parallel Tool Execution** | Sequential (Agent runs shell commands one-by-one) | **Concurrent** (`Promise.all` executes multiple checks in <90ms) | **Massive** |
| **Total Scout Response Latency** | **30s – 120s** | **1.5s – 4.0s** | **10x–30x Faster** |
| **Client Support** | Local Desktop Browser Only | **Desktop Web, Tablet & Native Android App** | **Multi-Platform** |

---

## 8. Implementation Blueprint: Fastify OpenRouter Adapter & Tool Loop

The Fastify server architecture integrates dual-mode authentication, S3 persistence, per-user OpenRouter model selection and streaming with tools, exact per-call `usage.cost` metering, and immediate SSE heartbeats:

```typescript
// Conceptual OpenRouter Adapter in server/services/ai/openrouter/openrouterService.ts
import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import type { AiHarnessAdapter } from '../aiService.js';
import type { GenerateOptions, GenerateStreamWithToolsResult, ToolDeclaration } from '../../../types/ai.js';
import type { ScoutStreamEvent } from '../../../types/scout.js';
import { DEFAULT_OPENROUTER_SCOUT_MODEL_ID } from './openrouterCatalog.js';

export class OpenRouterHarnessAdapter implements AiHarnessAdapter {
  readonly id = 'openrouter';
  readonly name = 'OpenRouter';
  private readonly defaultScoutModelId: string;

  constructor(options: { scoutModelId?: string; region?: string } = {}) {
    // Resolves OPENROUTER_API_KEY locally or /roadtrip-copilot/openrouter-api-key via SSM in Lambda
    this.defaultScoutModelId =
      options.scoutModelId ||
      process.env.OPENROUTER_SCOUT_MODEL_ID ||
      DEFAULT_OPENROUTER_SCOUT_MODEL_ID; // '~google/gemini-hydrogen-latest'
  }

  async isAvailable(): Promise<boolean> {
    // Checks API key resolution + live catalog reachability
    return true;
  }

  /**
   * Executes streaming tool-calling loop using OpenRouter's Chat Completions SSE API.
   * Supports per-user modelId selection and emits exact usage.cost via options.onUsage.
   */
  async generateStreamWithTools(
    prompt: string,
    tools: ToolDeclaration[],
    dispatcher: (name: string, args: Record<string, unknown>) => Promise<unknown>,
    onChunk: (event: ScoutStreamEvent) => void,
    options?: GenerateOptions
  ): Promise<GenerateStreamWithToolsResult> {
    const activeModelId = options?.modelId || this.defaultScoutModelId;
    // 1. Resolve API key (env override or cached SSM SecureString)
    // 2. POST /api/v1/chat/completions with stream: true, stream_options: { include_usage: true }, and tools
    // 3. Process SSE chunks: text delta, reasoning hygiene, and tool_calls events
    // 4. Dispatch Fastify tools in parallel via Promise.all, streaming SSE activity badges
    // 5. Cache verified Place IDs from resolve_and_standardize_place & propose_waypoint_actions cards
    // 6. Send tool role results back to OpenRouter; convert exact usage.cost to integer nanodollars for onUsage
  }
}
```

---

## 9. Phased Rollout Overview

> See [`plan/ROADMAP.md`](plan/ROADMAP.md) for live milestone status and completed/active Work Packages.

### Phase 1: Private Single-User AWS Deployment ($0.00/Month Idle)
* **Dual-Mode Auth & Allowlist Gating:** Google OIDC SSO (`@fastify/oauth2`, `@fastify/jwt`, `@fastify/cookie`) supporting Web Session Cookies and Android `Authorization: Bearer` tokens verified against `ALLOWED_EMAILS`.
* **Amazon S3 Persistence Service:** S3 storage adapters (`s3://.../users/{email}/itineraries/*.json` and `users/{email}/settings.json`) with `ETag` conditional writes and isolated local filesystem storage (`itineraries/`) for offline dev.
* **OpenRouter Unified AI Gateway & Per-User Model Settings:** `OpenRouterHarnessAdapter` (`OPENROUTER_SCOUT_MODEL_ID`, `OPENROUTER_COPYWRITER_MODEL_ID`, curated 11-model defaults) plus `GET`/`PUT /api/settings` and the searchable `SettingsModal` catalog picker.
* **Discovery, Grounding & Suggestion Tool Library:** 8 server-side tools in `server/services/scout/scoutTools.ts` (`search_web`, `read_url_content`, `resolve_and_standardize_place`, `snap_to_highway_corridor`, `calculate_detour_impact`, `simulate_schedule_cascade`, `audit_corridor_waypoints`, `propose_waypoint_actions`), `"delete_waypoint"` support, and server-side Place ID hydration.
* **Per-User Spend Tracking:** Provider-neutral `onUsage` cost metering (`OpenRouterHarnessAdapter` `usage.cost` + Google Places / Brave Search / AWS infra list rates) recorded atomically to `users/{email}/spend.json`.
* **AWS Zero-Idle Deployment:** Static React bundle on S3 + CloudFront, containerized Fastify backend on AWS Lambda Web Adapter with SSE heartbeats (`: ping\n\n`), and CDK + GitHub Actions CI/CD.

### Phase 2: Android Cloud Client & Multi-User Cost-Recovery Expansion
* **Android Tier 1 (Offline Editing) & Tier 2 (Cloud Route Scout & Sync):** On-the-fly stop deletion/skipping, local cascade, and offline Google Maps URL regeneration on Android (see [android_route_editing_and_cloud_client.md](../android-route-client/android_route_editing_and_cloud_client.md)), plus `/api/itineraries` 2-way S3 sync and mobile Route Scout bottom sheet using native Google Sign-In.
* **Stripe Prepaid Checkout & S3 Atomic Wallet Ledger *(Deferred Indefinitely)*:** Deferred in favor of the open-source Bring-Your-Own-Deploy model (each operator deploys against their own AWS account and API keys). If revisited for commercialization, Stripe Checkout would fund `s3://.../users/{email}/wallet.json` using `If-Match` ETag writes, deducting `(OpenRouter AI Cost + External Tool Call Cost) × Recovery Factor` in real time and gating requests with `HTTP 402` when balance reaches `$0.00`.
