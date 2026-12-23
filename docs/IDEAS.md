# Feature Ideas & Roadmap Backlog

This document captures architectural concepts, feature proposals, and community ideas for **Roadtrip Co-Pilot**.

---

## 1. Vehicle & In-Car Telemetry (Low Priority Backlog)

### OBD-II Bluetooth Integration
* **Concept:** Read real-time vehicle speed, fuel level, and compass heading directly from a standard Bluetooth OBD-II dongle (ELM327 protocol).
* **Benefits:** Refines ahead/behind schedule pace telemetry and enables dead-reckoning during GPS dropouts in highway tunnels or deep mountain canyons.
* **Status:** Exploratory / Low Priority.

---

## 2. Cartography & Route Planning (Low Priority Backlog)

* **GPX / KML Track Import & Export:**
  * Allow importing existing `.gpx` tracks from AllTrails, Gaia GPS, OnX Offroad, or Garmin.
  * Export itinerary waypoints and polylines as `.gpx` for handheld GPS devices.
* **Elevation Profiles & Mountain Pass Telemetry:**
  * Display elevation gradient charts along the drive timeline.
  * Trigger warnings for steep descents, switchbacks, or high-altitude passes.
* **Live Weather & Road Condition Overlays:**
  * Fetch NOAA weather radar and alert data along the planned route.
  * Warn the driver of imminent precipitation, snow on high passes, or high wind warnings for scenic pull-offs.
* **EV Charging & Fuel Stop Optimizer:**
  * Integrate with Open Charge Map or NREL data to automatically suggest charging/fuel stops within comfortable vehicle range.
