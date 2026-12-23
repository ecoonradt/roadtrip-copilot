# Repository Directory Layout

This document maintains the complete directory structure and architectural component map for **Roadtrip Co-Pilot**.

```
roadtrip-copilot/
├── .agents/                   # Antigravity rules & workflow skills
│   ├── rules/
│   │   └── antigravity-harness.md # Antigravity direct-mode, Gemini 4 & opt-in orchestration rules
│   └── skills/                # Progressive-disclosure workflow skills
│       ├── slice-planning/
│       │   └── SKILL.md       # Author-aligned vertical-slice planning workflow
│       ├── slice-implement/
│       │   └── SKILL.md       # Author-gated single-slice execution & wiring workflow
│       └── pre-pr-audit/
│           └── SKILL.md       # Pre-PR diff audit & full verification matrix runner
├── .github/                   # GitHub Actions CI/CD workflows
│   └── workflows/
│       ├── ci.yml             # Pull request and branch verification workflow
│       └── deploy.yml         # Main branch and manual workflow_dispatch deployment
├── .opencode/                 # OpenCode harness config, profiles, commands & reusable skills
│   ├── opencode.json          # Project configuration declaring harness rules
│   ├── README.md              # /review-loop usage, model policy & portability
│   ├── rules/
│   │   └── harness.md         # OpenCode delegation mechanics (subagent)
│   ├── agents/                # Worker profiles; review-fix-worker pins DeepSeek V4.1 Flash Free
│   ├── commands/              # Workflow commands (kickoff, wrapup, review-loop)
│   └── skills/
│       └── review-loop/
│           └── SKILL.md       # Model-independent main review + bounded DeepSeek fix loop
├── AGENTS.md                  # Shared developer and agent handbook
├── LICENSE                    # MIT License
├── README.md                  # Concise system overview, BYOD intro & subproject links
├── itineraries/               # Workspace itineraries directory (git-ignored custom routes)
│   ├── .gitignore             # Ignores *.json (user-saved routes are never committed)
│   └── .gitkeep               # Keeps the empty workspace directory in a fresh checkout
├── docs/
│   ├── README.md              # Documentation directory map & architectural taxonomy
│   ├── IDEAS.md               # Feature backlog and uncommitted ideas (incubator)
│   ├── projects/              # Major multi-session initiatives (with 3-tier planning & ADRs)
│   │   ├── route-scout-cloud/ # [ACTIVE PROJECT] Production Cloud Architecture, Auth, OpenRouter AI & AWS Deployment
│   │   │   ├── route_scout_cloud_architecture.md # Tier 1 Architectural Blueprint
│   │   │   ├── WORKING_MODEL.md   # Project planning model, vertical-slice protocol & ADR rules
│   │   │   ├── DECISIONS.md       # ADR Table of Contents & high-level decision index
│   │   │   ├── decisions/         # Standalone ADRs (see DECISIONS.md index)
│   │   │   └── plan/              # Rolling-wave planning directory
│   │   │       ├── active/        # Single active Work Package (Tier 3)
│   │   │       └── archive/       # Completed and retired Work Packages
│   │   └── android-route-client/  # [QUEUED PROJECT — Phase 2, blocked by cloud] Android Route Editing & Cloud Co-Pilot
│   │       ├── android_route_editing_and_cloud_client.md # Tier 1 Architectural Blueprint
│   │       ├── WORKING_MODEL.md   # Project working model, sequencing & dependency rules
│   │       ├── DECISIONS.md       # ADR Table of Contents & high-level decision index
│   │       ├── decisions/         # Standalone Architecture Decision Record (ADR) files
│   │       └── plan/              # Rolling-wave planning directory (queued)
│   │           ├── active/        # Single active Work Package (Tier 3)
│   │           └── archive/       # Completed and retired Work Packages
│   ├── reference/             # Living platform invariants & architectural rationales
│   │   ├── android_auto_multitasking_architecture.md # Coolwalk multitasking model, slot mechanics & design rationale
│   │   └── directory-layout.md # This repository layout map
│   ├── tasks/                 # Standalone tactical spike plans & feature experiments
│   │   └── carapp_notification_experiment_implementation_plan.md # Car App Library notification experiment plan
│   └── archive/               # Completed historical research & superseded specifications
│       ├── openrouter_provider_and_model_settings.md # Completed OpenRouter gateway, Bedrock retirement & settings task
│       └── route_builder_research_and_architecture.md # Technical specification & domain architecture
├── scripts/                   # Verification, deployment & environment scripts
│   ├── bootstrap_ci_oidc.sh   # Day-0 GitHub Actions OIDC provider & deployer role bootstrapper
│   ├── check_spend.sh         # Per-user spend ledger inspection & AWS billing/diagnostics CLI
│   ├── ci_check.sh            # Unified CI verification (route-builder, infra CDK, Android)
│   ├── deploy_cloud.sh        # Unified cloud deployment (CDK deploy, S3 sync, CloudFront invalidation, smoke check)
│   ├── run_dhu.sh             # Desktop Head Unit runner for Android Auto testing
│   └── setup_env.sh           # Environment setup & dependency validation
├── infra/                     # AWS CDK TypeScript infrastructure-as-code (BYOD AWS blueprint)
│   ├── README.md              # Deploy Your Own (AWS CDK) guide
│   ├── bin/
│   │   └── infra.ts           # CDK app entrypoint & stack instantiation (selected Region)
│   ├── lib/
│   │   └── roadtrip-cloud-stack.ts # CloudFront, S3, Fastify Lambda (LWA streaming), & SSM configuration
│   ├── test/
│   │   └── roadtrip-cloud-stack.test.ts # Vitest CDK infrastructure assertions
│   ├── cdk.json               # AWS CDK execution configuration
│   ├── package.json           # CDK dependencies & scripts (build, test, synth, deploy)
│   └── tsconfig.json          # Strict TypeScript configuration
├── route-builder/             # Full-Stack Web Studio
│   ├── AGENTS.md              # Route Builder subproject agent handbook & directory structure
│   ├── README.md              # User-facing web studio documentation & setup
│   ├── package.json           # Node scripts (dev, build, lint, test, test:frontend, test:backend, test:browser, spend)
│   ├── eslint.config.mjs      # ESLint architectural boundary rules (eslint-plugin-boundaries)
│   ├── vite.config.ts         # Vite configuration with /api reverse proxy to port 3001
│   ├── vitest.config.ts       # Vitest configuration with per-worker spend ledger isolation
│   ├── playwright.config.ts   # Fixture-backed Chromium header/account acceptance test configuration
│   ├── server/                # Fastify TypeScript backend
│   │   ├── tsconfig.json      # Backend editor TypeScript configuration (extends tsconfig.test.server.json)
│   │   ├── app.ts             # Fastify app factory with CORS, authGuard hook, spend metering, and routes
│   │   ├── index.ts           # Server entrypoint (listening on 0.0.0.0:3001)
│   │   ├── loadEnv.ts         # .env loader side-effect module via process.loadEnvFile
│   │   ├── hooks/             # Fastify preHandler hooks (authGuard.ts dual-mode OIDC + allowlist gate)
│   │   ├── routes/            # Fastify plugins (auth.ts, routing.ts, ai.ts, device.ts, itineraries.ts, scout.ts, settings.ts, spend.ts)
│   │   ├── services/          # Business logic (authService, routeService, geocodeService, routeCache, spendMath, spendLedger, spendLedgerService, spendInfraMeter, deviceService, userJsonStore, itineraryStorageService, userSettingsService)
│   │   │   ├── ai/            # Provider-neutral AI abstraction, shared tool helpers & alert copywriting (aiService, aiRegistry, promptBuilder, schemaParser, toolHelpers)
│   │   │   │   └── openrouter/# OpenRouter provider implementation (openrouterService, openrouterCatalog)
│   │   │   └── scout/         # Route Scout conversational co-pilot (scoutService, placeId, scoutTools)
│   │   │       └── tools/     # Grounding, suggestion & web discovery tool modules (corridorTools, geo, scheduleSimulator, suggestionTools, urlSafety, types)
│   │   ├── test-helpers/      # Vitest spend isolation setup & shared backend test fixtures (vitestSpendGlobalSetup, vitestSpendIsolation, spendTestFixtures)
│   │   └── types/             # Strict TypeScript interfaces (index, auth, routing, ai, scout, settings, spend — 0 any types)
│   ├── src/                   # React frontend
│   │   ├── App.tsx            # Main application layout, auth gate & state coordinator
│   │   ├── test-helpers/      # Shared UI test fixtures and mock harnesses (testHarness.tsx, spendFixtures.ts)
│   │   ├── integration-tests/ # Cross-component React workflow tests (mounted App state cascades)
│   │   ├── components/        # AppHeader, AccountMenu, AuthGateScreen, DayTabBar, RouteSelectorModal, SettingsModal, SpendDetailsModal, MapCanvas, TimelineSidebar, SearchBar, EditWaypointModal, ExportModal, RouteScoutDrawer, ScoutModelPicker, InlineEdit
│   │   ├── engine/            # cascade.ts (math cascade), googleMapsUrl.ts (chunking), export.ts (V2 JSON), itineraryParser.ts (multi-day import), sampleTrip.ts (in-code sample route factory)
│   │   ├── services/          # api.ts (HTTP client), aiQueue.ts (concurrency queue)
│   │   ├── utils/             # itinerarySession.ts (stable trip session identity), aiModels.ts (provider-grouped model sorting), spendFormat.ts (exact nanodollar spend formatting and recovery buffer helpers)
│   │   ├── constants/         # aiCopy.ts (provider-neutral AI-disabled UI copy)
│   │   └── types/             # Frontend data models (auth, routing, ai, scout, settings, spend)
│   └── e2e/                   # Playwright header/account/session checks (*.browser.ts). Vitest files live next to the modules they test.
└── android/                   # Optional Android Auto Co-Pilot native app (Gradle root)
    ├── README.md              # Android setup, DHU emulation & in-car controls
    ├── gradlew, gradlew.bat   # Gradle wrapper executables
    ├── gradle/                # Gradle wrapper config & artifacts
    ├── gradle.properties      # Gradle JVM & Android properties
    ├── settings.gradle.kts    # Multi-project Gradle settings
    ├── build.gradle.kts       # Root Gradle build configuration
    └── app/
        ├── build.gradle.kts   # App module dependencies & SDK config
        └── src/
            ├── test/              # JUnit & Robolectric unit tests (RouteRepositoryTest, RouteListScreenTest, ItineraryTest, WaypointRowModelTest)
            └── main/
                ├── AndroidManifest.xml
                ├── res/
                │   ├── layout/    # Dashboard (activity_main.xml, incl. collapsible read-only Itinerary card), route library bottom sheet (bottom_sheet_routes.xml, item_route_manage.xml), itinerary stop row (item_waypoint_row.xml)
                │   ├── drawable/  # Vector assets
                │   └── xml/
                │       └── automotive_app_desc.xml
                └── java/com/roadtrip/copilot/
                    ├── MainActivity.kt        # Phone dashboard, active route card, read-only itinerary progress list, route library sheet, SAF import & volume calibration
                    ├── CopilotService.kt      # Foreground service lifecycle, dynamic route loading & pace telemetry
                    ├── LocationTracker.kt     # Event-driven GPS, sequential progression & pace resolution
                    ├── AudioDuckEngine.kt     # Audio focus, stream routing & TTS manager
                    ├── NotificationEngine.kt  # Android Auto MessagingStyle heads-up cards
                    ├── NotificationReceiver.kt# Broadcast receiver for AA voice reply & dismiss
                    ├── car/                   # Android Auto In-Car UI (Android for Cars App Library)
                    │   ├── CopilotCarAppService.kt   # Automotive app service & host validator
                    │   ├── CopilotCarSession.kt      # Automotive session manager
                    │   ├── CopilotDashboardScreen.kt # PaneTemplate car dashboard with live telemetry
                    │   ├── WaypointListScreen.kt     # ListTemplate for chronological milestones
                    │   ├── RouteListScreen.kt        # Dynamic ListTemplate with 6-item pagination & distraction compliance
                    │   └── SettingsScreen.kt         # ListTemplate for audio ducking toggles & calibration
                    └── model/
                        ├── RouteRepository.kt # Singleton scanning storage & dynamic ingestion, StateFlow<List<RouteOption>>
                        ├── RouteOption.kt     # Unified route metadata class
                        ├── WaypointRowModel.kt# Pure presentation mapper for the phone itinerary list (passed/next/upcoming, arrive/stay/depart text)
                        ├── AssetProvider.kt   # Interface abstraction for pure JVM unit testing
                        └── ItineraryModels.kt # Itinerary data classes (V1 & V2 schemas), pace resolution
```
