# Hikvision Intercom & Doorbell (SDK) for Scrypted

**Use your Hikvision video intercom in Scrypted and HomeKit without breaking Hik-Connect.**

Many Scrypted and Home Assistant setups for Hikvision doorbells work by taking over the doorbell's SIP proxy, which stops the official Hik-Connect app from ringing. This plugin leaves Hik-Connect intact. It talks to the doorbell over Hikvision's native Device Network SDK (`HCNetSDK`) for events, door control, and talk, and can optionally register with the doorbell as a standard indoor monitor so both Hik-Connect and HomeKit ring at the same time.

`@yalihart/hikvision-doorbell-sdk` is a rewrite of the transport layer of [@vityevato/hikvision-doorbell](https://github.com/vityevato/scrypted) by Roman Sokolov. The settings layout, lock/contact/tamper child devices, event codes, and call-release logic come from that plugin (Apache-2.0; see [NOTICE](NOTICE)).

## Why this plugin exists

- **Hik-Connect keeps working.** You do not need to hijack the doorbell's SIP proxy or give up the Hik-Connect app.
- **Reliable two-way audio.** Standard ISAPI two-way audio on Hikvision intercoms often breaks with busy channels, stuck sessions, or codec mismatches. This plugin uses the same native SDK voice path Hik-Connect uses, and when Indoor Station mode is enabled, handles two-way call audio like a real Hikvision indoor monitor.
- **Safe migration from `@vityevato/hikvision-doorbell`.** You can import your existing doorbell settings without modifying or disabling your old setup until you are ready.
- **Full local API with WebRTC.** Optional LAN HTTP/HTTPS API (`18789`) with SSE events, call and door controls, WebRTC live video relay, unified two-way audio, and a built-in `/test` reference UI for custom apps and automations.

## What is supported

| Feature | How it works |
|---|---|
| **Live video** | Standard RTSP main and sub streams (port `554`). |
| **Snapshots** | Captured via the SDK (falls back to Scrypted's prebuffer). |
| **Doorbell rings** | Detected via SDK alarm events, call-status polling, or Indoor Station ring (SIP). |
| **Two-way talk** | Native indoor-station audio (G.711 RTP) during an answered indoor call, or SDK voice talk when idle. |
| **Door unlock / lock** | Creates a HomeKit Lock accessory for each door relay (SDK gateway control, with ISAPI fallback). |
| **Sensors & events** | Motion, door contact sensor, tamper alert, unlock events, and call state (`idle` / `ring` / `onCall`). |
| **Call control & reboot** | Answer, reject, hang up, cancel, or release calls, plus remote doorbell reboot. |
| **Local HTTP/HTTPS API (optional)** | Local `/api/v1` API on port `18789` with scoped Bearer tokens, SSE events, WebRTC live video and two-way audio, optional TLS, and a `/test` web UI. |

## Requirements and compatibility

- **Host OS / CPU:** Linux on `arm64` or `x64` (glibc). The official Scrypted Docker image and a Raspberry Pi 4 or 5 running a 64-bit OS both work. Windows, macOS, Alpine/musl, and 32-bit ARM are not supported.
- **Network ports:** The doorbell's SDK port (`8000`, enabled by default on Hikvision intercoms) and RTSP port (`554`) must be reachable on your local network.
- **Tested hardware:** Verified on a **DS-KV9503-WBE1** (firmware `V2.3.13`) for rings, two-way talk, call hang-up, door locks, and the local API. Other Hikvision KV and KD door stations should work, though not all model-specific event payloads have been tested.
- **Hikvision SDK:** Requires Hikvision's Linux Device Network SDK (`HCNetSDK`). See [Hikvision SDK and legal note](#hikvision-sdk-and-legal-note) below.

## Quick start

1. **Build and install the plugin** in Scrypted (see [Development](#development) to build `out/plugin.zip`, and supply the Linux `HCNetSDK` libraries).
2. **Add your doorbell:** Open the plugin and click **Add device**:
   - **Migrating from `@vityevato/hikvision-doorbell`:** Choose your existing doorbell under **Import settings from**. This copies your IP, login, motion, and lock settings without changing or stopping the old device.
   - **Fresh install:** Leave **Import settings from** set to **Nothing** and enter your doorbell's IP address, username, and password.
3. **Pair with HomeKit:** The doorbell appears as a new accessory in Scrypted. Pair it with Apple Home once.
4. **(Optional) Enable Indoor Station mode:** For full indoor-monitor call handling (native ring and two-way talk alongside Hik-Connect), follow [docs/indoor-setup.md](docs/indoor-setup.md) to add an indoor station entry on the doorbell and turn on **Indoor station** in plugin settings.

### Switching over from `@vityevato/hikvision-doorbell`

1. Import your settings using **Add device** above. Your old device stays untouched so you can roll back at any time.
2. Pair the new doorbell with HomeKit and verify live video, rings, two-way talk, and door locks.
3. **Turn off HomeKit on the old doorbell** (or remove it from the Apple Home app) so you do not get duplicate accessories and double ring notifications.
4. **Disable auto re-lock on the old lock** (or disable the old device). Running auto re-lock on both plugins at once causes two competing lock commands after every unlock.
5. Once everything works, disable or uninstall the old plugin (especially if it had "Emulate SIP Proxy" enabled, which can overwrite your doorbell's call number on restart).

## HomeKit two-way talk caveat

Apple HomeKit has no separate "Answer" button for intercoms. Instead, this plugin answers a ringing doorbell when you press **Talk** (or when you open the camera view, if you change **SIP answer trigger**).

Because of how HomeKit initializes talkback audio, tapping **Talk** directly on a **push notification** may show the Talk controls without connecting audio. **Open the live camera view first, then tap Talk** (or answer via the local API). After a call ends, pressing Talk while the doorbell is idle uses the SDK voice channel instead.

## Door locks and sensors

Each door relay on the intercom appears as a child Lock device (`<doorbell>-lock-<n>`), plus optional Contact Sensor and Tamper Alert devices:

- **Lock count:** Defaults to `0` (auto), which creates locks for whatever doors the station reports. Set `1`–`16` to cap the number of child devices.
- **Auto re-lock after unlock:** Defaults to **4 seconds** (`0` disables it). When the timer fires, the plugin sends a real lock command. Imported locks keep their previous delay.
- **Relay open time:** Defaults to **5 seconds**. Set this to match your intercom's door-open duration.
- **Lock state in HomeKit:** The lock shows **Locked** when the station reports it locked, or when the door contact sensor reports closed after the relay open time (assuming no "always open" command and no pending or failed re-lock). If a re-lock fails, it stays **Unlocked** and shows `FAILED` in settings. If auto re-lock is off and you have no door contact sensor, the lock stays **Unlocked** in HomeKit until you lock it manually.

## Settings overview

### Core settings

| Setting | Default | What it does |
|---|---|---|
| **IP address, Username, Password** | — | Doorbell login. The password is never shown again or logged. Wrong passwords are not retried so the doorbell does not lock your account. |
| **SDK port / RTSP port** | `8000` / `554` | Standard Hikvision SDK and video stream ports. |
| **Camera channel** | `1` | Uses RTSP streams `<ch>01` (main) and `<ch>02` (sub). |
| **Ring detection** | Alarm events + call status polling | Polls call status once per second (needed on models like the KV9503 that do not always emit an SDK ring alarm). Switch to **Alarm events** only to stop polling, or **Indoor SIP** / **Indoor SIP and SDK** when using Indoor Station mode. |
| **Extra devices** | — | Enable child Locks, Contact Sensors, and Tamper Alert. |
| **Lock count** | `0` (auto) | `0` uses the station's reported doors; `1`–`16` caps how many locks and contacts are created. |
| **Motion timeout / events needed** | `10` s / `1` | How long motion stays active and how many events are required to trigger it. |
| **Treat generic event (0,0) as motion** | Off | Enable if your station reports motion only as a generic ACS `(0,0)` event. |
| **Publish access events to Scrypted** | On | Emits unlock, door, and motion details on the doorbell device. |
| **Debug logging** | Off | Logs every decoded alarm to the Scrypted console. |
| **SDK folder** *(plugin-level)* | Auto | Optional path to your own Linux HCNetSDK `lib` folder. |

<details>
<summary><strong>Advanced and Indoor Station (SIP / RTP) settings</strong></summary>

Turn on **Indoor station** (off by default) only after following [docs/indoor-setup.md](docs/indoor-setup.md) (provision an indoor entry on the doorbell and set the button's Call Number to room `1`). The registration password is never shown again or logged.

| Setting | Default | Notes |
|---|---|---|
| **Answer when talk starts** | Off | `Off`, `SDK call-signal`, or `Indoor SIP` (answers the doorbell's SIP call with audio). |
| **SIP answer trigger** | Talk button | What answers a ringing call: `Talk button`, `Open view` (sends silence until Talk is pressed), or `Never` (local API only). |
| **Call audio path** | SIP media *(new installs)* | **SIP media** sends HomeKit Talk as G.711 RTP while keeping HomeKit video on RTSP. **SDK talk** uses `NET_DVR_StartVoiceCom` (works when no SIP call is active; returns SDK error 31 if a SIP call already holds the voice channel). Existing installs without a saved value keep SDK talk. |
| **SIP codec** | `PCMU` | `PCMU` (µ-law) or `PCMA` (A-law). Falls back to the other G.711 codec if needed. OPUS and G.722 are not used. |
| **SIP ptime (ms)** | `20` | Packet interval: `10`, `20`, `30`, or `40` (other values fall back to `20`). |
| **SIP RTCP** | On | Sends RTCP sender reports on the RTP port + 1. |
| **SIP source learning** | On | Adapts outbound audio to the panel's actual RTP port on the registrar IP (symmetric RTP). Turn off to always send to the offered port. |
| **Hang up after view closed (s)** | `3` | Grace period before hanging up after you close the camera view (`0` hangs up immediately). Stopping Talk mid-call mutes the mic without hanging up. |
| **Max call length (s)** | `180` | Maximum call duration (`0` disables the limit). |
| **Release call by state on door open** | Off | By default, unlocking a door during a ring sends "cancel". |

For protocol-level details on SIP registration, RTP packetization, and audio routing, see [docs/indoor-emulation.md](docs/indoor-emulation.md).

</details>

## Local HTTP/HTTPS API (optional)

Off by default. Useful for custom mobile/web apps, Home Assistant, Shortcuts, or scripts that need live events, door control, or live video and two-way audio:

- **Loopback-only by default:** Listens on `127.0.0.1:18789` on new installs. Enable **Expose API to local network** to bind to your server's LAN IP.
- **Optional TLS on port `18789`:** Enable TLS (auto-generated self-signed SAN certificate or custom cert/key) so browsers allow microphone access (`getUserMedia`) over your LAN.
- **Scoped Bearer tokens:** Create named tokens with `read`, `control`, `unlock`, `talk`, or `admin` scopes in Settings. Tokens are shown once and stored as SHA-256 hashes. `/health` requires no token.
- **Endpoints:** Live status (`GET /api/v1/status`), snapshots and recent events with pictures, real-time Server-Sent Events (`GET /api/v1/events`), call and lock controls (`POST /api/v1/call/*`, `POST /api/v1/locks/{id}/unlock`), and **WebRTC live video relay + unified two-way audio** (`POST`/`DELETE /api/v1/webrtc/sessions`, automatically routing SDK when idle and SIP when ringing, with HomeKit talk priority).
- **Built-in `/test` UI:** A minimal, mobile-friendly reference client served at `/test` that talks exclusively to `/api/v1/*` with a Bearer token.

See [docs/api/README.md](docs/api/README.md) and [docs/api/openapi.yaml](docs/api/openapi.yaml) for the full API reference and TLS setup guide.

## Known limitations

- **Startup alarm filter (15 seconds):** When the plugin connects or reconnects to the doorbell's alarm channel, Hikvision stations often replay old undelivered events. To avoid false alerts, the plugin ignores timestamped events older than 30 seconds (and all untimestamped motion events) for 15 seconds after arming. A real event during that 15-second window can be missed.
- **Brief audio gaps during slow commands:** All SDK calls share one worker thread. Normal background polling adds negligible jitter, but if the doorbell is slow or unreachable during a call (for example, during a door command or reconnect), you may hear a brief gap while missed frames are skipped so audio stays in real time. See [docs/DESIGN.md](docs/DESIGN.md) and [docs/SPIKE.md](docs/SPIKE.md) for timing measurements.
- **Crash and hang recovery:** If an SDK call hangs for 30 seconds or the SDK worker crashes, the plugin asks Scrypted to restart it. To prevent a restart loop, it pauses automatic restarts after **3 failures within 10 minutes** until you click **Resume automatic restarts** in plugin settings or reload the plugin.

## Hikvision SDK and legal note

- **Plugin code:** Licensed under **Apache-2.0** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).
- **HCNetSDK binaries:** Hikvision's proprietary software and **not** Apache-2.0. Hikvision's terms do not permit redistribution, so the binaries are **not committed to this git repository**.
- **How to supply the SDK:** Download the Linux **Device Network SDK** from Hikvision, unpack it where Scrypted can read it (for example `/server/volume/hcnetsdk`), and point **SDK folder** in plugin settings to its `lib` folder. The plugin checks for the SDK in this order:
  1. The **SDK folder** setting
  2. The `HIKSDK_PATH` environment variable
  3. Bundled path `fs/vendor/hcnetsdk/<linux-arm64|linux-x64>` (if you built a private bundle with `scripts/vendor-sdk.sh`)
  4. `/opt/hikvision-sdk`

  A folder is accepted only if it matches your CPU architecture and contains `libhcnetsdk.so`, `HCNetSDKCom/`, `libhpr.so`, `libHCCore.so`, `libcrypto.so`, and `libssl.so`. Plugin settings show which folder was selected and why others were skipped.
- **Security note on older SDK copies:** Older HCNetSDK packages bundle end-of-life OpenSSL (`1.1.1i` on arm64, `1.0.2t` on x64). They are used only for the local connection to your doorbell. Do not expose port `8000` to the internet, and prefer a newer SDK download from Hikvision when available.

## Development

```sh
npm install
scripts/vendor-sdk.sh /path/to/Hikvision-Addons/hikvision-doorbell   # optional: stage SDK locally (verified via scripts/vendor-sdk.sha256)
npm run check        # typecheck, lint, format check, unit tests
npm run build        # outputs out/plugin.zip
```

- **Unit tests** use a scripted fake SDK host and recorded DS-KV9503 payloads (`test/fixtures/`), with no SDK or network required.
- **Integration test (`npm run itest`)** is read-only against a real doorbell (`HIK_HOST` and `HIK_PW` via environment variables).
- **Architecture and code layout:** `src/sdk/` (FFI bindings, structs, worker), `src/session.ts` (login/backoff), `src/talk.ts` (voice talk), `src/events.ts` (alarm decoding), `src/door.ts` and `src/call-control.ts` (actions), `src/migration.ts` (import), and `src/doorbell.ts` / `src/main.ts` (Scrypted devices). See [docs/DESIGN.md](docs/DESIGN.md) for the full architecture.
