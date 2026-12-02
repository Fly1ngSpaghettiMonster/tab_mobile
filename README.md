# TAB – trip tracker (Android)

TAB records GPS data while you drive. It saves every trip on the phone, so you can review the route and statistics (distance, duration, average / moving-average / max speed) later.

Built with React Native, Expo (development build), TypeScript, MapLibre, and expo-sqlite.

How it works inside (GPS collection, storage, track algorithms, gap filling, live sharing, failure handling, code layout): see [TECHNICAL.md](TECHNICAL.md).

## Location data

Positions come from **Google's fused location provider** at high-accuracy priority, through the local native module in `modules/tab-gps`. It is set to deliver a fix every second, with no batching, and to wait for an accurate first fix.
With a satellite signal the fixes come from GNSS. Without one, for example in tunnels or underground, fused falls back to Wi-Fi/cell positions instead of stopping.
For that fallback to work, the phone's *Google Location Accuracy* and *Wi-Fi scanning* settings must be on; the app asks Android to show the "turn on" dialog when they are off.
The GNSS satellite status is tracked alongside, so every sample stores the satellites used/in view, plus accuracy, speed accuracy and bearing accuracy. In the Logs tab, `gnss` means a satellite fix and `net` a Wi-Fi/cell fix.

While a trip is recording, a foreground service (`RecordingService`) shows a notification and keeps the app running. This way recording continues in the background and with the screen locked.
The app asks for precise location and, on Android 13+, for notifications (without that, recording still works but the notification is hidden). It does not need background-location permission.
Swiping the app away from the recent apps list ends the recording. The trip is closed from its saved samples on the next launch, and can be resumed.
On some phones (e.g. Samsung), set the app's battery usage to *Unrestricted* for long trips.

Distance, the drawn route and the map arrow come from a filtered track (`src/geo/track.ts`):
- fixes worse than 25 m and implausible jumps are dropped (anything implying more than 470 km/h, roughly the top speed of the fastest production cars),
- a Kalman filter tracks position and velocity. It weighs each fix by its accuracy and also uses the fix's Doppler speed and bearing,
- **standing still** is detected from the Doppler speed. GNSS measures it from the frequency shift of the satellite signals, so it stays near 0 even while positions jump by several metres. Below 1.8 km/h on 3 fixes in a row the position is held, nothing is drawn and no distance is added. At 3.6 km/h on 2 fixes, or 9 km/h once, the track moves again. For fixes without a speed, "standing still" means staying within the fixes' accuracy for 5 s, and "moving again" means getting clearly away from the held position,
- after a trip, a backward pass (Rauch–Tung–Striebel smoother) refines every point using the fixes after it as well.

The route is drawn as a smooth curve through the filtered points (centripetal Catmull-Rom spline, `src/geo/spline.ts`), which does not overshoot between them.
While recording, the live map plays the track back about 2 s behind the newest fix (`src/geo/playback.ts`). The next fix is then already known, so the arrow moves continuously and at an even speed along the route instead of stopping at every fix. The map turns smoothly with the road and ignores small wiggles in the direction, more so when zoomed out. The line is drawn exactly up to the arrow and never runs ahead of it. The arrow stays at the centre of the view while the map moves underneath.
The raw samples stay unchanged in the database.

### Speed colours

The trip map colours the route relative to the trip's own speeds, so slow and fast stretches stand out on both motorway and city trips (`src/geo/speedColors.ts`):

| Speed | Colour |
| --- | --- |
| 0 | red |
| ½ × moving average | yellow |
| moving average | green |
| halfway to max | light blue |
| max | deep blue |

Colours blend linearly between these stops. The moving average leaves out stops, so waiting at lights does not drag the green point down. The legend under the map shows the trip's actual values.

### Filling GPS gaps along roads and rail lines

Stretches without accurate fixes (at least 8 s and 120 m) are found in `src/geo/gaps.ts`. They include stretches **at the start or end of a trip**, e.g. when recording starts in the metro. Such an edge stretch begins at the position estimated from the first coarse Wi-Fi/cell fixes. It only counts when it is clearly longer than that position's uncertainty, so waiting on a platform does not invent distance.
While recording, these stretches are drawn as a dotted grey line through the coarse fixes.

After a trip, the gaps are matched to the road and rail network, so a tunnel is drawn through the tunnel and not straight through the mountain (`src/geo/gapFill.ts`). This runs on the phone and needs no server:
1. Download the OpenFreeMap vector tiles (zoom 14, the same tiles the map shows) in a strip along the gap. Their `transportation` layer contains roads (with one-way flags), railways and metro lines, each with a tunnel marker.
2. Take the shortest path between the positions on either side of the gap, once on the road network and once on the rail network. If a narrow 400 m strip has no connection, retry with a strip of 15% of the gap length.
3. Accept a path only if it is plausible:
   - not much longer than the straight line,
   - possible in the time the gap lasted,
   - matching most of the coarse Wi-Fi/cell fixes recorded inside the gap.

   If both a road and a rail path fit and the phone saw no satellites during the gap (underground), the path that runs more in a tunnel wins. This is usually the metro line rather than the street above it. Otherwise the road wins.

Accepted paths are stored in `gap_fills`, used for the trip's distance and drawn dashed on the trip map. Gaps without a match are drawn as a dotted grey line through the coarse fixes.
If the phone is offline when a trip ends, the check runs again when the trip is opened.

## Live sharing

While recording, **Share live** on the Map tab creates a private link on the TAB backend (`tab_service`, at `https://tab.aabder.xyz`). **Send link** opens the Android share sheet. From then on, the trip's raw GPS samples are uploaded over SignalR, including the ones recorded before sharing started. Viewers see the same raw data the phone stores; nothing is filtered on upload.

- If the network drops, the upload catches up after reconnecting (the server reports how far it got, and duplicates are ignored). This also works with the screen locked.
- **Stop sharing** makes the link stop working immediately. Recording continues. Sharing the same trip again uses the same session, and the **same link works again**.
- **Pause** keeps the link alive; viewers see that the trip is paused. Resuming the trip, also after the app was closed, goes on under the same link.
- Stopping the recording ends the share. Samples that are still unsent are uploaded in the background, or the next time the app is opened.
- **Upload to server** (hold a trip on the Trips tab) sends a whole saved trip. The server skips what it already has. A trip that was never shared appears in the admin dashboard only. The server refuses samples older than 60 days.

The backend address and API key come from `.env.local` (gitignored). Restart Metro after changing it:

```
EXPO_PUBLIC_TAB_API_URL=https://tab.aabder.xyz
EXPO_PUBLIC_TAB_API_KEY=<TAB_API_KEY from the server's .env>
```

## Screens

| Tab | What it does |
| --- | --- |
| **Map** | Heading-up map following your position, **Record / Pause / Resume / Stop**, current speed, distance, elapsed time (pauses left out), GPS accuracy and satellites. **Resume last trip** continues the newest trip, however it ended and wherever you are |
| **Trips** | Saved trips. Tap one for its details (route coloured by speed relative to that trip, stats); hold it to upload or delete it |
| **Logs** | Raw GPS fixes as they arrive: position, speed, accuracy, satellites used/in view and provider. Rows shaded red are too inaccurate (> 25 m) and are left out of the route and statistics |

The app version is shown on the startup screen and beside the title of every screen.

## Development environment (Windows)

1. **Node.js 22 LTS** (≥ 22.13, required by Expo CLI).
2. **JDK 17** (Microsoft OpenJDK 17 or Eclipse Temurin 17). Set `JAVA_HOME` to it and put `%JAVA_HOME%\bin` first in `PATH`.
3. **Android Studio**. In SDK Manager, install:
   - an Android SDK Platform (latest stable + API 35)
   - SDK Build-Tools, Platform-Tools, Command-line Tools
   - NDK (Side by side), CMake, Google USB Driver
4. Set `ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk` and add `%ANDROID_HOME%\platform-tools` to `PATH`.
5. Enable Windows long paths (`HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled = 1`).
   The app build uses CMake 3.31.6, pinned by `plugins/withAndroidCmakeVersion.js`, because the default CMake 3.22.1 ships a ninja that fails on paths longer than 260 characters. Gradle downloads it automatically.
6. On the phone, turn on Developer options and USB debugging. Connect it and check that `adb devices` lists it.

## Run

```bash
npm install
npm run android      # builds the dev client and installs it on the connected phone
```

After the first native build, a JS-only change only needs `npx expo start`. The installed TAB dev client reconnects to it.
Rebuild with `npm run android` whenever you add a native dependency or change `app.json` or `app.config.js`.

To test away from the PC, install a standalone release build. It has the JS bundle inside, so it doesn't need Metro:

```bash
npx expo run:android --variant release
```

## Version

`app.config.js` adds the version to `app.json`:

| | Release build | Local build |
| --- | --- | --- |
| Version (`versionName`) | `TAB_VERSION`, e.g. `2026.12.01-35122` | `dev` |
| `versionCode` | `TAB_VERSION_CODE`, e.g. `109158322` | that of the newest release tag in git, or 1 |

A version is the UTC date and the number of 2-second ticks since UTC midnight (0-43199). The `versionCode` is the number of whole UTC days since 2020-01-01, times 43200, plus the tick, so it always increases.
Local builds reuse the newest release's code, because Android refuses to install a lower one over it.
Fetch tags first (`git fetch --tags`) if releases were made on another computer.

Versioned release APKs are made with `release-apk.sh` in the parent workspace folder (outside this repository). It takes the next version from `version.sh mobile` (which needs a clean working tree and fetches tags), builds the APK as below, tags the commit with the version, pushes the tag, and copies the APK to `releases/tab-<version>.apk`. It does not install it.

`expo run:android` reuses an existing `android/` folder, including its old version. To apply a new version by hand, run prebuild first, with the variables set for both commands:

```bash
export TAB_VERSION=2026.12.01-35122 TAB_VERSION_CODE=109158322
npx expo prebuild -p android --no-install --no-clean
cd android && NODE_ENV=production ./gradlew assembleRelease     # app/build/outputs/apk/release/app-release.apk
```

Without `--no-clean`, prebuild deletes and recreates `android/`, including earlier build output.

## Project layout

```
app/                      expo-router screens (tabs: Map, Trips, Logs; trip/[id] detail)
src/db/database.ts        SQLite schema and queries (journeys, gps_samples, gap_fills, share_sessions)
modules/tab-gps/          native module: fused location, satellite status, recording foreground service
src/recording/            recording state shared across tabs
src/share/                live sharing: backend REST calls and the SignalR upload client
src/geo/track.ts          track filter: Kalman filter, standing-still detection, smoothing
src/geo/stats.ts          distance and speed statistics
src/geo/gaps.ts           finding GPS gaps, including at the start and end of a trip
src/geo/gapFill.ts        filling GPS gaps along roads and rail lines after a trip
src/geo/spline.ts         drawing the route as a smooth curve
src/geo/playback.ts       live playback: the moving arrow and route end between fixes
src/geo/speedColors.ts    per-trip speed colour scale
src/components/           map and UI components
src/time.ts               date formatting, the same whatever the phone's locale
src/version.ts            app version shown in the app
app.config.js             app version and version code (extends app.json)
plugins/                  Expo config plugin pinning CMake 3.31.6
```

Each GPS sample is written to SQLite as soon as it arrives. If the app is killed mid-trip, the trip is closed from its saved samples the next time the app starts.
Map tiles: [OpenFreeMap](https://openfreemap.org) (© OpenStreetMap contributors).
