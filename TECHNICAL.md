# TAB mobile app: technical description

This document explains how the Android app works inside:
- how GPS data is collected,
- what is stored and what is sent,
- how the route and statistics are calculated,
- how live sharing works,
- what happens when GPS or the network is lost,
- where to find each part in the code.

For setup, building and running, see [README.md](README.md).

## Contents

1. [Overview](#1-overview)
2. [Code layout: where to find what](#2-code-layout-where-to-find-what)
3. [Screens](#3-screens)
4. [Collecting GPS data](#4-collecting-gps-data)
5. [From a fix to the database](#5-from-a-fix-to-the-database)
6. [Turning raw fixes into a track](#6-turning-raw-fixes-into-a-track)
7. [Statistics](#7-statistics)
8. [GPS gaps: finding them and filling them](#8-gps-gaps-finding-them-and-filling-them)
9. [Drawing the map](#9-drawing-the-map)
10. [Live sharing](#10-live-sharing)
11. [Failure handling and edge cases](#11-failure-handling-and-edge-cases)
12. [Tuning constants](#12-tuning-constants)

## 1. Overview

TAB records a trip's GPS data on the phone and stores it locally, so that the route and statistics can be reviewed later. Statistics are distance, duration, average, moving average and maximum speed. Optionally, a trip can be shared live through the TAB backend (`tab_service`) with viewers in a browser (`tab_web`).

| Part | Technology |
| --- | --- |
| App | React Native 0.88 (New Architecture, Hermes), Expo SDK 58 development build, TypeScript, expo-router |
| Map | MapLibre React Native 11, OpenFreeMap vector tiles (Positron style) |
| Storage | SQLite (expo-sqlite), on the phone only |
| Positioning | Local native Expo module `modules/tab-gps` (Kotlin): Google fused location provider, GNSS satellite status, foreground service |
| Live sharing | SignalR client (`@microsoft/signalr`) over WebSockets to `tab_service` |
| Platform | Android only |

**Core principle: raw data is stored, everything else is derived.**
- Every GPS fix received during a recording is saved unchanged. Nothing is filtered before it is stored.
- When sharing is on, these raw samples are also exactly what is uploaded.
- The route, the distance and the speeds are recalculated from the raw samples whenever needed, by the code in `src/geo/`.
- The browser viewer contains a copy of the same code, so the phone and the browser derive the same route and numbers from the same data (see §2.3).

## 2. Code layout: where to find what

### 2.1 Directory structure

```
app/                              Screens (expo-router: the file path is the route)
  _layout.tsx                     Root: startup recovery, startup screen, theme, RecordingProvider,
                                  navigation stack
  (tabs)/_layout.tsx              Bottom tab bar: Map, Trips, Logs
  (tabs)/index.tsx                Map tab: live map, Record/Pause/Stop, live stats, share panel
  (tabs)/trips.tsx                Trips tab: list of saved trips
  (tabs)/logs.tsx                 Logs tab: raw GPS fixes as they arrive
  trip/[id].tsx                   Trip detail: speed-coloured route, legend, statistics

src/
  recording/RecordingContext.tsx  App-wide recording state: GPS listener, start/pause/stop, sample
                                  storage, live position, log buffer, share control
  recording/gapProcessing.ts      After-trip gap filling job (one at a time per trip)
  db/database.ts                  SQLite schema, migrations, write queue, all queries
  geo/track.ts                    Track filter: acceptance rules, Kalman filter, standing-still
                                  detection, backward smoothing
  geo/stats.ts                    Trip statistics (+ re-exports of track.ts), number formatting
  geo/gaps.ts                     Finding GPS gaps (also at the start/end of a trip), dotted lines
  geo/gapFill.ts                  Matching gaps to roads / rail lines from vector tiles
  geo/spline.ts                   Smooth curve through the track points (drawing only)
  geo/playback.ts                 Live playback: the car's pose between fixes, slightly in the past
  geo/speedColors.ts              Per-trip speed colour scale
  share/config.ts                 Backend URL and API key (from .env.local)
  share/api.ts                    REST calls: open / pause / close a session, leftover cleanup
  share/upload.ts                 Uploads outside a live share: whole trips, leftover samples
  share/ShareClient.ts            SignalR upload client: resume, batches, acknowledgements
  components/TripMap.tsx          The map component used by the Map tab and the trip detail
  components/StatTile.tsx         Small statistic tile
  components/HeaderTitle.tsx      Screen title with the app version beside it
  components/StartupScreen.tsx    Startup screen with the app version, continues the native splash
  theme.ts                        Colours, map style URL
  time.ts                         Date/time formatting, the same whatever the phone's locale
  version.ts                      App version (from the Expo config)

modules/tab-gps/                  Local native module (autolinked from ./modules)
  index.ts                        TypeScript API of the module
  android/build.gradle            Native dependencies (play-services-location 21.3.0)
  android/.../TabGpsModule.kt     Fused location updates, GNSS status, settings check
  android/.../RecordingService.kt Foreground service with the "recording" notification
  android/src/main/AndroidManifest.xml  Permissions and the service declaration

plugins/withAndroidCmakeVersion.js  Expo config plugin: pins CMake 3.31.6 (Windows long paths)
app.json                            App name, package (com.tab.mobile), permissions, plugins
app.config.js                       Extends app.json with the version and version code (README, Version)
```

### 2.2 Layers

```
 Screens (app/)                    Map tab · Trips · Logs · Trip detail
   │ useRecording()                    │ database queries        │ processJourneyGaps()
   ▼                                   ▼                         ▼
 RecordingContext ──────────────► database.ts ◄────────── gapProcessing.ts
   │ native events     │ notify()                                │
   ▼                   ▼                                         ▼
 modules/tab-gps     ShareClient ──SignalR──► tab_service      gapFill.ts ──HTTPS──► OpenFreeMap tiles
 (Kotlin)            share/api.ts ──REST───►                     │
                                                                 ▼
 geo/ (pure TypeScript, no React, no I/O except gapFill's tile download):
   track.ts → stats.ts, gaps.ts, spline.ts, playback.ts, speedColors.ts
```

- `src/geo/` holds pure functions and classes. It is used both by the screens (drawing) and by the database layer (statistics). Apart from the tile download in `gapFill.ts`, it does no I/O.
- `RecordingContext` is the only place that talks to the native GPS module during runtime. Screens read its state through the `useRecording()` hook.
- All database writes go through one serial queue in `database.ts` (§5.3).

### 2.3 Code shared with the browser viewer

`tab_web/src/geo/` contains copies of these files:

| File | Contains |
| --- | --- |
| `track.ts` | Kalman filter, standing-still detection, backward smoothing |
| `stats.ts` | Trip statistics |
| `gaps.ts` | Finding GPS gaps, dotted lines |
| `spline.ts` | Smooth route curve |
| `playback.ts` | Live playback: the moving car between fixes |
| `speedColors.ts` | Per-trip speed colour scale |

Each copy starts with a "COPY of … keep in sync" comment. Whenever one of these files changes here, copy it to the viewer as well. Otherwise the browser shows a different route or different numbers than the phone.

## 3. Screens

| Screen | File | What it shows and does |
| --- | --- | --- |
| **Map** (tab) | `app/(tabs)/index.tsx` | Heading-up map that follows the current position, with a recenter button (◎) after panning. Live route while recording (navy curve, plus dotted grey lines where there is no GPS). Speed, distance and time tiles. GPS status line ("GPS ±4 m" or "Wi-Fi/cell ±30 m", satellites used/in view, sample count). **Record**, or **Pause / Resume** and **Stop**; when idle also **Resume last trip** (§5.5). While recording: **Share live**, then **Send link** / **Stop sharing**, with the sharing status (the panel stays visible while a shared trip is paused). Without location permission, a "Grant permission" button replaces the map. |
| **Trips** (tab) | `app/(tabs)/trips.tsx` | Saved (finished or paused) trips, newest first, reloaded whenever the tab gets focus. Each row shows the date, duration, distance, average and max speed. Tap a trip to open it; hold it to upload it to the server (§10.6) or delete it. The trip that is paused in the running app must be stopped first. Dates are written like `2026 Dec 01, 07:30 PM` (`src/time.ts`), whatever the phone's locale is. |
| **Logs** (tab) | `app/(tabs)/logs.tsx` | The last 500 raw fixes, newest first. Columns: time, latitude, longitude, km/h, ±m, satellites used/in view, source (`gnss` = satellite fix, `net` = Wi-Fi/cell, shown in red) and sequence number (#) when recording. Rows worse than ±25 m are shaded: they are left out of the route. The header shows the location request settings. **Clear** empties the list. |
| **Trip detail** | `app/trip/[id].tsx` | The route coloured by speed relative to this trip, with a grey base line under it. Gaps filled along roads or rails are drawn dashed blue; unfilled gaps dotted grey. Start (green) and end (navy) markers. A speed legend showing this trip's km/h values. A gap status line. Start and end time. Statistic tiles: distance, duration, average, moving average, max speed, GPS samples. The recording's location source. Opening it starts gap filling if that is not done yet (§8.3). |

Navigation: `app/_layout.tsx` is a stack containing the tab group `(tabs)` and `trip/[id]`. After **Stop**, the app navigates to the new trip's detail page.

**Header.** Every screen's header uses `HeaderTitle` (set as `headerTitle` in both navigators): the screen's `title` with the app version right beside it. A long title is cut off, the version never is.

**Startup screen** (`src/components/StartupScreen.tsx`). The native splash is static and cannot show the version. It is therefore hidden as soon as a matching JS screen is laid out and its logo is loaded (or 1 s after that screen mounted, if the logo does not load). That screen has the same white background and centred logo, plus the version. It covers the app until it has been visible for 1.5 s and the startup recovery is done (§11.3). The status bar icons are dark on it, light afterwards.

## 4. Collecting GPS data

### 4.1 Native module (`modules/tab-gps`)

The JS API (`modules/tab-gps/index.ts`):

| Function / event | Purpose |
| --- | --- |
| `isLocationEnabled()` | Whether the system-wide location switch is on |
| `ensureLocationSettings(intervalMs)` | Checks the phone settings needed for the best positioning (GNSS plus Google Location Accuracy). If they're off, it shows Android's "turn on" dialog. Resolves `true` when they were already fine. |
| `startUpdates(intervalMs)` / `stopUpdates()` | Start / stop location updates and the GNSS status listener |
| `startForegroundService(title, body)` / `stopForegroundService()` | The recording notification (§4.3) |
| event `onLocation` | One `GpsFix` per location update |
| event `onGnssStatus` | Satellites used / in view, about once a second |

**Location request.** Google's `FusedLocationProviderClient`:

| Setting | Value | Why |
| --- | --- | --- |
| Priority | `PRIORITY_HIGH_ACCURACY` | GNSS whenever available |
| Interval / min interval | 1000 ms | One fix per second |
| Min update distance | 0 m | Fixes keep coming while standing still; this is what the standing-still detection uses |
| Max update delay | 0 | No batching: each fix is delivered immediately |
| `waitForAccurateLocation` | `true` | Don't start with a stale or very coarse fix |
| Granularity | `GRANULARITY_FINE` | Precise location |

With satellites in view, fused location delivers GNSS fixes. Without satellites (tunnel, underground, deep indoors) it falls back to Wi-Fi/cell positions and keeps delivering fixes, typically with an accuracy of tens to hundreds of metres.

**What a fix contains** (`GpsFix`):
- provider
- timestamp (ms)
- latitude, longitude
- accuracy (m)
- altitude
- speed (m/s): the GNSS **Doppler speed** when from satellites
- speed accuracy
- bearing (degrees from north), bearing accuracy
- satellites used / in view
- whether the fix is mocked (sent with the fix, but not stored)

**Satellite counts.** The latest `GnssStatus` is attached to every fix. Counts older than 5 s are reported as 0, because the GNSS engine stops reporting when it has nothing to say (for example underground). `fixSource()` in `RecordingContext` calls a fix `gnss` when at least 4 satellites were used, and `net` otherwise.

### 4.2 When GPS runs (`RecordingContext`)

- **Permission.** On start the app asks for `ACCESS_FINE_LOCATION`. If it is denied, the Map tab shows a "Grant permission" button instead of the map. Background location (`ACCESS_BACKGROUND_LOCATION`) is not requested; the foreground service (§4.3) is enough. Declared permissions: `ACCESS_COARSE_LOCATION`, `ACCESS_FINE_LOCATION` (`app.json`), and `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION`, `POST_NOTIFICATIONS` (the module's `AndroidManifest.xml`).
- **Starting.** Once permission is granted, `ensureLocationSettings` (it may show the settings dialog) and `startUpdates(1000)` are both called, without waiting for each other.
- **App in the foreground, not recording.** Updates run, so the map shows the current position.
- **App goes to the background, not recording.** Updates stop, to save battery.
- **App comes back to the foreground.** Updates restart, and the location switch is read again.
- **Recording.** Updates keep running in the background and with the screen locked. The foreground service keeps the process alive (§4.3).

### 4.3 Recording in the background (`RecordingService.kt`)

Android stops delivering location to background apps unless they run a foreground service of type `location`. `RecordingService` does no work itself; its job is to exist while recording:
- it shows the ongoing notification "TAB is recording your trip"; tapping it opens the app,
- this keeps the process in the foreground state, so the JS `onLocation` listener keeps receiving fixes.

Behaviour:
- **Start / stop.** The service is started by **Record** and **Resume**, and stopped by **Pause** and **Stop**. Its notification channel is "Trip recording" (low importance).
- **Notification permission.** On Android 13+ the app asks for `POST_NOTIFICATIONS` first. Without it, recording still works, but the notification is hidden.
- **Swiping the app away from recent apps.** `onTaskRemoved` stops the service. The JS code that stores samples is gone at that point, so recording ends. The trip is closed on the next launch (§11.3).
- **Restarts.** `START_NOT_STICKY`: Android does not restart the service by itself.

## 5. From a fix to the database

### 5.1 The path of one fix

`handleFix(fix)` in `RecordingContext` runs for every `onLocation` event:

```
GpsFix
 ├─ lastFix, location-enabled flag, bearing (only when moving ≥ 1 m/s)
 ├─ build a GpsSample (raw values + sequence and segment if recording)
 ├─ display filter (TrackFilter.push) → position for the map arrow       (§6.6)
 ├─ log entry → ring buffer of the last 500 fixes (Logs tab)
 └─ if recording:
     ├─ append to the in-memory sample list (samplesRef + React state)
     ├─ insertSample → SQLite (serial write queue)                        (§5.3)
     └─ ShareClient.notify() if sharing → upload                          (§10)
```

### 5.2 Which data points are stored and sent

- **Every fix received while recording is stored unchanged**, whatever its accuracy, including coarse Wi-Fi/cell fixes and fixes that the track filter later rejects. Filtering happens only when the track is derived (§6). This means:
  - the raw data can be re-analysed with better algorithms later. For example, stored trips were re-processed when the filter changed (§7.2);
  - the coarse fixes recorded underground are available for gap handling (§8).
- **Fixes received while not recording are not stored.** They only update the map arrow and the Logs tab.
- **Sequence numbers.** Each recorded sample gets a sequence number: 0, 1, 2, … per trip. `(journey_id, sequence)` is the primary key. The sequence is also the sample's identity in sharing (acknowledgements, de-duplication).
- **Segment.** The part of the trip: 0 at first, one more after each resume (§5.5). Pauses are derived from it alone, so the phone and the browser agree on them.
- **Timestamp.** The fix's own time (`Location.time`, UTC), not the time it arrived in JS.
- **Sent when sharing:** exactly the stored raw samples (§10.3), in the same form, without the journey id.

### 5.3 Database (`src/db/database.ts`)

SQLite file `tab.db` in WAL mode, with foreign keys on. Tables:

| Table | Content |
| --- | --- |
| `journeys` | One row per trip: `started_at_utc`, `ended_at_utc` (NULL while recording), stored statistics (`distance_m`, `duration_s`, `avg_speed_mps`, `moving_avg_speed_mps`, `max_speed_mps`), `stats_version`, `gaps_checked`, `end_reason` (`stopped`, `paused`, `interrupted`), `location_source` (the request settings, e.g. `fused high-accuracy 1000ms`), `name` (shown instead of the date when set; the app cannot set it yet) |
| `gps_samples` | Raw samples: `journey_id`, `sequence`, `segment`, `timestamp_utc`, latitude, longitude, `speed_mps`, `accuracy_m`, `altitude_m`, `heading`, `provider`, `satellites_used`, `satellites_in_view`, `speed_accuracy_mps`, `bearing_accuracy_deg` |
| `gap_fills` | Gap paths found after a trip: `journey_id`, `from_sequence`, `to_sequence`, `path` (JSON `[lon, lat][]`), `length_m`, `tunnel`, `mode` (`road` / `rail`) |
| `share_sessions` | The trip's session on the server: `session_id`, `journey_id`, `owner_token`, `viewer_url`, `last_acked_sequence`, `status` (`open` / `closing` / `closed`), `upload_pending`, `created_at_utc`. One per trip; trips shared several times by older versions have more, and the newest is used |

**Migrations.** The schema version is kept in `PRAGMA user_version`, currently 7. `migrate()` applies the missing steps in order:

| Version | Change |
| --- | --- |
| v2 | Fix source and quality columns |
| v3 | `gap_fills` table and `gaps_checked` |
| v4 | `stats_version` |
| v5 | `share_sessions` table |
| v6 | `gap_fills.mode`, and resets `gaps_checked` so every trip is checked again with the new gap logic |
| v7 | `gps_samples.segment`, `journeys.end_reason`, `share_sessions.upload_pending` |

**Write queue.** `enqueueWrite()` chains every write onto one promise, so writes never overlap and always run in order. In particular, `finishJourney` runs only after the last `insertSample` of the trip has been written.

**Deleting a trip.** Its samples, gap fills and share rows go too (`ON DELETE CASCADE`). A link that still works is closed.

### 5.4 Start and stop of a recording

**Record** (`start()`):
1. Request the notification permission (Android 13+).
2. Create the journey row.
3. Reset the sequence and the sample buffer.
4. Start the foreground service.
5. In the background, close the share links of older trips that can no longer be resumed, and upload their leftover samples (§11.3).

**Stop** (`stop()`):
1. End sharing, if active. This waits up to 3 s for the last samples to upload.
2. Stop the foreground service.
3. If no sample was recorded, delete the journey; the screen shows "Nothing recorded".
4. Otherwise `finishJourney`: set `ended_at_utc` to the time Stop was pressed, and store the statistics. A paused trip is already finished; only its `end_reason` changes (§5.5).
5. Start `processJourneyGaps` in the background (§8.3) and, once the share is closed, upload any leftover samples (§10.5). The trip detail screen opens straight away.

### 5.5 Pause and resume

**Pause** (`pause()`): samples are no longer stored, GPS follows the rules for not recording (§4.2) and the foreground service stops. The trip is saved as a finished one at once, with `end_reason = paused` and its last sample's time as the end, so closing the app or an empty battery loses nothing.

**Resume** (`resume()`): continues the paused trip, or the newest finished one (`getLastJourney`), without any limit on time or distance. `reopenJourney` clears `ended_at_utc`, `end_reason` and `gaps_checked` and returns all samples. New samples get the next sequence and the next segment.

- **Stop while paused** only changes `end_reason` to `stopped`.
- **Record** asks first whether to resume if the newest trip was `paused` or `interrupted` (cut off, §11.3). Otherwise it starts a new trip; **Resume last trip** below it is always available.
- **Statistics** leave pauses out: no time, no distance and no moving time between two segments (§7.1).
- **Drawing** treats the jump like any GPS gap (§8): along a road or rail line if one fits, otherwise a dotted line, however long.
- **Gap filling** that was running when the trip was resumed is discarded (`saveGapFills` compares `ended_at_utc`).

## 6. Turning raw fixes into a track

The code is in `src/geo/track.ts`. `processTrack(samples)` turns the raw samples into a list of `TrackPoint`s, each with:
- the filtered position,
- the speed,
- the distance added by this point (`segmentMeters`),
- a `stationary` flag.

The same `TrackFilter` class is used for stored trips, the live route, the map arrow and the browser viewer.

### 6.1 Acceptance rules

A raw sample is skipped (it stays in the database and in the log) when:

| Rule | Threshold | Why |
| --- | --- | --- |
| Accuracy worse than | 25 m | Wi-Fi/cell fixes are too coarse for a route. They are used for gaps instead (§8). |
| Implied speed from the previous accepted fix above | 470 km/h | A glitch jumping hundreds of metres in a second. 470 km/h is roughly the top speed of the fastest production cars, so no real trip is cut. Not checked across a pause (a new segment), where the trip may go on anywhere. |
| Timestamp not after the previous accepted fix | dt ≤ 0 | Duplicate or out-of-order fix |
| Speed outside 0…470 km/h | (the speed only) | The position is still used; the speed counts as missing. |

### 6.2 Kalman filter (constant velocity)

**State.** Positions are converted to metres in a local flat projection around the trip's first accepted fix. The state per axis (east, north) is position and velocity. Both axes get the same model and measurement accuracies, so they share one 2×2 covariance matrix.

**Predict.** Over the time `dt` since the previous accepted fix, assuming constant velocity plus random acceleration σₐ:
- σₐ = 3 m/s² while moving, roughly a car's acceleration and braking;
- σₐ = 0.3 m/s² while standing still.

**Update with the position.** The measurement variance is accuracy². A ±4 m fix counts much more than a ±20 m fix.

**Update with the Doppler velocity**, when the fix has a speed:
- With speed ≥ 0.5 m/s and a bearing, the measurement is (speed·sin bearing, speed·cos bearing). Its variance is speedAccuracy² + (speed·bearingAccuracy)². When the fix doesn't report them, 1 m/s and 30° are assumed.
- With speed < 0.5 m/s, the bearing is meaningless, so the measurement is "velocity ≈ 0". Its variance is speedAccuracy² + speed².

Using velocity measurements is what keeps the filtered line from lagging behind a fast car, and from cutting corners.

**Restart.** When more than 5 s passed since the previous accepted fix (a tunnel, for example), or the fix starts a new segment (resumed after a pause), the filter starts again at the new fix instead of extrapolating the old velocity across the gap. The smoothing pass (§6.4) treats each restart as a new stretch.

### 6.3 Standing-still detection

The speed in a GNSS fix is measured from the Doppler shift of the satellite signals, not from consecutive positions. While standing still it stays at 0.1–0.3 m/s (0.3–1 km/h), even when the positions jump around by several metres. The filter uses this to detect stops:

| Transition | Condition |
| --- | --- |
| moving → **standing still** | speed < 0.5 m/s (1.8 km/h) on **3 fixes in a row** |
| moving → standing still, fixes without a speed | all fixes stay within 1.5 × max(accuracy, 5 m) of each other for **5 s** |
| standing still → **moving** | speed ≥ 1 m/s (3.6 km/h) on **2 fixes in a row**, or ≥ 2.5 m/s (9 km/h) **once** |
| standing still → moving, fallback | a fix is more than max(2 × accuracy, 15 m) away from the held position on **2 fixes in a row** |
| first fix of a trip or after a restart | standing still if its speed is < 0.5 m/s |

While standing still:
- the velocity is fixed at 0, with a "zero velocity" measurement of ±0.05 m/s;
- the position is held. New fixes count 25 times less than usual (their accuracy is multiplied by 5), so the parked position slowly averages out instead of wandering;
- `segmentMeters` is 0, so no distance is added;
- the point keeps the held position, so the drawn line collapses into a single point instead of a zigzag.

On moving again, the position and velocity uncertainty are widened, so the filter follows the new fixes immediately.

With ±4 m jitter, the tests measured 0 m of added distance over 120 s and a held point that moved by 3 cm. A start at walking speed is detected within about 2 fixes.

### 6.4 Backward smoothing (Rauch–Tung–Striebel)

`processTrack(samples)` smooths by default. The filter keeps each step's predicted and filtered state and covariance. A backward pass then corrects every point with the information from the fixes after it:

```
C_k  = P_k|k · Fᵀ · (P_k+1|k)⁻¹
x_k  = x_k|k + C_k · (x_k+1 (smoothed) − x_k+1|k)
```

This removes most of the remaining wobble and the filter's lag. On a simulated roundabout with ±3 m noise, the root-mean-square deviation from the true path was:
- 3.15 m for the raw fixes,
- 1.17 m after the forward filter,
- 0.73 m after smoothing.

Afterwards, `segmentMeters` is recalculated from the smoothed positions. Speeds are recalculated too, for points without a Doppler speed.

During a live recording, the whole trip is re-processed whenever a sample arrives, so the recent past keeps being refined.

### 6.5 Speed of a point

| Situation | Speed used |
| --- | --- |
| Standing still | 0 |
| The fix has a valid Doppler speed | That speed |
| Otherwise | The magnitude of the filter's (smoothed) velocity |

### 6.6 Position of the map arrow

While recording, the arrow is placed by the live playback (§9.3): it moves along the drawn route, about 2.25 s behind the newest fix.

When there is no track to play back, `RecordingContext`'s own `TrackFilter` places it. This covers the map before recording, before the first accurate fix, and a GPS gap in progress. That filter runs forward only, on **every** fix, recording or not:
- If the fix is accepted, the arrow shows the filtered position. While standing still, the previous position object is kept, so React does not re-render and the camera does not move at all.
- If the fix is rejected (coarse Wi-Fi/cell), the arrow shows the raw fix with its large accuracy circle.

The arrow's direction is the bearing of the last fix with a speed of at least 1 m/s. It is kept while standing still, because the bearing is meaningless at low speed.

## 7. Statistics

### 7.1 Formulas (`computeStats` in `src/geo/stats.ts`)

| Value | Definition |
| --- | --- |
| Distance | Sum of `segmentMeters` of the smoothed track. A gap that was filled (§8) counts with the path's length instead of the straight line. A stretch without GPS at the start or end counts with its filled path, or its straight line when not filled (only if it passed the edge-gap test, §8.1). Nothing is added between two segments (a pause). |
| Duration | The length of every part (segment) added up, so pauses are left out. The last part runs to the end time: the moment **Stop** was pressed, or the last sample for a paused or recovered trip. |
| Average speed | Distance / duration (stops included) |
| Moving average | Distance / moving time. A step between two points counts as moving if the point's speed is ≥ 1 km/h, or the distance covered over the step implies ≥ 1 km/h. The second condition matters after a long gap, where the speed at its end can be zero. Edge gaps count as moving time. |
| Max speed | Highest point speed whose reported speed accuracy is at most 3 m/s (or not reported) |

During recording, `liveStats` is recalculated on every sample and feeds the Distance tile. The Speed tile shows the latest raw fix's speed.

### 7.2 Recalculating stored trips

The stored statistics carry `stats_version`. When the formulas or the filter change, `STATS_VERSION` in `stats.ts` is increased (currently 3). On the next start, `refreshOutdatedStats()` recalculates every stored trip from its raw samples and gap fills. This is possible because raw samples are never altered.

## 8. GPS gaps: finding them and filling them

### 8.1 Finding gaps (`src/geo/gaps.ts`)

**Gaps between two accepted fixes.** Two consecutive accepted points are a gap when they are at least **8 s** and **120 m** apart.

**Edge gaps.** These are the stretches before the first accepted fix and after the last one, for example when recording starts in the metro.
- **Anchor.** The edge gap starts (or ends) at an anchor, estimated from the coarse fixes (accuracy ≤ 1000 m) at that edge:
  - position: the accuracy-weighted mean of the coarse fixes within **15 s** of the edge;
  - uncertainty σ: the best accuracy among them;
  - key: the anchor uses the first (or last) coarse sample's sequence number.
- **When it counts.** An edge gap only counts when it is at least 8 s long and at least max(120 m, 2 × the sum of its ends' σ) long. This way, waiting on a platform before the train leaves does not invent distance.
- **No accurate fix at all** (a whole metro ride): there is one edge gap, from the first coarse position to the last.

Each gap records:
- its two ends,
- the raw samples inside it,
- whether it is an edge gap,
- how far from a road or rail line each end may be snapped:
  - 40 m for an end at an accurate fix,
  - clamp(σ, 40 m, 300 m) for an end at an anchor.

**Dotted approximate line.** `approximatePath` builds the dotted line for unmatched gaps. It is a line through the coarse fixes with accuracy ≤ 300 m, smoothed by a simple filter (random walk at 20 m/s, weighted by accuracy), so single bad cell fixes do not dominate.

`liveCoarseLines` builds the same kind of dotted lines during recording, for:
- the stretch before the first accurate fix,
- the gaps so far,
- a gap still in progress.

### 8.2 Filling gaps along roads and rail lines (`src/geo/gapFill.ts`)

This runs on the phone and needs no server of its own. It only downloads the same vector tiles the map uses.

1. **Tiles.** Download the zoom-14 OpenFreeMap tiles in a strip around the gap's straight line. The tile URL comes from the TileJSON at `https://tiles.openfreemap.org/planet`. A gap needing more than 60 tiles is skipped. Each tile is downloaded once per gap and decoded with `@mapbox/vector-tile` and `pbf`.
2. **Networks.** From the `transportation` layer, two graphs are built:
   - **road**: classes motorway, trunk, primary, secondary, tertiary, minor and service. One-way roads are directed.
   - **rail**: classes `rail` and `transit` (metro, light rail, tram).
   Each line also carries the tile's tunnel flag (`brunnel = tunnel`).
3. **Graph.** Vertices closer than 0.1 m are merged; vertices repeat across tile borders. Loose line ends are joined to a line within 8 m, because tile clipping leaves small breaks. A 50 m grid speeds up nearest-segment search.
4. **Snapping.** Each gap end is snapped onto the nearest segment within its snap distance (§8.1). For rail this is at least 150 m, because station exits can be far from the track.
5. **Shortest path.** Dijkstra with a binary heap. The tunnel length along the path is recorded too.
6. **Corridor.** The search starts with a 400 m strip. If that finds no connection (or nothing to snap to), it is retried with a strip of max(400 m, 15% of the gap length), because long tunnels can curve far from the straight line. A path that was found but fails step 7 is not retried.
7. **Plausibility.** A path is accepted only if all of these hold:
   - it is at most max(2.5 × the straight line, the straight line + 500 m) long,
   - it implies no more than 470 km/h over the gap's duration,
   - at least 70% of the gap's coarse fixes (accuracy ≤ 1000 m) lie within max(1.5 × their accuracy, 150 m) of it.
8. **Road or rail.** Both networks are tried. If both give a plausible path, and at least half of the fixes inside the gap saw no satellites at all (underground), the path with the larger tunnel share wins. That is usually the metro line rather than the street above it. Otherwise the road wins.

Accepted paths are stored in `gap_fills`, used for the distance (§7.1) and drawn dashed. Gaps without an accepted path are drawn as a dotted grey line through the coarse fixes.

### 8.3 When gap filling runs (`src/recording/gapProcessing.ts`)

`processJourneyGaps(journeyId)` runs in the background right after **Stop**, and whenever a trip detail screen is opened.
- **One run per trip at a time.** Running jobs are shared through a map keyed by the journey.
- **Already checked trips** (`gaps_checked = 1`) only return the stored fills.
- **Otherwise:**
  1. find the gaps,
  2. try to fill each one,
  3. recalculate the statistics with the fills,
  4. save everything in one transaction, and set `gaps_checked = 1`.
- **If a tile download fails** (offline), the job returns `null` and leaves `gaps_checked = 0`. The trip shows "GPS gaps not checked yet (no internet)", and the check runs again the next time the trip is opened.

## 9. Drawing the map

The code is in `src/components/TripMap.tsx`. The same component works in two modes:

| | Live mode (Map tab, `position` given) | Review mode (trip detail, `colorBySpeed`) |
| --- | --- | --- |
| Route | Navy curve of the recorded track | Speed-coloured curve over a grey base line |
| Gaps | Dotted grey through coarse fixes (`liveCoarseLines`) | Filled: dashed blue along the road or rail path. Unfilled: dotted grey through the coarse fixes. |
| Camera | Follows the position, heading-up | Fitted to the whole trip, including gap paths |
| Markers | Position arrow and accuracy circle | Start (green) and end (navy). At the coarse anchor if the trip started or ended without GPS. |

### 9.1 Smooth curve (`src/geo/spline.ts`)

The track is split at gaps. Each continuous piece is drawn as a **centripetal Catmull-Rom spline** (α = 0.5). This curve passes through every point and, unlike the standard variant, never overshoots or loops between unevenly spaced points.
- **Merging.** Points closer than 0.5 m are merged first; this collapses standing-still points into one.
- **Where points are added.** Intermediate points are added only on segments longer than 3 m where the line turns by more than 8° at either end: every 5 m, at most 8 per segment. Straight stretches add nothing, which keeps the map data small.
- **Index.** `smoothLine` returns, for each input point, its index in the curve. This lets the speed-coloured runs, and the web viewer's timeline, cut the curve exactly at a track point.

The curve is for drawing only; distances use the smoothed track points (§6.4).

### 9.2 Speed colours (`src/geo/speedColors.ts`)

The colour scale is relative to the trip itself, so slow and fast stretches stand out on both city and motorway trips:

| Speed | Colour |
| --- | --- |
| 0 | red |
| ½ × moving average | yellow |
| moving average | green |
| halfway to max | light blue |
| max | deep blue |

Colours blend linearly between these stops, using a MapLibre `interpolate` expression on each feature's `kmh` property.

The route is drawn as runs of consecutive segments in the same 1/40 speed bucket, not one feature per GPS sample. MapLibre drops sub-pixel features when zoomed out, which used to make a route made of tiny segments disappear. The grey base line under the whole trip keeps the route visible at every zoom level. All review sources use `tolerance = 0` (no simplification).

### 9.3 Live playback: following camera, arrow and route end (`src/geo/playback.ts`)

Fixes arrive about once a second. Moving the arrow to each new fix makes it stop and go. Drawing the line to each new fix also makes the line run ahead of the arrow. So while recording, the live map **plays the track back slightly in the past**: the newest fix is always about 2.25 s ahead of what is shown. The next fix is therefore already known, and the arrow can move continuously along the route.

- **The playback clock** (`PlaybackClock`) is a track time that advances with the wall clock, aiming to stay `PLAYBACK_DELAY_MS` = 1500 ms behind the newest track point. That is one fix interval plus 0.5 s for fixes that arrive late.
  - The offset between track time and wall clock is averaged over the last ~5 fixes (weight 0.2 per fix). One early or late fix therefore barely moves it.
  - The clock runs at most 10% faster or slower to correct its error (100% per 4 s of error). Arrival jitter therefore cannot make the arrow speed up and slow down.
  - It never passes the newest point. When fixes stop (a GPS gap), the arrow waits at the last point.
  - When it is more than 5 s off (first fix, the end of a gap, a big change in the offset), it jumps.
- **The pose** (`poseAt`) is a point on the drawn spline, at a distance along the line computed in two steps:
  1. Between two fixes, the distance follows a monotone cubic (Hermite) curve whose slopes are the speeds at the two fixes. The speed changes smoothly across a fix instead of jumping, and never goes backwards.
  2. That distance is averaged over the last 1.5 s of track time (triangular weights, 9 samples). Every fix carries a little along-track noise, so passing each fix exactly on time would change the speed at every fix. The average spreads that out, while the arrow stays exactly on the line. Only the past is used, so new fixes never change it. The cost is 0.75 s of extra delay, so the total is about 2.25 s.

  Across a GPS gap the arrow stays at the last fix before it.
- **Forward filter only.** The live map uses `processTrack(samples, { smooth: false })`. The backward smoother would shift the last points by up to ~0.5 m on each new fix, under the moving arrow. The trip detail screen and the statistics still use the smoothed track.
- **Calm bearing.** The map is heading-up, so any wobble in the bearing rotates the whole map around the arrow. A 2° wobble moves the edge of the screen by about 17 px, at every zoom level. The shown bearing is therefore:
  - taken from the route itself: the direction from the arrow to the point 2 s (at least 5 m) further along the line. The noisy per-fix GPS headings are only used before there is any course. Below 3 m ahead (standing still) the bearing is kept;
  - turned towards that course smoothly, with a time constant of 0.7 s (`BearingSmoother`);
  - **only turned when the course differs by more than a dead band that depends on the zoom**: 2° at zoom 16 and closer, rising linearly to 10° at zoom 12 and further out. Once turning, it keeps turning until within 0.5°. Zoomed out, small wiggles never rotate the map, while real turns still do.

  In a simulation (±2° heading noise, ±3 m position noise, ±300 ms arrival jitter at 22 m/s), the results were:
  - the speed on screen stays within 21.1–23.6 m/s;
  - on a straight road the map turns 0.28°/s at zoom 16, and not at all at zoom 12;
  - a 90° turn is followed about 1.5 s after it ends.
- **One pose for everything.** Every animation frame (`LiveRoute` in `TripMap.tsx`, its own component so only it re-renders):
  - the camera is moved to the pose with `jumpTo` (centre and bearing), so the centred arrow is the pose;
  - the line is drawn exactly up to the pose. `routeUpTo` gives the passed part, re-sent only when the arrow passes a fix. The pose's short `head` (the curve from the last passed fix to the arrow) is updated every frame. The line therefore never runs ahead of the arrow and appears to be drawn by it.
  - While standing still the pose does not change, and nothing is sent.
- **When playback is off.** It is not used when there are no track points (not recording, or before the first accurate fix). It is also off while the newest sample is more than 3 s newer than the last track point (a GPS gap in progress, shown with the coarse fix). The camera then glides to each new position in 900 ms, and the whole route is drawn.
- **The arrow while following** is a plain view fixed at the centre of the map, with an accuracy circle sized from the current zoom: metres per pixel = 40 075 016.686 × cos(latitude) / (512 × 2^zoom). While not following, it is a regular map marker at the pose.
- **Gestures** are read from the touches on the map's container (`onTouchStart` / `Move` / `End`), not from the map's region events. The playback moves the camera every frame, and the map reports those moves much like the user's. The rules:
  - while a finger is down, the camera is not moved;
  - one finger moving more than 12 px is a pan: it stops following and shows the recenter button ◎;
  - anything else (tap, pinch, double-tap zoom) keeps following and recenters when the fingers are lifted.
- **Map style.** OpenFreeMap Positron (`https://tiles.openfreemap.org/styles/positron`, light and low-detail). The compass, the MapLibre logo and tilt gestures are off in both modes; rotation gestures are off in live mode only, where the app controls the rotation.

## 10. Live sharing

### 10.1 Configuration

`src/share/config.ts` reads `EXPO_PUBLIC_TAB_API_URL` (default `https://tab.aabder.xyz`) and `EXPO_PUBLIC_TAB_API_KEY` from `.env.local`. Expo copies these values into the code when the app is bundled, so Metro must be restarted after changing them, and a release build contains them. Without an API key, **Share live** shows an error.

### 10.2 Starting a share

**One session per trip.** Session id, owner token and viewer token are made on the phone (`ensureShareSession`, 256-bit random tokens from `expo-crypto`) and stay with the trip. Sharing, pausing, resuming and uploading it all reach the same session, so the admin dashboard shows one journey, and the link never changes.

**Share live** is only available while recording. `startSharing()`:
1. Get or make the session, and mark it `open` locally.
2. `PUT /api/sessions/{id}` with header `X-Api-Key` and body `{ ownerToken, viewerToken, clientTripId, startedAtUtc, locationSource, open: true }`. The server creates the session, or opens it again, and returns the link and the highest sequence it has.
3. If recording was paused or stopped while the request was in flight, the session is closed again.
4. A `ShareClient` is created and started.

Resuming a trip whose session is still `open` locally does the same inside `ShareClient`, so it also works offline: the `PUT` is repeated until it succeeds.

Requests that change one session's state run one after another (`inOrder`), so stopping and re-sharing quickly can't overtake each other.

**Send link** opens the Android share sheet with "Follow my trip live: `<viewerUrl>`".

### 10.3 Upload protocol (`src/share/ShareClient.ts`)

The client connects to the SignalR hub `${TAB_API_URL}/hubs/trip`:
- **Transport.** WebSockets only, with no negotiate request, so a single upgraded HTTPS request goes through the proxy.
- **Authentication.** The owner token is passed as a method argument, never in the URL, so it doesn't appear in proxy logs.

```
Phone                                         tab_service
  ── start connection ─────────────────────────►
  ── Resume(sessionId, ownerToken) ────────────►   checks token, session open
  ◄──────────────────── highest stored sequence ──  e.g. -1 for a new share
  ── PublishSamples(id, token, [≤200 samples]) ►   validates, stores new ones (duplicates
  ◄─────────────────── highest sequence stored ───  ignored), forwards new ones to viewers
  ── PublishSamples(...) …                          (repeated while samples are pending)
```

- **Source of truth.** The server's acknowledged sequence (`acked`) decides what is still pending. Every recorded sample with `sequence > acked` is pending.
- **What is sent.** All samples of the trip, from sequence 0. Viewers see the whole trip even when sharing started mid-way. The samples are raw, not filtered (§5.2).
- **Flush.** `notify()` is called for every new sample and starts a flush unless one is running. A flush sends batches of up to 200 pending samples, oldest first, until nothing is pending. Samples recorded meanwhile are included.
- **After each batch:**
  - the new `acked` value is saved to `share_sessions.last_acked_sequence`, for information and the next resume;
  - the status shown on the Map tab is updated: Live, plus "N samples waiting" when more than one is pending.
- **Server side.** The server de-duplicates by sequence, and acknowledges a whole batch even if it drops invalid samples, so the phone never retries them forever. Re-sending is therefore always safe.

### 10.4 Stopping a share

| Trigger | What happens |
| --- | --- |
| **Stop sharing** (recording continues) | Reason `revoked`: stop the client, then close the session on the server. The link stops working at once. |
| **Stop** recording | Reason `ended`: first wait up to **3 s** for pending samples to upload (`drain`), then stop the client and close the session. |
| **Pause** | Wait up to 3 s for pending samples, stop the client, then `POST /api/sessions/{id}/pause`. The session stays open. |
| The session expired or was deleted on the server (`session-closed`, `unauthorized`) | Opened again with `PUT`, under the same link; missing samples are sent again. |
| Server refuses the `PUT` (400, 401, 409) | The client stops, the share is cleared on the Map tab, and the local status becomes `closed`. |

Closing (`closeAndRecord` in `src/share/api.ts`):
1. Mark the session `closing` locally.
2. Send `POST /api/sessions/{id}/close` with `Authorization: Bearer <ownerToken>` and the reason. A `401` counts as already closed.
3. On success, mark it `closed`.
4. On failure (offline), it stays `closing` and is retried at the next app start (§11.3).

The close request runs in the background, so **Stop** never waits for the network apart from the 3 s drain.

### 10.5 Samples left over

When a trip ends (reason `ended`) with unconfirmed samples, `upload_pending` is set. `uploadPendingSamples` (`src/share/upload.ts`) later sends everything after the server's last sequence with `POST /api/sessions/{id}/samples`, which also accepts closed sessions. The link stays closed. Not done after **Stop sharing**, which is deliberate.

### 10.6 Uploading a whole trip

**Upload to server** (hold a trip on the Trips tab) runs `uploadTrip`: `PUT` with `open: false`, then all samples in batches of 500. This also repairs trips with samples missing in the middle. A session that did not exist is created closed (`uploaded`), so only the admin dashboard shows it. Trips whose last sample is older than 60 days (the server's retention) are refused before anything is sent.

## 11. Failure handling and edge cases

### 11.1 Losing GPS

| Situation | Behaviour |
| --- | --- |
| **Tunnel or underground mid-trip** | Fused location keeps delivering Wi-Fi/cell fixes, typically at ±50–1500 m. They are stored and logged, but rejected by the track filter (> 25 m). The live map draws a dotted grey line through them from the last accurate point. When GNSS returns after more than 5 s, the filter restarts at the first good fix. After the trip, the gap is matched to a road or the metro line (§8). |
| **Recording starts underground** | No accurate fix yet. The arrow shows the coarse fix with its large circle, and the live map draws a dotted line through the coarse fixes. After the trip, the start becomes an edge gap from the coarse anchor to the first accurate fix, matched to the metro line or road and counted in the distance (§8.1). |
| **Recording ends underground** | Mirror image: a trailing edge gap from the last accurate fix to the coarse anchor at the end |
| **No accurate fix at all during the trip** | One gap from the first coarse position to the last, if it passes the edge-gap test; otherwise the trip has no route |
| **No fix at all** (location off, deep indoors) | Nothing is recorded. Stopping a trip without samples deletes it and shows "Nothing recorded". |
| **System location switch turned off** | The status line says "Location is turned off in system settings". The flag is read again when the app comes to the foreground, and set to on again as soon as a fix arrives. |
| **Google Location Accuracy / Wi-Fi scanning off** | `ensureLocationSettings` shows Android's dialog. Without these settings the fallback to Wi-Fi/cell fixes underground does not work. |
| **GPS glitch** (a jump of hundreds of metres) | Rejected by the 470 km/h rule (§6.1) |
| **Jitter while standing still** | Absorbed by the standing-still detection (§6.3): no zigzag, no distance |
| **Duplicate or out-of-order timestamps** | Skipped by the filter (dt ≤ 0); still stored raw |

### 11.2 Losing the network

| What needs the network | Without it |
| --- | --- |
| **Recording** | Not affected. Everything is stored locally. |
| **Map tiles** | Areas not cached by MapLibre show no background map. The route, arrow and recording are not affected. |
| **Gap filling** | Postponed: the trip shows "GPS gaps not checked yet (no internet)", and the check is retried when the trip is opened again (§8.3). |
| **Starting a share** | The request fails after a 10 s timeout, and the error is shown. Recording continues. |
| **An active share** | Samples keep being stored locally and pile up as pending ("N samples waiting"). After reconnecting, the backlog is uploaded (see below), also while the screen is locked. Viewers stop receiving new samples meanwhile, then get the whole backlog at once. |
| **Closing a share** | Retried at the next app start (§10.4) |

**Reconnection of an active share.** React Native stops all JavaScript timers while the screen is locked or the app is in the background. SignalR's automatic reconnect waits on such a timer, so it would only reconnect once the app is opened again. `ShareClient` therefore manages the connection itself, without depending on timers:
1. **Every GPS fix checks the connection** (`notify` → `tick`) by comparing times. Coming back to the foreground does the same, and so does a 2 s timer while the app is in the foreground.
2. **Connection lost.** The status shows "Offline, reconnecting…" and a new connection is made after 1, 2, 4, 8, 16, then 30 s, for as long as the trip is shared.
3. **Dead connection.** If connecting, `Resume` or a batch gets no answer for **20 s**, the connection is abandoned and replaced. Late answers from it are ignored.
4. **Reconnected.** `Resume` returns the highest sequence the server has stored, which becomes the new `acked`. Everything after it is uploaded in batches of 200, then normal streaming continues. Duplicates are ignored, so nothing is lost and nothing is stored twice.
5. **Network still down when Stop is pressed.** The 3 s drain gives up, the rest is uploaded later (§10.5), and the close request is retried at the next start.

### 11.3 App lifecycle

| Situation | Behaviour |
| --- | --- |
| **Screen locked / app in the background while recording** | Recording continues: the foreground service keeps the process alive. Each sample is stored as it arrives. |
| **Battery optimisation** (e.g. Samsung) | It may still kill or throttle the app on long trips. Set TAB's battery usage to *Unrestricted*. |
| **App swiped away, force-stopped, crashed, or the phone switched off while recording** | Samples up to that moment are already in SQLite. At the next start, `recoverUnfinishedJourneys()` finishes every journey with `ended_at_utc IS NULL` as `interrupted`, using its last sample's time as the end and computing the statistics. Journeys without samples are deleted, and so are paused trips without samples. The newest one can be resumed (§5.5). Gap filling for them runs when they are opened. |
| **A share left open by a crash** | At start, after recovery, `closeLeftoverShareSessions()` closes every share not confirmed closed, except that of a paused or interrupted newest trip: it may be resumed, so its link is kept (an interrupted one is shown as paused) until it is resumed, a new trip is started, or the server expires it after 12 h without uploads. An `open` share is closed as `ended`, a `closing` one as `revoked`. This runs in the background and needs the network; it is retried on later starts until it succeeds. |
| **Samples left over when a shared trip ended** | Uploaded over HTTP (§10.5): after the trip, at every start, and whenever the app comes back to the front |
| **Startup order** (`app/_layout.tsx`) | The app mounts only when `recoverUnfinishedJourneys()` and `refreshOutdatedStats()` have finished (or failed), so the trip list is always consistent. It mounts underneath the startup screen (§3), without waiting for that screen's minimum time. |
| **App update with schema changes** | `migrate()` upgrades the database in place (§5.3). Stored statistics are recalculated if their version is outdated (§7.2). |

### 11.4 Performance notes

- **Per-sample work.** While recording, each new sample re-runs the track filter, smoothing, gap search and curve over the whole trip. All are linear in the number of samples; an hour has 3600.
- **Playback.** While recording and moving, the live map runs a `requestAnimationFrame` loop. Each frame computes one pose (a binary search and a short walk along the curve), sends one camera `jumpTo`, and updates a GeoJSON line of a few points. The full route is only re-sent when the arrow passes a fix. Only the small `LiveRoute` component re-renders, and nothing happens while standing still (§9.3).
- **Satellite status.** Re-renders from satellite updates are skipped when the counts did not change.

## 12. Tuning constants

| Constant | Value | File |
| --- | --- | --- |
| Startup screen: minimum time / native splash fade / logo timeout | 1.5 s / 0.2 s / 1 s | `StartupScreen.tsx` |
| Location interval | 1000 ms | `RecordingContext.tsx` (`GPS_INTERVAL_MS`) |
| GNSS fix: satellites used | ≥ 4 | `RecordingContext.tsx` |
| Satellite status max age | 5 s | `TabGpsModule.kt` |
| Log buffer | 500 entries | `RecordingContext.tsx` |
| Max accuracy for the track | 25 m | `track.ts` |
| Max plausible speed | 470 km/h | `track.ts` |
| Process noise (moving / standing still) | 3 / 0.3 m/s² | `track.ts` |
| Filter restart after a pause of | 5 s | `track.ts` |
| Standing still: stop | < 0.5 m/s on 3 fixes | `track.ts` |
| Standing still: go | ≥ 1 m/s on 2 fixes, or ≥ 2.5 m/s once, or away > max(2·acc, 15 m) twice | `track.ts` |
| Moving threshold (moving average) | 1 km/h | `stats.ts` |
| Max speed accuracy for max speed | 3 m/s | `stats.ts` |
| Gap: min duration / length | 8 s / 120 m | `gaps.ts` |
| Edge anchor window / max accuracy | 15 s / 1000 m | `gaps.ts` |
| Dotted line: max fix accuracy | 300 m | `gaps.ts` |
| Snap distance: accurate end / anchor / rail minimum | 40 m / clamp(σ, 40, 300) m / 150 m | `gaps.ts`, `gapFill.ts` |
| Corridor: narrow / wide | 400 m / max(400 m, 15% of the gap length) | `gapFill.ts` |
| Max tiles per gap | 60 | `gapFill.ts` |
| Detour limit | max(2.5×, +500 m) | `gapFill.ts` |
| Coarse fix agreement | 70% within max(1.5·acc, 150 m) | `gapFill.ts` |
| Underground (prefer tunnel path) | ≥ 50% of the gap's fixes with 0 satellites in view | `gapFill.ts` |
| Spline: turn / min segment / step / max steps | 8° / 3 m / 5 m / 8 | `spline.ts` |
| Live playback delay | clock 1.5 s behind the newest fix, plus 0.75 s from speed smoothing | `playback.ts` |
| Playback clock | offset averaged over ~5 fixes; rate ±10% (100% per 4 s of error); jumps when > 5 s off | `playback.ts` |
| Playback speed smoothing | Hermite distance between fixes, averaged over the last 1.5 s | `playback.ts` |
| Bearing smoothing | course 2 s / ≥ 5 m ahead on the route; time constant 0.7 s; dead band 2° (zoom ≥ 16) to 10° (zoom ≤ 12) | `playback.ts` |
| Playback off (GPS gap in progress) | newest sample > 3 s after the last track point | `TripMap.tsx` |
| Camera glide without playback | 900 ms | `TripMap.tsx` |
| Pan threshold | 12 px, one finger | `TripMap.tsx` |
| Share batch size | 200 samples | `ShareClient.ts` |
| Share reconnect delays | 1, 2, 4, 8, 16, then 30 s, checked on every fix and every 2 s in the foreground | `ShareClient.ts` |
| Share connection considered dead | no answer for 20 s | `ShareClient.ts` |
| Upload batch size | 500 samples | `share/upload.ts` |
| Share drain on Stop or Pause | 3 s | `RecordingContext.tsx` |
| Share REST timeout | 10 s | `share/api.ts` |
| Statistics version | 3 | `stats.ts` |
| Database schema version | 7 | `database.ts` |
