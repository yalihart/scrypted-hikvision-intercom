# Hikvision Doorbell (SDK) for Scrypted: design

Status: **Phase 1, design only.** Nothing has been built, installed, published or pushed, and no device config was written.
Date: 2026-11-23. Owner: Yali. Feature-by-feature map: [PARITY.md](PARITY.md).

> **Decisions and changes after this design was written (2026-11-23).** These override
> the text below where they differ:
> - **HCNetSDK is bundled** (Yali's explicit decision, made after he was told it breaks
>   Hikvision's terms; see §3). The files are in `fs/vendor/hcnetsdk/linux-arm64` and
>   `linux-x64` with their own NOTICE. They are kept out of git (`scripts/vendor-sdk.sh`
>   copies them in, with checksums). The "SDK folder" setting and `HIKSDK_PATH` still
>   override the bundled copy. Search order: setting → `HIKSDK_PATH` → bundled → `/opt/hikvision-sdk`.
> - **v1 is Linux arm64 and x64 only.** Windows is out.
> - **SIP is dropped.**
> - **Migration is option 2.** The new plugin is a separate device. The old plugin stays
>   installed and untouched. Settings are imported read-only from the old device or from a
>   settings export, and Front Gate is re-paired in HomeKit once.
> - **Threading rule 2 is reversed.** `NET_DVR_GetLastError` is per-thread (spike, docs/SPIKE.md),
>   so calls whose error matters are **synchronous** in the worker and only teardown uses `.async`.
> - **Events replayed after arming are ignored** using the device clock (docs/SPIKE.md finding 4).
> - The worker paces talk frames itself (20 ms). The main thread only forwards ffmpeg output.
> - The OpenSSL check accepts the unversioned `libcrypto.so`/`libssl.so`, because the x64
>   build ships OpenSSL 1.0.

## 0. Summary

- **Goal:** a clean, publishable Scrypted plugin for Hikvision door stations. It does what `@vityevato/hikvision-doorbell` does, but talk, events, door and call control run over Hikvision's Device Network SDK (HCNetSDK, port 8000) instead of ISAPI HTTP.
- **Why:** on the KV9503-WBE1 (V2.3.13 build 260828), ISAPI `TwoWayAudio/open` is refused (400 `invalidOperation`). SDK talk (`NET_DVR_StartVoiceCom_MR_V30`) works first time. See PARITY row 10.
- **Runtime:** a TypeScript Node plugin, with **koffi** FFI to `libhcnetsdk.so`/`HCNetSDK.dll`. All SDK calls run in **one dedicated worker thread**. A short spike confirms the threading before the real work (§2, Phase 2).
- **Licensing:** the SDK binaries **cannot** go in the npm package. The user downloads the SDK from Hikvision and points the plugin at it, with auto-detection and clear docs (§3).
- **Stays non-SDK:** video stays RTSP and snapshots stay ISAPI HTTP. A few config reads use "ISAPI over the SDK tunnel" (`NET_DVR_STDXMLConfig`), so there is no second HTTP stack.
- **Not solved by the SDK:** getting Hik-Connect and HomeKit to ring together. Our listener saw motion but no call event in Default and Hik-Connect Alarm Channel modes (PARITY row 7).
- **Decision needed (§7):** a new package means new Scrypted devices, and so a **new HomeKit accessory**. Yali's "Front Gate" (device 28) can only be kept by putting the SDK code into the existing plugin's device.

## 1. ISAPI inventory → SDK mapping

The full table is in PARITY.md. The code quoted below is the evidence for the key rows.

**Talk today** (fork `call-release` @ `9ced4f6f1`, `src/doorbell-api.ts:341–391`) opens a session and then streams a long PUT:
```ts
const open = `http://${this.endpoint}/ISAPI/System/TwoWayAudio/channels/${channel}/open`;
...
const url = `http://${this.endpoint}/ISAPI/System/TwoWayAudio/channels/${channel}/audioData${sessionId ? `?sessionId=${sessionId}` : ''}`;
```
**SDK talk, proven** (a standalone SDK talk proof-of-concept script). It sends 160-byte µ-law frames on a 20 ms clock:
```python
h = sdk.NET_DVR_StartVoiceCom_MR_V30(uid, ch, cb, None)
ok = sdk.NET_DVR_VoiceComSendData(h, data[i:i+160], 160)
print("StopVoiceCom ->", sdk.NET_DVR_StopVoiceCom(h), ...)
```

**Call control today** (`doorbell-api.ts:706`):
```ts
url: `http://${this.endpoint}/ISAPI/VideoIntercom/callSignal?format=json`, ... '{"CallSignal":{"cmdType":"answer"}}'
```
**SDK equivalent** (pergolafabio `doorbell.py:460`, @`703958a`):
```python
# command type: 0- Request call, 1- cancel call, 2- answer the call, 3- refuse the call, 4- called timeout, 5- end the call ...
result = self._sdk.NET_DVR_SetDVRConfig(self.user_id, 16036, 1, byref(gw),255)
```

**Door today** (`doorbell-api.ts:690`): `PUT /ISAPI/AccessControl/RemoteControl/door/${doorNo}` with `<cmd>`.
**SDK equivalent** (`doorbell.py:166`): `NET_DVR_RemoteControl(self.user_id, 16009, byref(gw), gw.dwSize)` with `NET_DVR_CONTROL_GATEWAY{byCommand=1, wLockID, byControlSrc non-empty}`. If that fails it falls back to the ISAPI door URL. We copy that fallback, using the SDK tunnel.

**Events today:** alertStream multipart JSON (`doorbell-api.ts:1291`), plus `AcsEvent` polling, plus 1 s `callStatus` polling. **SDK:** one alarm channel (`SetupAlarmChan_V41/V50` + message callback). This was proven for motion in `sdk_listen.py`. The access-control codes are the same numbers. The plugin's `EventCodeMap` `'5,21'` (Unlock) is `MINOR_LOCK_OPEN = 0x15` in `acsalarminfo.py:348`, and `'5,25'`/`'5,26'` are `0x19`/`0x1a`. **So `event-codes.ts` carries over unchanged.**

**What stays non-SDK, and why:**

| Item | Path | Reason |
|---|---|---|
| Video | RTSP `/ISAPI/Streaming/channels/101` | A standard stream. Scrypted's prebuffer, HomeKit and WebRTC pipeline consume RTSP. The SDK `RealPlay` stream is a proprietary PS stream. |
| Snapshot | ISAPI HTTP `picture` | Works today. pergolafabio's SDK app also uses HTTP here (`doorbell.py:300+`). |
| Config reads (door caps, door param, channels, deviceInfo) | **ISAPI over SDK** (`NET_DVR_STDXMLConfig`) | Same XML and the same parsers, with no extra HTTP auth stack. pergolafabio `_call_isapi` (`doorbell.py:914`). |

**Dropped:** the SIP modes (sip-manager.ts and vendored sip.js, roughly 1,500 lines), the ISAPI talk fallbacks (talk-options.ts, two-way-audio.ts, talk-cleanup.ts), time-zone handling, and AcsEvent polling. All of these were workarounds for ISAPI.

## 2. Runtime choice

| Option | Pros | Cons |
|---|---|---|
| **A. Node plugin + koffi (recommended)** | Reuses Scrypted's TS camera stack (`RtspProvider`, prebuffer, `Intercom`), the existing tested logic (`event-codes`, `auto-relock`, `call-release`) and its unit tests. One language, and the same shape as the plugin being replaced. koffi ships **prebuilt binaries** for linux-x64, linux-arm64 (glibc and musl) and win-x64, with no compiler needed ([koffi.dev](https://koffi.dev/), MIT). | SDK callbacks arrive on SDK-owned threads, and koffi marshals them to the JS thread (see "Threading" below). The FFI struct layouts have to be written by hand. |
| B. Python plugin + ctypes | Proven: both our talk server and pergolafabio's work this way. ctypes callbacks run directly on SDK threads under the GIL. Scrypted supports Python plugins (e.g. `plugins/wyze`, `opencv`: `"runtime": "python"`). | The camera, RTSP and settings layers, and every unit test, would have to be rewritten in Python. The new plugin would share nothing with the TS original. |
| C. Sidecar process (Python or C) + Node plugin | Isolates crashes in closed-source native code. | A second process to ship, supervise and authenticate. It is awkward inside the Scrypted Docker image, and "publishable" becomes "publishable plus a daemon". |

**How koffi installs inside Scrypted:** it goes in `optionalDependencies`. The Scrypted server npm-installs those at plugin load into a per-ABI, per-arch folder (`server/src/plugin/plugin-npm-dependencies.ts`: `n-${runtime}-v${abi}-${platform}-${arch}`), and the bundler treats them as externals (`sdk/rollup.nodejs.config.mjs:33`: `const external = Object.keys(packageJson.optionalDependencies || {});`). `zwave` does the same for `zwave-js`. Scrypted's Docker images are Ubuntu noble on Node 22 (`install/docker/Dockerfile.lite: NODE_VERSION=22`), which is glibc. That matches what both koffi and HCNetSDK need.

**Threading (the one real risk):** koffi docs: *"JS execution is inherently single-threaded, so JS callbacks must run on the main thread … Koffi will queue the call back to JS … Be careful, you can easily get into a deadlock situation if you call a callback from a secondary thread and your main thread never lets the JS event loop run"* ([koffi.dev/callbacks](https://koffi.dev/callbacks)). An SDK teardown call such as `StopVoiceCom` or `CloseAlarmChan`, made synchronously while an SDK thread waits to deliver a callback, can deadlock. Design rules:
1. All SDK calls go through **one `SdkHost` worker thread** (`worker_threads`), so the plugin's main loop is never blocked. Callbacks are registered in that worker and copied out immediately: the pointers are valid only inside the callback.
2. Calls that can block or tear down (`Login`, `Logout`, `Stop*`, `Close*`, `Set/GetDVRConfig`, `STDXMLConfig`, `RemoteControl`) use koffi `.async()` inside the worker, so its loop keeps draining queued callbacks.
3. Voice: try `StartVoiceCom_MR_V30` with a **NULL callback**, since the doorbell's audio already arrives over RTSP. That removes the hot callback entirely. If the SDK requires a callback, it does nothing but count bytes.
4. `NET_DVR_GetLastError` must be read on the thread that made the call. **Unverified** whether it is per-thread. The spike checks this. If `.async()` breaks it, error-prone calls go synchronous with no callback able to arrive at the same moment.

**Phase 2 spike (about 0.5 day)** proves rules 1–4 on the Pi inside the real Scrypted container (arm64) and on x64. **Fallback if koffi threading misbehaves:** keep the same `SdkHost` interface, but implement it as option C with our existing Python code. The rest of the plugin doesn't change.

## 3. Licensing and redistribution

- The upstream plugin is Apache-2.0 (`"license": "Apache"`, author Roman Sokolov). A derivative is fine if we keep the copyright and attribution and add a NOTICE. The vendored `src/sip/LICENSE` goes away with SIP.
- **HCNetSDK: we may not redistribute it.**
  - Hikvision General Terms of Use (US): *"Unless you have obtained relevant license through other agreement … you shall not: copy or reproduce the Software Content or any part thereof, in any form"* ([hikvision.com/us-en/policies/general-terms-of-use](https://www.hikvision.com/us-en/policies/general-terms-of-use/)).
  - The LatAm version names SDKs explicitly and bars uploading or hosting them on any website or server, or redistributing or sublicensing them (*"no podrá … subir ni alojar en ningún sitio web o servidor, vender, redistribuir ni sublicenciar el Contenido HIKVISION"*, [es-la terms](https://www.hikvision.com/es-la/policies/general-terms-of-use/)).
  - The CN software licence: *"不得销售、出租、转许可、出借或分销本软件"* ([cn](https://www.hikvision.com/cn/policies/General-Terms-of-Use/)).
  - Other wrappers handle it the same way. For example, go-hikvision-sdk: *"does not include or redistribute any Hikvision-supplied binaries"* ([README](https://github.com/elyor04/go-hikvision-sdk/blob/main/README.md)).
  - pergolafabio does ship the libs in his repo, with no licence file. That is a risk he carries, not a precedent we should copy.
- **Verdict:** the npm package contains **no Hikvision files**. The user supplies the SDK.

**"Bring your own SDK" design:**
- Setting **"HCNetSDK folder"**. It is auto-filled when one of these contains `libhcnetsdk.so`/`HCNetSDK.dll`, checked in order:
  1. the `HIKSDK_PATH` env var
  2. `<scrypted volume>/hikvision-sdk/<platform>-<arch>/`
  3. `/opt/hikvision-sdk`
- On load, the plugin validates the folder: arch matches (ELF/PE header), `HCNetSDKCom/` is present, and the bundled `libcrypto.so.1.1`/`libssl.so.1.1` are found. It then calls `NET_DVR_SetSDKInitCfg(2/3/4, …)`, exactly as our proof does (`hiksdk_common.py:37–40`). It reports `NET_DVR_GetSDKBuildVersion`.
- If no SDK is found, the doorbell still loads with video and snapshots, and the Readme shows step-by-step setup with Hikvision's download link. No crash.
- Platform matrix:

| Platform | HCNetSDK build | koffi | Support |
|---|---|---|---|
| Linux x64 (glibc) | V6.1.x "Linux 64-bit" | ✅ | Supported |
| Linux arm64 (glibc), Pi/Docker | V6.1.8.101 aarch64 (running on Yali's Pi) | ✅ | Supported, primary test target |
| Windows x64 | V6.1.x Win64 | ✅ | Best effort (untested) |
| Linux musl (Alpine) | needs a patchelf rpath fix (pergolafabio #354) | ✅ | Not supported in v1 |
| macOS / armv7 | no current official SDK found | — | Not supported |

## 4. Architecture

```
src/
  main.ts                 Provider + device creation (thin)
  doorbell.ts             HikvisionDoorbell: Camera, Intercom, BinarySensor, MotionSensor, Reboot, Readme, Settings
  lock.ts, entry-sensor.ts, tamper-alert.ts      child devices (logic as today)
  sdk/
    bindings.ts           koffi declarations only: functions, structs, callback protos, constants
    structs.ts            typed TS views + encode/decode helpers (no koffi import → unit-testable)
    errors.ts             NET_DVR error code → SdkError {code, name, kind, retryable}
    host.ts / host-worker.ts   SdkHost: worker thread owning NET_DVR_Init/Cleanup; typed RPC
    loader.ts             SDK folder discovery + validation
  session.ts              DeviceSession: login, keep-alive, reconnect/backoff, re-arm, single-flight
  events.ts               alarm decode → DoorbellEvent (reuses event-codes.ts)
  talk.ts                 TalkSession: ffmpeg → µ-law 160 B / 20 ms pacer → VoiceComSendData
  call-control.ts         answer/hangUp/cancel/reject + releaseCall state machine (from call-release.ts)
  door.ts                 door control (SDK first, ISAPI-tunnel fallback) + capabilities
  isapi-tunnel.ts         STDXMLConfig GET/PUT helper returning {status, body}
  auto-relock.ts, event-codes.ts   carried over unchanged with their tests
```

Rules for readable code:
- No file over about 400 lines.
- Every exported function has a one-line doc.
- No `any` at module boundaries.
- Device I/O is injected through small interfaces, as `call-release.ts` and `talk-options.ts` already do with `EnsureEnabledIO`, so the logic is testable without the SDK.

**SdkHost (process singleton).** `NET_DVR_Init` and `Cleanup` are process-global, so the host is ref-counted across devices. It exposes `login`, `logout`, `armAlarms(onEvent)`, `startVoice`, `sendVoice`, `stopVoice`, `setCallSignal`, `controlGateway`, `isapi(method, url, body)` and `lastErrorName`. Every call returns `Result<T, SdkError>`.

**DeviceSession.**
- `NET_DVR_SetConnectTime(5000,1)` and `SetReconnect(10000,true)`, as in the proofs.
- On `EXCEPTION_RELOGIN`/`EXCEPTION_ALARMRECONNECT` it re-arms.
- Exponential backoff from 5 s to 5 min.
- **Stops retrying on error 1 (bad password) and 153 (locked)**, so it never locks the account. It surfaces "check password" in the UI.
- One login per device, shared by events, talk and control.

**Events.**
- One alarm channel with `bySupport` bit 1 cleared (no backlog, `doorbell.py:121`).
- Decoded in the worker. Only small plain objects `{kind, major, minor, doorNo, time}` cross the worker boundary.
- Ring sources, in priority order:
  1. `COMM_ALARM_VIDEO_INTERCOM` `byAlarmType=17`
  2. ACS `MINOR_DOORBELL_RINGING`
  3. optional `callStatus` polling over the tunnel (setting, default off; needed on KV9503 in ISAPI Transparent mode)

**Talk → Scrypted `Intercom`.**
- `startIntercom(media)`: Scrypted's ffmpeg RTP forwarder converts the audio to `pcm_mulaw`, 8 kHz, mono (the same encoder args as today, main.ts:1228–1232), and the RTP payloads go into the pacer.
- A `FramePacer` cuts the output into 160 B frames on a monotonic 20 ms clock, padding with `0xFF` µ-law silence (as `talk_server.py`).
- The audio goes to `sendVoice`.
- An optional "answer ring when talk starts" setting, as 2.0.16 has.
- `stopIntercom()` is idempotent and queued, as today's `stopIntercomQueue`: stop ffmpeg → `StopVoiceCom` → optional hangUp.
- The doorbell's own audio stays on RTSP.

**Error mapping** ([NET_DVR_GetLastError table](https://open.hikvision.com/hardware/definitions/NET_DVR_GetLastError.html)):

| Code | Name | Kind | Action |
|---|---|---|---|
| 1 | PASSWORD_ERROR | auth | stop, show in UI |
| 153 | USERNAME_LOCKED | auth | stop, show in UI |
| 7, 8, 9, 10, 73 | network | transient | back off, relogin |
| 47, 102, 154 | USERNOTEXIST / USER_NOT_SUCC_LOGIN / INVALID_USERID | session | relogin once |
| 31 | DVRVOICEOPENED | busy | "talk channel busy (Hik-Connect/another client?)" |
| 23 | NOSUPPORT | unsupported | try fallback |
| 29 | DVROPRATEFAILED | device refused | log, no retry (call signal needs Hik-Connect, #366) |
| 17 | PARAMETER_ERROR | bug | log struct size and fields |
| other | — | — | log code + `NET_DVR_GetErrorMsg` |

**Cleanup.**
- Teardown order: stop voice → close alarm → logout → host release (Cleanup when refcount reaches 0).
- Runs on `release()`/`destroy()` and on process exit hooks.
- `koffi.unregister` for every registered callback.

**Logging.**
- Never log credentials or the login struct.
- SDK file logging goes to `<volume>/sdk-logs` at level 1, off by default.
- Each log line carries the device name and the error name, never raw buffers above debug level.

**Settings (v1):**
- IP, username, password, SDK port (8000), HTTP port (snapshots)
- SDK folder
- channel
- motion timeout and pings
- "generic 0,0 as motion" and its device name (as today)
- ring source (alarm / alarm + callStatus poll)
- answer on talk
- release by state
- per-lock auto re-lock delay

SIP and the ISAPI talk fallbacks go away.

**Migration and the HomeKit constraint.** HomeKit accessory identity is derived from the Scrypted device id. From `plugins/homekit/src/types/common.ts:34`:
```ts
return new Accessory(getSafeMdnsName(device), uuid.generate(resetId + device.id + ...));
```
A new package means new Scrypted devices, which means a **new "Front Gate" accessory**: re-pairing, and losing its automations and history. Options for Yali:
1. **Two deliverables, one codebase (recommended).** Build the SDK modules (`sdk/`, `session`, `talk`, `events`, `door`, `call-control`) as a library inside the new plugin repo. Publish the new plugin for everyone. For Yali's own gate, build a **local-only** version of the existing fork whose device uses the SDK talk/control path behind a setting. Device 28 and the accessory stay in place. Nothing is pushed or PR'd for the Hikvision fork. Cost: we maintain a small adapter in the fork.
2. **Switch to the new plugin** and re-pair "Front Gate" once. Simpler long term, but it breaks the in-place constraint.
3. Install the new code locally under the old package name. This keeps the device, but it can't be published under that name and it will confuse updates. Not recommended.

## 5. Test strategy

- **Unit tests (node:test + tsx, as the repo uses today).**
  - `SdkHost` is an interface. Tests use `FakeSdk`, which scripts return values and `GetLastError` codes and fires synthetic callbacks.
  - Areas covered: session backoff (including the no-retry rule on 1/153), event decode, ring/motion/lock/entry mapping, the talk pacer (frame size, timing, silence padding, stop-while-sending), call-release, door fallback, error mapping, and the SDK-folder loader.
  - The existing tests carry over: `auto-relock`, `alert-events`/`event-codes`, `call-release`.
- **Recorded fixtures.** Raw alarm buffers from `~/scrypted-ops/sdk-listen.log` on the Pi: the listener already logs `hex[0:160]` per event, for motion and ACS. Each fixture is a `{lCommand, hex}` JSON, decoded by `structs.ts`. A struct size/offset table test checks against values from the header and pergolafabio's ctypes.
- **Integration script** (`scripts/itest.ts`, run manually on the Pi, `HIK_PW` via env only):
  - **Read-only by default:** init, version, login, deviceInfo via the tunnel, `GetCurrentAudioCompress`, arm alarms for N minutes and print decoded events, logout.
  - **Opt-in flags, each needing Yali's OK** because they are audible or physical: `--talk-tone` (quiet 1.5 s tone), `--answer`/`--hangup`, `--unlock`.
  - Never: config writes.

## 6. Phased plan

| Phase | Scope | Size |
|---|---|---|
| 1 | This design + parity matrix | done |
| 2 | **Spike:** koffi + SDK inside the Scrypted container on the Pi. Init, login, arm, NULL-callback voice, async teardown, GetLastError thread semantics. Read-only plus one quiet tone (with OK). | 0.5–1 day |
| 3 | `sdk/` bindings + structs + errors + host + loader, with unit tests | 1.5 days |
| 4 | session + events + ring/motion/lock/entry devices; RTSP/snapshot port | 1.5 days |
| 5 | talk (Intercom) + call control + door + auto re-lock | 1.5 days |
| 6 | Settings, Readme (SDK setup guide), integration script, CoS audit | 1 day |
| 7 | Per §4 decision: local fork adapter for Front Gate (option 1) or migration guide; publish on Yali's go | 0.5–1 day |

About 7–8 working days in total. Every build goes to the Chief of Staff (CoS) for audit, and installs happen only on Yali's go.

## 7. Open questions for Yali

1. **Migration:** option 1 (keep Front Gate in place through a local fork adapter plus a new public plugin), or option 2 (one plugin, re-pair Front Gate once)?
2. **Package name and npm scope** to publish under (e.g. `@yalihart/hikvision-doorbell-sdk`), and the author/licence line (Apache-2.0 with credit to Roman Sokolov).
3. **Drop SIP entirely** in the new plugin? (Recommended.)
4. **Ring source:** accept that the SDK gives HomeKit rings only in ISAPI Transparent mode? (Not verified yet. The spike can test it with your OK, because it needs a button press.) A Hik-Connect cloud poller would be a separate optional module later.
5. **Supported platforms for v1:** Linux arm64/x64 only, or Windows too?
6. **Spike approval:** OK to run the read-only spike in the Scrypted container on the Pi, plus one quiet tone?
