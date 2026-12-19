# Phase 2 spike: findings

Run on 2026-11-23 (Israel time) against Front Gate, a DS-KV9503-WBE1 with firmware V2.3.13
build 260828, from Yali's Raspberry Pi (arm64).

**Where it ran.** It ran in a private Node 22.12.0 (arm64) with koffi 2.16.4 on the Pi host,
installed under `~/scrypted-ops/node-spike`. It did **not** run inside the Scrypted container.
The host is a stand-in for the container: both are glibc arm64 on Node 22. Nothing was
installed into Scrypted. The old plugin and device 28 were not touched.

**Approved scope.** The spike was read-only, plus one quiet 440 Hz tone of about 1.5 s,
played once.

## Results

| Step | Result |
|---|---|
| `NET_DVR_Init` (with SetSDKInitCfg 2/3/4) | OK; build version 6.1.8.101 |
| `Login_V40` (synchronous, in the worker) | uid 0 in 465–838 ms; serial DS-KV9503-WBE1<serial redacted> |
| Talk encoding (`GetCurrentAudioCompress`) | type 1 = G.711 µ-law |
| `STDXMLConfig GET /ISAPI/System/deviceInfo` | OK in 17–47 ms (ISAPI over the SDK on port 8000) |
| `SetupAlarmChan_V41` | handle 0 |
| `StartVoiceCom_MR_V30` with a **NULL** callback | handle 0; no callback needed |
| `VoiceComSendData`: 75 × 160-byte frames at 20 ms | 75 OK, 0 failed, 1499 ms wall time (the one approved tone) |
| Teardown with `.async` (StopVoiceCom, CloseAlarmChan_V30, Logout) | 42 ms / 50 ms / 38–60 ms; `Cleanup` returned 1 |
| Main-thread event-loop lag during everything | ≤ 3.8 ms; no deadlock |

## Findings that changed the design

1. **`NET_DVR_GetLastError` is per-thread.** The test was: fail a call on thread A, make a
   call that succeeds on thread B, then read the error on A and on B. A still had the code
   and B had 0. A koffi `.async` call runs on a pool thread, so its error code can't be read
   afterwards. So every call whose error code matters runs synchronously inside the worker.
   Only teardown calls (StopVoiceCom, CloseAlarmChan_V30, Logout) use `.async`, because their
   error codes are not acted on.
2. **Callbacks registered in the worker are delivered fine** while the worker makes
   synchronous calls. The SDK queues them and koffi runs them when the worker's loop is free.
3. **`libhcnetsdk.so` has RPATH `$ORIGIN`.** It finds `libhpr`/`libHCCore` next to itself, so
   no `chdir` is needed. That matters because worker threads cannot `chdir`.
4. **The station replays undelivered events when the alarm channel is armed.** On the
   first arm after a quiet period it sent recent events newest first, about a second apart,
   with their original timestamps (for example a face unlock at 18:34:34, delivered at
   18:51). It did this even though `bySupport` requested no backlog. A second arm a minute
   later got nothing. The plugin now reads `/ISAPI/System/time` between login and arming, and
   for 15 s after each arm ignores events more than 30 s old (`ReplayGuard` in
   `src/events.ts`; from 0.1.1). Without that filter, a
   plugin restart would replay unlocks, "door forced" and rings. Earlier in this spike I
   described events around 18:18 as someone entering by face. Given this finding they were
   probably a replay too.
5. **Event mapping on this model** (recorded; the hex is in `test/fixtures/alarms-kv9503.json`):
   - `COMM_ALARM_V30` 0x4000, `dwAlarmType` 3 means motion (no timestamp in the payload).
   - `COMM_ALARM_VIDEO_INTERCOM` 0x1133, `byAlarmType` at offset 44: 17 = ring, 18 = dismissed,
     23 = door opened by force, 6 = door not closed.
   - `COMM_UPLOAD_VIDEO_INTERCOM_EVENT` 0x1132, `byEventType` at offset 44:
     - 1 = unlock log: unlock type at 48 (8 = face), lock index (u16, 0-based) at 104,
       lock name ("Door1") at 108.
     - 3 = authentication log.
     - 8 = magnetic door status; byte 48 = 1 means open.
   - `COMM_ALARM_ACS` 0x5002 was **not** seen on this model. It is decoded from the
     HCNetSDK.h offsets and is untested.
   - **A real ring was not observed**, because pressing the button was out of scope. Ring
     (17) and dismiss (18) come from the pergolafabio enums, not from a recording.
6. **Door capabilities** (`/ISAPI/AccessControl/RemoteControl/door/capabilities`): doors 1–2,
   commands `open, close, alwaysOpen, resume`. The station has two lock outputs. The plugin's
   ISAPI fallback for "lock" sends `close`.

## Integration run of the built worker (read-only)

`scripts/itest.ts` was bundled with esbuild and run on the Pi host. It drives the **built**
`out/host-worker.nodejs.js` through the real `WorkerSdkHost` and `DeviceSession`: login, arm,
device info, device clock, call status, door capabilities and talk encoding, then 15–20 s of
listening, then disarm and log out. It sent no door, call, talk or reboot commands.

```
[+  189 ms] SDK version: 6.1.8.101
Connected to DS-KV9503-WBE1<serial redacted> over the SDK; events armed
[+  801 ms] login + arm: userId 0, serial DS-KV9503-WBE1<serial redacted>
[+  820 ms] deviceInfo (ISAPI over SDK): DS-KV9503-WBE1 V2.3.13 build 260828
[+  831 ms] device clock: 2026-11-23T18:52:38+02:00 (host 2026-11-23T16:52:39.409Z)
[+  840 ms] callStatus: idle
[+  852 ms] door capabilities: {"doorMin":1,"doorMax":2,"commands":["open","close","alwaysOpen","resume"]}
[+  860 ms] talk encoding: type 1
[+20968 ms] disarmed and logged out
[+21003 ms] done: 0 alarm(s), max main-thread lag 1 ms
```

An earlier run of the same test received the replayed backlog: 7 alarms, decoded as
door-forced, door left open, motion, door contact open, authentication, "Door 1 (Door1)
unlocked by face" and motion. Main-thread lag was at most 4 ms.

The x64 SDK bundled in `fs/vendor/hcnetsdk/linux-x64` was also loaded by the built worker
on an x64 Linux machine (Init and version only, no network). It reports build 6.1.6.45.

## Not yet verified

- Running inside the Scrypted container itself (the plugin was not installed, as agreed).
- Gateway `close` (command 0). Only `open` (1) is proven; if the SDK refuses close, the
  plugin falls back to ISAPI.
- Call signals (answer/hangUp/cancel) over the SDK. The ring path was not exercised.
- `CaptureJPEGPicture_NEW` on this model.
- Talk with real ffmpeg audio (the spike sent a synthetic tone).
