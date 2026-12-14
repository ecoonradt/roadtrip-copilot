# Roadtrip Co-Pilot for Android Auto

A background audio guide and heads-up alert companion that runs alongside Google Maps in Android Auto during multi-stop road trips.

---

## The Road Trip Problem & In-Car Experience

When driving a multi-stop road trip with Android Auto:
* Google Maps handles turn-by-turn directions, but doesn't know your planned itinerary, scenic pull-offs, or scheduled stop times.
* Android Auto's dashboard only allows two active tiles (navigation on the left, media on the right). Running a dedicated third-party navigation app displaces your driving map or music. *(For a detailed breakdown of Android Auto's windowing model and slot constraints, see [docs/reference/android_auto_multitasking_architecture.md](docs/reference/android_auto_multitasking_architecture.md)).*

**Roadtrip Co-Pilot runs as an unobtrusive background service.** It monitors your GPS location against a pre-planned route and delivers timed audio and visual heads-up alerts without displacing Google Maps:

> **The In-Car Experience:**
> Imagine driving along a scenic mountain highway listening to music. Google Maps is handling navigation. Two miles before a scheduled scenic canyon overlook:
> 1. Your music smoothly dips in volume (audio ducking).
> 2. The car speakers announce: *"Approaching Canyon Vista Overlook in two miles. Parking is on the right; scheduled 20-minute photo stop."*
> 3. A brief heads-up notification card appears over Google Maps: `Canyon Vista Overlook — Stop 3 of 8 | On Schedule`.
> 4. Your music returns to full volume.

### Core In-Car Pillars
1. **Zero Screen Conflict:** Google Maps stays on your vehicle's touchscreen 100% of the time.
2. **Audio Ducking & Spoken Alerts:** Briefly lowers music to speak upcoming vista, itinerary, and waypoint details over car speakers.
3. **Android Auto Heads-Up Cards:** Posts high-priority notification cards over Google Maps for 5-7 seconds as you approach pull-offs.
4. **100% Offline Satellite Resilience:** Operates directly from your device's GNSS satellite receiver and a local JSON itinerary. No cellular signal is required in remote canyons, national parks, or mountain passes.
5. **Schedule & Pace Telemetry:** Dynamically calculates whether you are ahead of or behind your target schedule relative to planned stop arrival times.

---

## How It Works: The Two-Part Ecosystem

Roadtrip Co-Pilot consists of two coordinated tools:

```
+------------------------------------+          +------------------------------------+
|     Route Builder Web Studio       |          |        In-Car Android App          |
|            (Desktop)               |          |       (Phone / Android Auto)       |
|                                    |  Sync    |                                    |
| • Plot stops on interactive map    | -------> | • Runs in background behind Maps   |
| • Auto-calculate driving timelines | (ADB or  | • Ducks Spotify/podcasts for alerts|
| • Scout scenic spots with AI       |  QR Code)| • 100% offline GPS milestone alerts|
| • Generate concise TTS alert audio |          | • Live ahead/behind pace tracking  |
+------------------------------------+          +------------------------------------+
```

### Core Concepts & Terminology
* **Itinerary:** The complete road trip route file (`.json`) containing GPS coordinates, target arrival times, dwell durations, and audio announcement scripts.
* **Waypoints:** Scheduled milestones along your drive—scenic pull-offs, meals, fuel stops, lodging, or route-forcing anchors to keep you on scenic byways.
* **Trigger Radius:** The GPS geofence (between 0.3 and 6.0 miles) around a stop that fires the audio ducking and heads-up alert.
* **Pace Telemetry:** Real-time calculation comparing your current milestone progress against your planned arrival times.

---

## Android App: Setup & Quickstart

### Prerequisites

#### 1. Java Development Kit (JDK 17)
Ensure Java 17 is installed:

* **Linux (Ubuntu/Debian):**
  ```bash
  sudo apt update && sudo apt install -y openjdk-17-jdk
  ```
* **macOS (Homebrew):**
  ```bash
  brew install openjdk@17
  ```
* **Windows:**
  ```powershell
  winget install EclipseAdoptium.Temurin.17.JDK
  ```
  *(Or download from [Adoptium](https://adoptium.net/)).*

Verify installation:
```bash
java -version
javac -version
```

#### 2. Android SDK
Configure your Android SDK path in `local.properties`:

* **Linux:**
  ```properties
  sdk.dir=/home/<your-username>/Android/Sdk
  ```
* **macOS:**
  ```properties
  sdk.dir=/Users/<your-username>/Library/Android/sdk
  ```
* **Windows:**
  ```properties
  sdk.dir=C:\\Users\\<your-username>\\AppData\\Local\\Android\\Sdk
  ```

#### 3. Android Debug Bridge (ADB)
ADB is used to install APKs and push itineraries to your device:

* **Linux:** `sudo apt install adb` (or via SDK platform-tools)
* **macOS:** `brew install android-platform-tools`
* **Windows:** Install Android SDK Platform-Tools or Android Studio; ensure `adb.exe` is added to your PATH.

Verify phone connectivity:
```bash
adb devices
```
*(Ensure "USB Debugging" is enabled under Developer Options on your phone).*

### Building & Installing

Build and install the debug APK directly to your connected device:

```bash
# Compile debug APK
./gradlew assembleDebug

# Install to connected phone
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

### Desktop Head Unit (DHU) Emulation

Test the in-car Android Auto UI on your computer without being in a vehicle using Google's Desktop Head Unit emulator:

1. Connect your phone over ADB (`adb devices`) and start the Android Auto Head Unit Server (under Android Auto Developer Settings on your phone).
2. Run the launch helper:
   ```bash
   ./scripts/run_dhu.sh
   ```
3. A 1280x720 display will launch showing Android Auto. Open **Roadtrip Co-Pilot** from the automotive launcher to interact with the in-car UI.

### Required In-Car Device Settings

Android Auto blocks sideloaded apps by default. One-time setup:
1. In Android Auto settings on your phone, tap **Version** 10 times to unlock Developer Settings.
2. Open the three-dot menu -> **Developer Settings** -> check **"Unknown sources"**.
3. Under Android Auto **Notification Settings**: ensure **"Show message notifications"** and **"Show first line of conversations"** are toggled **ON**.

---

## Route Builder Web Studio

The repository includes a desktop-first web application in `route-builder/` for planning multi-stop road trips, computing real road driving times, cascading arrival/departure schedules, scouting hidden gems, generating AI co-pilot announcements, and syncing itineraries directly to your phone.

* **Interactive Map Canvas & Routing:** OpenStreetMap canvas powered by Leaflet and backend OSRM routing proxies with in-memory caching.
* **Timeline Cascade Engine:** Live schedule calculations with dwell time ripple, multi-state timezone boundary detection, and backward catch-up scheduling.
* **Route Scout AI Assistant & Grounding Tools:** Interactive sidebar co-pilot backed by a 7-tool discovery and domain grounding library (web search, SSRF-hardened page reader, Google Places API New entity resolution, OSRM highway corridor snapping, detour impact math, schedule cascade simulation, and corridor auditing) with 1-click **Add to Route**, **Update Stop**, and **Remove Stop** timeline integration.
* **AI Heads-Up Generation:** Instant generation of Android Auto heads-up cards and TTS scripts tailored to car audio constraints.
* **Multi-Leg Google Maps Export:** Generates route-shaping navigation links with automatic 9-stop leg chunking and QR codes to prevent unwanted highway rerouting.
* **1-Click Device Handoff:** Instant ADB push to phone storage, local Wi-Fi QR code download, or SAF file export.
* **Responsive Account & Session Controls:** Single-row header with an avatar account popover; slow session checks provide connection feedback and a timeout with Retry instead of an indefinite blank screen.

### Quickstart

```bash
cd route-builder
npm install
npm run dev
```
* **Frontend:** `http://localhost:5173`
* **Backend:** `http://localhost:3001`

> [!NOTE]
> **AI Configuration Note:**
> Route planning, road routing, timeline calculations, and device sync work 100% offline out-of-the-box. AI features (heads-up alert copywriting and the interactive Route Scout conversational assistant) use **OpenRouter** (providing unified streaming tool-calling access to frontier models across Google, Anthropic, OpenAI, xAI, DeepSeek, and Moonshot) configured via `OPENROUTER_API_KEY`.


For complete documentation on route authoring, AI model configuration, test suites, and phone handoff methods, see [route-builder/README.md](route-builder/README.md).

### Cloud Deployment & CI/CD (AWS CDK)

The Route Builder Web Studio can also be deployed to AWS as a serverless application using AWS CDK (`infra/`):
* **Architecture:** Amazon CloudFront distribution serving static React SPA assets from a private S3 bucket (`/*`) and routing API endpoints (`/api/*`) to a Fastify backend on AWS Lambda using AWS Lambda Web Adapter with native SSE response streaming, powered by OpenRouter (`google/gemini-4-hydrogen` & `anthropic/claude-haiku-5.5` defaults with runtime model selection and per-user Settings model curation), protected by stateless dual-mode Google OIDC authentication (`ALLOWED_EMAILS` allowlist + SSM Parameter Store `SecureString` secrets), with atomic user itinerary, settings, and spend ledger persistence in Amazon S3 (`users/{email}/itineraries/*.json`, `users/{email}/settings.json`, `users/{email}/spend.json`) and ETag concurrency safety.
* **Verification Pipeline:**
  ```bash
  ./scripts/ci_check.sh
  ```
  Runs the unified test suite: `route-builder` Vitest tests & build, `infra` CDK unit tests & CloudFormation synthesis, and Android unit tests.
* **Spend Inspection:**
  ```bash
  ./scripts/check_spend.sh --cloud   # or --local, --json, --aws-bill, --aws-metrics
  ```
  Inspects per-user AI, paid grounding tool, and AWS infrastructure raw list-rate totals from S3 (`users/{safeEmail}/spend.json`) or local dev storage, optionally alongside AWS Cost Explorer billing and CloudWatch/S3/ECR diagnostics. The Web Studio also surfaces read-only lifetime and Route Scout session spend (including a configurable display-only fee & overhead buffer) via **Account → Total Spend / Usage & Spend** and the Route Scout drawer footer.
* **On-Demand Cloud Deployment:**
  ```bash
  ./scripts/deploy_cloud.sh
  ```
  Deploys the CDK stack to the project's assigned AWS Region, syncs static assets to S3, invalidates the CloudFront cache, and verifies deployment via `/api/health` live HTTP smoke check.

---

## Android App Features & In-Car Controls

* **Android Auto Dashboard:** Native car display dashboard built with Android for Cars App Library (`androidx.car.app`), featuring a live telemetry pane, chronological milestones view, dynamic route switcher, and audio settings.
* **Dynamic Route Loading:** Import any custom itinerary from phone storage without rebuilding the APK. Routes authored and exported from the Route Builder web studio load directly on the device.
* **In-Car Route Switcher (`RouteListScreen`):** Conforms to Android Auto distraction guidelines by capping items at 6 per page with "Prev" and "Next" paging. Active routes display a `"✓ "` indicator.
* **Audio Channel Routing:** Toggle between the vehicle's **Media Channel** (standard stereo volume knob) and **Navigation Channel** (dedicated car navigation guidance stream).
* **Pause vs. Duck:** Cleanly pauses music during announcements by default, with an option for subtle -14 dB background ducking.
* **Continuous Volume Calibration:** Loops a 12-second speech sample to easily balance car stereo volume levels before driving.
* **Schedule Pace Telemetry:** Real-time calculation of schedule pace (ahead/behind target arrival time) in the persistent notification and in-car dashboard.

---

## Project Documentation & Architecture

* **[docs/README.md](docs/README.md):** Documentation directory map, active projects, and architectural taxonomy.
* **[AGENTS.md](AGENTS.md):** Complete developer handbook, foreground service lifecycle, audio focus routing, distraction rules, and up-to-date repository directory layout.
* **[route-builder/README.md](route-builder/README.md):** Web Studio guide, prerequisites, AI configuration, verification workflow, and test suites.
* **[docs/reference/android_auto_multitasking_architecture.md](docs/reference/android_auto_multitasking_architecture.md):** Android Auto Coolwalk multitasking model, screen slot mechanics, and background co-pilot design rationale.
* **[docs/IDEAS.md](docs/IDEAS.md):** Feature backlog and roadmap (multi-provider AI adapters, custom voice profiles, GPX import/export, weather radar).
* **[docs/archive/route_builder_research_and_architecture.md](docs/archive/route_builder_research_and_architecture.md):** Archived technical specification for timeline cascading, routing proxies, and schema contracts.
