# Android Route Client: Working Model & Execution Protocol

> [!IMPORTANT]
> **Project Status: QUEUED (Phase 2 — Awaiting Kickoff)**  
> This project defines the Android on-the-fly route editing engine and cloud co-pilot client.  
> **Sequencing Rule:** Phase 1 ([`docs/projects/route-scout-cloud/`](../route-scout-cloud/WORKING_MODEL.md)) is complete under the open-source Bring-Your-Own-Deploy model. The Fastify AWS backend, S3 endpoints, and Google OIDC auth required by Tier 2 (Cloud Sync & Mobile Route Scout) are deployed and verified, so this project is no longer blocked by cloud dependencies — it awaits author kickoff.
>
> **Mandatory Pre-Kickoff Working Model Alignment (STOP BEFORE STARTING):**  
> Our multi-agent orchestration, delegation, and review practices evolved during Phase 1. **Before authoring `plan/ROADMAP.md`, creating `WP-01`, or modifying any Android code for this project, the agent MUST stop and collaborate with the user to review and finalize this `WORKING_MODEL.md`** based on lessons learned from Phase 1. Do not automatically copy or assume the Phase 1 working model without explicit user sign-off.
>
> Tier 1 (offline Kotlin cascade and Google Maps URL generator) does not require cloud endpoints. Execution begins only after the author kicks off the project and aligns on the first thin vertical slice.

---

## 1. Project Mission & Two-Tier Architecture

This project evolves the **Roadtrip Co-Pilot Android App (`android/app/`)** from a read-only itinerary player into an interactive co-pilot supporting:
* **Tier 1 (100% Offline & Free Forever):** Skipping/deleting stops, dwell time adjustments, local schedule cascade recalculations, and dynamic Google Maps URL generation on-device. Operates strictly under **Rule 1** (zero cloud dependencies in the drive loop).
* **Tier 2 (Online Only & Authenticated/Metered):** 2-way S3 cloud itinerary synchronization and conversational Route Scout chat in a native modal bottom sheet.

---

## 2. The 3-Tier Rolling Wave Planning Model

When Phase 2 execution begins, work will follow the standard 3-tier structure:

```mermaid
flowchart TD
    Cloud["Phase 1: Route Scout Cloud Backend\n(docs/projects/route-scout-cloud/)\n[COMPLETE — BYOD]"]
    
    subgraph Phase2["Phase 2: Android Route Client (docs/projects/android-route-client/) [QUEUED]"]
        Tier1["Tier 1: Architectural North Star\n(docs/projects/android-route-client/android_route_editing_and_cloud_client.md)\n• 2-tier offline vs online model, Credential Manager, bottom sheet UX\n• Stable reference specification"]
        
        Tier2["Tier 2: The Phase Roadmap\n(docs/projects/android-route-client/plan/ROADMAP.md)\n• Milestone 1: Offline Editing (Tier 1)\n• Milestone 2: Cloud Sync & Route Scout (Tier 2)\n• Authored upon Phase 2 kickoff"]
        
        Tier3["Tier 3: Active Work Package\n(docs/projects/android-route-client/plan/active/WP-XX-*.md)\n• Single active tactical task (e.g. WP-01-offline-cascade-engine.md)\n• File touchpoints, tests, handoff log"]
    end

    Cloud -->|Provides Tier 2 Cloud Endpoints| Phase2
```

### Tier 1: The Architectural North Star
* **Location:** [`android_route_editing_and_cloud_client.md`](android_route_editing_and_cloud_client.md)
* **Role:** Architectural specification for offline cascade, hot-reloading `CopilotService`, Credential Manager auth, and bottom sheet UI.

### Tier 2: The Phase Roadmap
* **Location:** `docs/projects/android-route-client/plan/ROADMAP.md` *(to be authored upon Phase 2 kickoff)*
* **Role:** Defines exit criteria for Milestone 1 (Offline Editing) and Milestone 2 (Cloud Sync & Route Scout).

### Tier 3: The Active Work Package
* **Location:** `docs/projects/android-route-client/plan/active/WP-XX-<title>.md` *(single active package when in flight)*
* **Role:** Tactical step-by-step checklist, non-goals, affected Kotlin files, Robolectric/JUnit test requirements, and session handoff log.

---

## 3. Architecture Decision Records (ADRs)

All architectural decisions made during the Android client project are indexed in [`DECISIONS.md`](DECISIONS.md) and stored in [`decisions/`](decisions/).

The project has three foundational decisions pre-recorded:
* [`ADR-0001`](decisions/0001-two-tier-offline-core-vs-metered-cloud.md): Two-Tier Architecture (Offline Core vs. Metered Cloud).
* [`ADR-0002`](decisions/0002-native-android-credential-manager.md): Native Android Credential Manager for Google OIDC Token Exchange.
* [`ADR-0003`](decisions/0003-phone-screen-only-editing-ux.md): Phone-Screen-Only Route Editing & Scout UX (enforcing Android Auto distraction compliance).

---

## 4. Author-Controlled Vertical-Slice Execution

As with the cloud project, execution in Phase 2 follows the **author-controlled vertical-slice model** and **Pre-PR Quality Checklist** defined in [`route-scout-cloud/WORKING_MODEL.md`](../route-scout-cloud/WORKING_MODEL.md#4-author-controlled-vertical-slice-execution--pre-pr-quality-protocol):
* **Upfront Design & Slice Briefs:** Align on Kotlin interfaces, coroutine dispatcher & cancellation invariants, XML/Compose UI bounds, and failure behavior before editing multi-file slices.
* **Direct Execution (Opt-In Orchestration):** Implement vertical slices directly in the developer's chosen model by default (porting math engines like `OfflineCascadeEngine.kt` / `GoogleMapsUrlGenerator.kt`, ViewBindings, and Robolectric/JUnit unhappy-path tests end-to-end), using native or harness orchestration only when explicitly chosen.
* **Verification:** Personally audit the full `git diff` against Android Auto distraction compliance (Rule 6), 100% offline drive-loop isolation (Rule 1), and run `cd android && ./gradlew testDebugUnitTest` (plus `./scripts/ci_check.sh`) before handing off diffs.

---

## 5. Non-Negotiable Android In-Car Rules
1. **Rule 1 (100% Offline Drive Loop):** Under no circumstances may `CopilotService`, `LocationTracker`, `AudioDuckEngine`, or `NotificationEngine` depend on network calls or wait for cloud responses.
2. **Rule 6 (Android Auto Distraction Constraints):** In-car displays must never render conversational chat inputs or complex editing canvases. All edits take place on the phone and reflect passively on the car display.
