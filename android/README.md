# Roadtrip Co-Pilot: Android Auto Companion (`android/`)

An optional native Android background audio guide and heads-up alert companion that runs alongside Google Maps in Android Auto during multi-stop road trips.

For the background on why this app runs as a foreground service with heads-up notifications rather than displacing Google Maps on Android Auto's split-screen dashboard, see [docs/reference/android_auto_multitasking_architecture.md](../docs/reference/android_auto_multitasking_architecture.md).

---

## Core Capabilities

* **Zero Screen Conflict:** Google Maps stays on your car display while GPS-triggered `MessagingStyle` heads-up cards appear briefly as you approach stops.
* **Audio Pause / Ducking & TTS:** Cleanly pauses music (Spotify, YouTube Music, podcasts) on the navigation guidance channel during spoken alerts by default, with an option for `-14 dB` background ducking.
* **100% Offline Drive Loop:** Runs purely off GNSS satellites and local JSON itineraries with zero network calls during drives.
* **Schedule & Pace Telemetry:** Tracks ahead/behind schedule deltas relative to planned waypoint milestones in the persistent notification and car dashboard.
* **Dynamic Route Loading & Switcher:** Import itineraries exported from Route Builder via ADB push, local Wi-Fi QR code, or SAF file picker without rebuilding the APK. In-car `RouteListScreen` caps items at 6 per page for Android Auto distraction compliance.
* **Audio Controls & Calibration:** Toggle between Media and Navigation audio channels and loop a 12-second calibration sample before driving.

---

## Prerequisites

### 1. Java Development Kit (JDK 17)
* **Linux (Ubuntu/Debian):** `sudo apt update && sudo apt install -y openjdk-17-jdk`
* **macOS (Homebrew):** `brew install openjdk@17`
* **Windows:** `winget install EclipseAdoptium.Temurin.17.JDK`

Verify with `java -version` and `javac -version`.

### 2. Android SDK
Configure your Android SDK path in `android/local.properties` (or run `../scripts/setup_env.sh` on Linux):

* **Linux:** `sdk.dir=/home/<your-username>/Android/Sdk`
* **macOS:** `sdk.dir=/Users/<your-username>/Library/Android/sdk`
* **Windows:** `sdk.dir=C:\\Users\\<your-username>\\AppData\\Local\\Android\\Sdk`

### 3. Android Debug Bridge (ADB)
* **Linux:** `sudo apt install adb` (or SDK `platform-tools`)
* **macOS:** `brew install android-platform-tools`
* **Windows:** Install Android SDK Platform-Tools or Android Studio and add `adb.exe` to `PATH`.

Enable **USB Debugging** in Developer Options on your phone and verify with `adb devices`.

---

## Build, Test & Install

Run Gradle commands from the `android/` directory:

```bash
cd android

# Run unit & Robolectric tests
./gradlew testDebugUnitTest

# Build debug APK
./gradlew assembleDebug

# Install to connected phone
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

### Live Logcat Debugging
```bash
adb logcat -s CopilotService:V AudioDuckEngine:V LocationTracker:V NotificationEngine:V RouteRepository:V
```

### Desktop Head Unit (DHU) Emulation
1. Connect your phone over ADB (`adb devices`) and start the **Head Unit Server** from Android Auto Developer Settings on your phone.
2. From the repo root, run:
   ```bash
   ./scripts/run_dhu.sh
   ```
3. Open **Roadtrip Co-Pilot** from the emulated Android Auto launcher.

---

## Required In-Car Device Settings

Android Auto blocks sideloaded apps by default. One-time phone setup:
1. Open Android Auto settings and tap **Version** 10 times to unlock Developer Settings.
2. Open the three-dot menu → **Developer Settings** → enable **Unknown sources**.
3. Under Android Auto **Notification Settings**, ensure **Show message notifications** and **Show first line of conversations** are **ON**.
