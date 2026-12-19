# Hikvision Doorbell (SDK) for Scrypted

> **Main goal: Hik-Connect keeps working.** Unlike setups that take over the doorbell's SIP
> proxy and break Hik-Connect, this plugin registers with the doorbell as an indoor station.
> Hik-Connect keeps ringing and working at the same time as Scrypted and HomeKit.

`@yalihart/hikvision-doorbell-sdk` is a Scrypted plugin for Hikvision video intercoms. It
uses Hikvision's **HCNetSDK** (device port 8000) for talk, events, door control and call
control. Video stays on RTSP.

It is a rewrite of the transport layer of
[@vityevato/hikvision-doorbell](https://github.com/vityevato/scrypted) by Roman Sokolov.
The settings, the lock, contact-sensor and tamper devices, the ACS event codes, and the
call-release logic all come from that plugin (Apache-2.0; see NOTICE).

> **Status: 0.2.0, not published.** This is a local build for review. Do not install it
> until it has passed review. Do not publish or push until that review is done.

## Why the SDK

ISAPI two-way audio on these stations needed workarounds, and they still broke: sessions
left open, the channel busy, wrong codecs. The SDK's voice talk is the path Hik-Connect
itself uses. On a DS-KV9503-WBE1 it sent 75 of 75 frames at a steady 20 ms with no failures
(see docs/SPIKE.md).

| Feature | How |
|---|---|
| Video | RTSP `/ISAPI/Streaming/channels/<ch>01` and `<ch>02` |
| Two-way audio | **SIP media** (default for new installs): G.711 RTP, 20 ms frames, one SSRC for the call, like an indoor station. **SDK talk** remains a setting for when no SIP dialog is holding the voice channel. |
| Ring, motion, door contact, tamper, unlock events | SDK alarm channel |
| Snapshot | SDK `CaptureJPEGPicture_NEW` (Scrypted falls back to the prebuffer) |
| Open / lock door | SDK gateway control, then ISAPI over the SDK as a fallback |
| Answer / hang up / cancel / release call | SDK call signal, or indoor SIP 200 OK / BYE when emulation is on |
| Indoor ring (optional) | SIP REGISTER to the doorbell registrar (default :5065) and INVITE |
| Local HTTP API | `/api/v1` on port 18789, named scoped tokens; binds 127.0.0.1 unless **Expose API to local network** is on |
| Reboot | SDK |

## Setup

1. Install the plugin in Scrypted. It needs Linux on arm64 or x64 (glibc). The official
   Docker image and a Raspberry Pi 4/5 with 64-bit OS both work.
2. In the plugin, choose **Add device**:
   - **Import settings from**: pick your existing @vityevato/hikvision-doorbell doorbell
     to copy its host, login, motion and lock settings. The old device is only read; it
     keeps working, so you can switch back at any time.
   - Or choose **Nothing** and enter the IP address, username and password.
3. Pair the new doorbell with HomeKit. It is a new accessory, so you pair it once.
4. When you are happy with it, disable or remove the old doorbell yourself.

The plugin connects to the doorbell on port 8000 (the SDK port, enabled by default on
Hikvision stations). RTSP uses port 554.

## Cutover

Moving from @vityevato/hikvision-doorbell to this plugin:

1. Add the new doorbell with **Import settings from** (step 2 above). The old plugin and
   device are only read, never changed.
2. Pair the new doorbell with HomeKit and check that rings, video, talk and the locks work.
3. **Remove the old doorbell's HomeKit exposure** (turn HomeKit off for it in Scrypted, or
   remove it from the Home app). Otherwise HomeKit shows two doorbells, two sets of locks,
   and every ring twice.
4. **Do not run both auto re-locks.** If the old plugin's lock still has auto re-lock on,
   both plugins send a lock command after every unlock, each on its own timer. Turn the
   old one off (or disable the old device) before relying on this one.
5. When you are happy, disable or remove the old plugin yourself. Until then you can
   switch back at any time.

## Settings

**Doorbell**

| Setting | Default | Notes |
|---|---|---|
| IP address, Username, Password | — | The password is never shown again or logged. |
| SDK port | 8000 | |
| RTSP port | 554 | |
| Camera channel | 1 | Streams `<ch>01` (main) and `<ch>02` (sub). |
| Ring detection | Alarm events + call status polling | Polls `callStatus` once a second, because the KV9503 has not been seen sending the SDK ring alarm. Imports use this too. "Alarm events" alone saves the polling. **Indoor SIP** / **Indoor SIP and SDK** use a local INVITE; a poll of idle does not clear a SIP ring. |
| Answer when talk starts | Off | Off, SDK call-signal, or Indoor SIP (200 OK with SDP and an RTP bridge). |
| SIP answer trigger | Talk button | What answers a ringing INVITE (HomeKit has no Answer action): Talk button, Open view (silence until Talk), or Never (local API only). |
| Call audio path | SIP media | Default for **new** installs. SIP media sends HomeKit Talk as G.711 RTP. SDK talk answers with `a=inactive` and uses `NET_DVR_StartVoiceCom` (fails with error 31 while a SIP dialog holds the voice channel). A stored value is kept. An existing install that never saved this setting keeps SDK talk. |
| SIP codec | PCMU | PCMU (µ-law) or PCMA (A-law). The offer must list the chosen codec; otherwise the other G.711 type is used. OPUS and G.722 are never answered. |
| SIP ptime (ms) | 20 | 10, 20, 30, or 40. Other values fall back to 20. |
| SIP RTCP | on | Sender reports on the RTP port + 1. |
| SIP source learning | on | Retarget outbound talk to the panel's actual RTP source port (same registrar IP). Turn off to always send to the offered port. |
| Hang up after view closed (s) | 3 | Grace period after the last view/Talk stop. 0 hangs up immediately. |
| Max call length (s) | 180 | 0 disables the limit. |
| Release call by state on door open | off | Otherwise a door opened during a ring sends "cancel". |
| Extra devices | — | Locks, Contact Sensors, Tamper Alert. |
| Lock count | 0 (auto) | 0 uses the door range the station reports. 1–16 caps how many lock and contact children are created (the station maximum still applies). |
| Motion timeout (seconds) / Motion events needed | 10 / 1 | |
| Treat generic event (0,0) as motion | off | For stations that report motion only as ACS 0,0. |
| Debug logging | off | Logs every decoded alarm. |

**Lock**: each door gets a child lock (`<doorbell>-lock-<n>`). Unlock goes
through the SDK gateway, then ISAPI if the SDK command is not supported. *Lock count*
(default 0 / auto) uses the door range the station reports; 1–16 caps that range.
*Auto re-lock after unlock (seconds)* defaults to **4**. Blank means the
default and 0 turns it off. When it fires, the plugin sends a real lock command.
Imported locks keep the delay they had in the old plugin. Each lock also has *Relay
open time* (default 5 s, match the station's door open duration). The lock shows **Locked**
when the station reports it locked, or when the door contact reports closed after the
lock's *Relay open time* (default 5 s, match the station's door open duration) with no
"always open" command, no pending re-lock and no failed re-lock. A failed re-lock keeps
the lock Unlocked with an error and a FAILED status in its settings. With re-lock off and
no door contact, nothing tells the plugin the relay closed again, so the lock stays
Unlocked in HomeKit until you lock it.

**Plugin**: *SDK folder (optional)*. Use your own HCNetSDK instead of the bundled one.


**Indoor station** (off by default). See [docs/indoor-setup.md](docs/indoor-setup.md): provision the indoor entry and set the button's Call Number to room `1`. The registration password is never shown again or logged.

**Local API** (off by default). When enabled, the listener binds **127.0.0.1** (this host only) unless **Expose API to local network** is on. That toggle (off for new installs) binds the host's LAN IPv4, using the same detection as the SIP Contact address. If no LAN address can be found, it binds `0.0.0.0` (every interface) so the API is still reachable, and a warning is logged. A previously stored bind address other than loopback (for example a LAN IP) is treated as on. So is an existing install whose bind was never saved (empty or auto), which used to listen on the LAN IP. Only a truly new install defaults to off. An explicit loopback bind stays off. Token auth is still required either way. Create named tokens in Settings (`read`, `control`, `unlock`, `admin`); the full token is shown once and stored as a sha256 hash. Unauthenticated loopback, if enabled, is read-only. `/health` never needs a token. `/status` reports registration and call state (`idle` / `ring` / `onCall`). POST `/answer`, `/hangup` and `/unlock` require a token and return structured JSON errors (`code`, `message`). Hang-up tries SIP BYE/CANCEL, then ISAPI `callSignal`, then SDK call-control, then a SIP retransmit, and reports `method` and `verified`. A `/test` page is served from the plugin bundle. See [docs/api/README.md](docs/api/README.md).



## Call audio

During an answered indoor SIP call, two-way talk can take one of two paths:

- **SIP media** (default for new installs). The 200 OK advertises G.711 (`PCMU` by default, or `PCMA`), `a=sendrecv`, and `a=ptime:20`. The plugin packetizes 20 ms frames itself (FFmpeg only encodes raw G.711 to stdout). One SSRC and a continuous sequence/timestamp last for the whole call, including mute and mic re-attach. Silence is sent when Talk is off. RTCP sender reports go out on the RTP port + 1. Inbound RTP is accepted only from the registrar IP; the send port can be learned from the panel (symmetric RTP). The HomeKit camera view **stays on doorbell RTSP**.
- **SDK talk**. The 200 OK is signaling-only (`a=inactive`) and two-way audio uses `NET_DVR_StartVoiceCom`. This is the path that works when there is no SIP dialog. While a SIP call holds the voice channel, the SDK returns error 31 (`NET_DVR_DVRVOICEOPENED`).

Closing the camera view (inferred from Talk stopping, because the prebuffer mixin hides stream disconnects) hangs up the SIP call after **Hang up after view closed**. Stopping Talk mid-call mutes the microphone (silence on SIP RTP) and does not hang up.

### HomeKit Talk caveat

HomeKit has no Answer action. The plugin answers a ringing INVITE when you press Talk (the default trigger) or, if configured, when the camera view opens. Upstream, HomeKit only calls `startIntercom` after it has already received valid talkback RTP on `audioReturn`. Tapping Talk on a **notification** can therefore show a Talk UI without the plugin ever entering `startIntercom`. Use Talk from the open camera view, or answer with the local API. After a SIP call has already hung up, a later Talk press while idle uses the SDK talk path.

## Events

The doorbell emits:

- **Ring** on the doorbell `BinarySensor` (Indoor SIP INVITE, SDK/ISAPI call status, and/or alarm, depending on *Ring detection*).
- **Call state** `ring` / `onCall` / `idle` (indoor UA, also on `/status` and the local API SSE stream).
- **Unlock**, **door contact**, **tamper**, and **motion** when those devices exist and the station reports them.

After the alarm channel is armed, the station may replay events it could not deliver. For 15 seconds the plugin ignores events more than 30 seconds old (see Limitations). *Publish access events to Scrypted* (on by default) also raises unlock, door and motion details on the doorbell device; the local API SSE stream is always available. The recent-event log size and whether it persists are settings.

## The HCNetSDK

The plugin looks for the SDK in this order:

1. The plugin's **SDK folder** setting.
2. The `HIKSDK_PATH` environment variable.
3. The bundled copy: `fs/vendor/hcnetsdk/<linux-arm64|linux-x64>`.
4. `/opt/hikvision-sdk`.

The bundled SDK ships its own OpenSSL: **1.1.1i** for arm64 and **1.0.2t** for x64. Both
versions are end-of-life and get no security fixes. They are only used by the SDK for its
connection to the doorbell on your local network, but do not expose port 8000 to the
internet, and prefer your own newer SDK download when one is available.

A folder is only used if it contains `libhcnetsdk.so`, `HCNetSDKCom/`, `libhpr.so`,
`libHCCore.so`, `libcrypto.so` and `libssl.so`, and if the library matches the CPU. The
plugin settings show which folder was chosen and why others were skipped.

To use your own copy, download the "Device Network SDK" for Linux from Hikvision, unpack it
somewhere the Scrypted server can read (for example `/server/volume/hcnetsdk`), and enter
the `lib` folder in **SDK folder**. The plugin restarts to load it.

All SDK calls run in one worker thread. A wrong password is never retried, so the doorbell does not lock the
account. Fix the password and the plugin connects again.

### If the SDK hangs or crashes

If an SDK call has not returned after 30 seconds, or the SDK worker dies, the plugin does
not try to start the SDK again inside the same process, because HCNetSDK's state there can
no longer be trusted. Instead it:

1. asks the SDK to log out of every doorbell and run `NET_DVR_Cleanup`, waiting at most
   2 seconds (a truly stuck SDK will not answer, and is then abandoned);
2. logs an error starting with `HCNetSDK FAILURE` in the plugin console;
3. asks Scrypted to restart the plugin (`deviceManager.requestRestart()`).

Until the restart, doorbell commands fail with "waiting for the plugin restart".

To avoid a restart loop, the plugin remembers these failures across restarts. After
**3 failures within 10 minutes** it stops asking for restarts. The plugin's **SDK**
setting and each doorbell's settings then show `STOPPED: HCNetSDK failed 3 times…`, and
the log says the same. It stays stopped until you press **Resume automatic restarts** in
the plugin settings or reload the plugin yourself.

## Limitations

- Linux arm64 and x64 only. No Windows, macOS, Alpine/musl or 32-bit ARM.
- Indoor SIP is optional and off by default. When it is on, the plugin registers as the
  configured indoor number and can answer INVITEs. Tested on a DS-KV9503-WBE1 (firmware
  V2.3.13): ring, SIP-media two-way talk at ~50 packets/s, hang-up by view close (BYE 200,
  `callStatus=idle`), locks, and the local API. Other KV/KD stations should work, but
  their event payloads have not been recorded.
- Talk timing and blocking SDK calls. The 20 ms talk clock runs in the same worker thread
  as every other SDK call, and most SDK calls are synchronous. While one runs, no voice
  frames leave. Measured with `scripts/measure-stall.ts` (x64 SDK, box): a refused login
  blocks for about 1 ms; a login to an unreachable address blocks for 5,005 ms. Earlier
  measurements on the Pi put ISAPI reads such as call status at about 10–20 ms, which the
  clock's catch-up absorbs (jitter, no gap). A stall longer than 200 ms is a gap you hear:
  the missed time is skipped (250 frames after a 5 s stall) so talk resumes in real time
  rather than bursting stale audio. Call-status polling keeps running during talk, so a
  hang-up at the station clears HomeKit's ringing and a new ring is seen, but every 2 s
  instead of every second, with an 800 ms timeout, and every 10 s after a failed poll.
  Measured with the same pacer code: a 9 ms or 47 ms poll (the range of ISAPI reads on the
  Pi) leaves the clock at most 1–3 frames behind with nothing skipped; a poll that runs
  into the 800 ms timeout costs one 800 ms gap (39 frames skipped). That the SDK stops
  blocking at the ISAPI timeout is assumed from the SDK's documentation, not tested
  against a hung doorbell. Door commands and reconnects during talk can still cause a gap
  when the doorbell is slow to answer.
- After the alarm channel is armed, the station replays events it could not deliver
  (seen 2–12 s after arming). For 15 seconds after each arm (and after the SDK re-arms on
  its own after a drop) the plugin reads the doorbell's clock and ignores events more than
  30 seconds old. Outside that window every event is treated as live, so clock changes
  (daylight saving, NTP corrections) cannot hide events. If the clock cannot be read, all
  timestamped events in the window are ignored; once one read has worked, a failed
  re-read keeps using the last good reading. The window starts when arming completes. Motion carries no timestamp, so all motion
  in the window is ignored. A real event in those 15 seconds can therefore be missed.

## Legal note

The plugin's own code is licensed under Apache-2.0 (see LICENSE and NOTICE).

**The bundled HCNetSDK files are not.** They are Hikvision's proprietary software.
Hikvision's terms of use do not allow them to be redistributed. They are included because
the owner of this plugin chose to bundle them for his own use; see
`fs/vendor/hcnetsdk/NOTICE`. If you share or publish this plugin, you take on that question
yourself. The safe alternative is to remove `fs/vendor/hcnetsdk/linux-*` and have each user
point **SDK folder** at their own download from Hikvision.

In the git repository the binaries are not committed. Run
`scripts/vendor-sdk.sh <folder with lib-aarch64 and lib-amd64>` before building; it checks
the files against `scripts/vendor-sdk.sha256`.

## Development

```sh
npm install
scripts/vendor-sdk.sh /path/to/Hikvision-Addons/hikvision-doorbell   # bundled SDK
npm run check        # typecheck, lint, format check, unit tests
npm run build        # out/plugin.zip
```

- Unit tests use a scripted fake SDK host and alarm payloads recorded from a real KV9503
  (`test/fixtures/`). They never load the SDK or touch the network.
- `npm run itest` is a **read-only** integration test against a real doorbell. It logs in,
  reads device info, clock, call status, door capabilities and talk encoding, listens for
  alarms, then logs out. It needs `HIK_HOST` and `HIK_PW` in the environment; the password
  is read from the environment only.

Code layout: `src/sdk/` holds the FFI bindings, struct layouts, the worker and its host.
`src/session.ts` handles login and backoff, `src/talk.ts` voice talk, `src/events.ts` alarm
decoding, `src/door.ts` and `src/call-control.ts` the device actions, `src/migration.ts`
the import, and `src/doorbell.ts` and `src/main.ts` the Scrypted devices. docs/DESIGN.md
explains the design.
