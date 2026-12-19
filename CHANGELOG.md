# Changelog

## 0.2.0 — unreleased

- **Local API WebRTC video relay & unified two-way audio** (`POST /api/v1/webrtc/sessions`,
  `DELETE /api/v1/webrtc/sessions/{id}`): pure-TypeScript `werift@0.29.4` (zero
  native addons), full-ICE LAN-only SDP offer/answer, shared RTSP→RTP fan-out hub
  (preferring Scrypted prebuffer rebroadcast with zero video transcoding), PCMU
  passthrough with audio-only Opus→PCMU fallback, dedicated `talk` scope (included
  in `admin`), unified idle-SDK / ringing-SIP audio routing with single-owner
  lease arbitration (HomeKit always preempts API talk; `409 talk_busy` on
  contention; `SipCallSession` viewer registration), and SSE `talk` events.
- **Local API TLS (HTTPS) on port 18789:** optional TLS with either custom PEM
  cert/key paths or an auto-generated, storage-persisted ECDSA P-256 SAN
  certificate (never logging private keys) so LAN browsers can use `getUserMedia`.
- **Polished mobile-friendly `/test` reference UI:** responsive 16:9 WebRTC live
  video, mic toggle + touch-friendly Push-to-Talk, talk owner/route badge,
  HTTPS/mic warning banner, live SSE events via `fetch()` Bearer streaming, call
  controls, and door unlock confirmation — strictly using `/api/v1/*`.


Indoor-station emulation, a local HTTP API, and ISAPI transport choices. Not
published; local build for review.

- SIP call audio is now plugin-owned G.711 RTP (Asterisk-style): 20 ms
  frames, one SSRC for the call, silence when Talk is muted, RTCP on
  rtp+1, inbound packets only from the registrar, optional source
  learning, and a timestamp catch-up after a send stall. The 200 OK
  honours the offered PCMU/PCMA payload type. The HomeKit view stays on
  doorbell RTSP (no SIP playback switch, no `refreshAt` / VideoCamera
  emit unless stream options really changed). Press #7 on a KV9503
  reached the panel at ~50 packets/s and hung up with BYE 200 /
  `callStatus=idle`.
- **Call audio path** defaults to **SIP media** for new installs; a
  stored **SDK talk** value is kept. SIP codec (PCMU/PCMA), ptime
  (10/20/30/40), RTCP, and source learning are settings with validation.
- **Lock count** (0 = auto) caps how many lock and contact children are
  created from the station door range. Unlock is still SDK then ISAPI;
  each lock keeps its relay open time and auto re-lock delay.
- The local API bind-address text setting is replaced by **Expose API
  to local network** (off for new installs: bind 127.0.0.1). When on,
  the listener binds the host LAN IPv4 (same detection as SIP Contact),
  or 0.0.0.0 if none can be found, with a warning. Token auth is still
  required. Migration keeps LAN access for existing installs: a stored
  non-loopback bind, or any prior device storage with a blank/auto bind,
  is treated as on. An explicit loopback bind stays off. The same rule
  applies to **Call audio path**: existing installs that never saved it
  keep SDK talk; only new installs default to SIP media.
  A previously saved bind of 0.0.0.0 now enables expose and binds a
  single detected LAN IP rather than every interface; clients on other
  interfaces lose access. Detection prefers an explicit stored IPv4
  (for example 192.168.1.50), then the interface that carries the default
  route, and skips docker, veth, br-*, tun, and wg interfaces.
  Hang-up, `/health`, `/status`, `/answer`, `/unlock` and the `/test`
  page, and structured errors are unchanged in behaviour.

- Optional indoor SIP UA: REGISTER as the configured indoor number (default
  10010110001) to the doorbell's registrar (default port 5065), ring on INVITE,
  answer with 200 OK + SDP (OPUS/16000 or PCMU, H.264 recvonly) and an FFmpeg
  RTP bridge, hang up with BYE. Off by default. See docs/indoor-setup.md.
- Ring detection adds **Indoor SIP** and **Indoor SIP and SDK**. A call-status
  poll of idle does not clear a SIP ring.
- ISAPI can use the SDK tunnel, direct HTTP, or the SDK with HTTP fallback
  (fallback only after a transport/SDK failure, not an ISAPI error document).
- Local `/api/v1` HTTP/JSON API, **off by default**. The bind address is
  configurable (empty/auto uses the LAN IP; `0.0.0.0` is an explicit opt-in).
  Named tokens are created in Settings, shown once, stored as a sha256 hash and
  prefix, and scoped (`read`, `control`, `unlock`, `admin`). Unauthenticated
  loopback, if enabled, is read-only. POSTs require `Content-Type:
  application/json`. CORS is an allow-list (empty by default). Host headers
  must be an IP, localhost, or a configured name. Unlock logs the token name
  and client IP. Revoked tokens lose their SSE streams. OpenAPI 3.1: docs/api/.
- Hang-up is a configurable chain: SIP 603 Decline while ringing or BYE after
  answer, then ISAPI `PUT /ISAPI/VideoIntercom/callSignal`, then SDK
  call-control, then a SIP retransmit. Each step is verified (incoming BYE/CANCEL
  or `callStatus` idle — never `unknown`, and never a leftover remote-ended flag)
  and logged to SSE and the recent-events log. The API response includes `method`
  and `verified`. Local ring/session state is always cleared. The order is
  de-duplicated; a total deadline and per-call timeouts are settings. ISAPI is
  skipped when its transport is unavailable; a device error document (`statusCode`
  other than 1) is a failure.
- SIP is accepted only from the registrar IP. CANCEL/BYE must match the current
  Call-ID (else 481). A second INVITE while busy is 486. SDP media destinations
  must equal the registrar IPv4. API answers without a talk session send silence.
  HTTP ISAPI uses Digest only (Basic is an explicit opt-in) and does not fall
  back for writes.
- HomeKit has no Answer action, so a **SIP answer trigger** setting chooses what
  answers a ringing INVITE: **Talk button** (default, `startIntercom`), **Open
  view** (`getVideoStream` also answers, silence until talk), or **Never**
  (local API only). During an active SIP call the HomeKit view plays inbound
  SIP audio/video instead of RTSP, and a late talk-button press attaches the
  microphone to the existing RTP send path. Press #1 sent no INVITE 200 OK;
  HomeKit opened RTSP only.
- Stopping Talk during a SIP call mutes the microphone (silence on SIP RTP)
  and does not hang up; pressing Talk again reattaches the mic. The call
  hangs up after the last view/stream has been closed for **Hang up after
  view closed (s)** (default 3; a restart within the grace period keeps the
  call), when **Max call length (s)** is reached (default 180; 0 disables),
  when the panel sends CANCEL or BYE, or when the local API hangs up.
- Press #2 answered the INVITE (200 OK + OPUS/16000, ACK received) but
  two-way talk was silent. The 200 OK now prefers PCMU (G.711 µ-law)
  when the offer includes it; the panel's RTSP audio is G.711 µ-law, and
  OPUS was accepted in signaling but produced no talk. Outbound FFmpeg
  sends RTP to a loopback relay so the packet leaves from the UDP port
  advertised in the 200 OK (symmetric RTP). Mute silence is generated
  with `-re` so it is not flooded at 100x realtime. Every call end
  (BYE, CANCEL, grace, max length, API, error) stops the RTP bridge,
  waits for talkback FFmpeg to exit, and SIGKILLs leftovers; an idle
  watchdog reaps any that escape. After answering, getVideoStream
  returns SIP playback with prebuffer disabled and asks HomeKit to
  refresh so the view is not stuck on doorbell RTSP.
- Press #3 answered with 200 OK + PCMU/8000 (ACK received) and the RTP
  bridge saw inbound and outbound packets, but two-way talk still failed
  in HomeKit during the SIP call (it worked again once the call ended,
  via SDK talk). `sipPlaybackMediaOptions` had set `refreshAt: Date.now()`
  on every `getVideoStream`, which retriggered the stream continuously,
  created a new SIP playback SDP/port each time, and left hang-up stream
  watchers open so the view-closed grace period never fired. The panel
  sent BYE after about 90 s. Playback input is now created once per call,
  the SIP stream uses a distinct id with a single refreshAt from answer,
  and the hang-up watcher is not restarted on every view request. The
  default **Hang up after view closed (s)** is 3 (was 10). Press #4 could
  not answer on HomeKit: startIntercom never ran and no INVITE 200 OK was
  sent (the panel CANCEL'd after ~20 s). `refreshAt: Date.now()` made the
  prebuffer mixin reschedule with a delay of about -30000 ms, then NaN
  after the call ended, tight-looping getVideoStream. SIP playback no
  longer sets refreshAt or a new stream id; getVideoStreamOptions stays
  the camera streams, and onDeviceEvent is used to switch media.
- Press #5 (20:33 IST, ab166df): HomeKit answered (INVITE 200 OK + PCMU
  sendrecv) but talk did not play at the panel, and the 3 s view-closed
  hang-up did not run (the panel sent BYE ~42 s after answer). The first
  talk input (`rtsp://127.0.0.1:43055`) failed to open, so the send path
  muted to `anullsrc` for ~33 s; a later attach did send Opus→PCMU for
  about 5 s. Outbound RTP was only 390 packets for the whole call. The
  hang-up watcher never fired because prebuffer held the SIP playback
  stream. **Call audio path** (default **SDK talk**) now answers with a
  signaling-only 200 OK (`a=inactive`, Hikvision session attributes, and
  `a=ptime:20`) and uses `NET_DVR_StartVoiceCom` for two-way audio; the
  view stays on RTSP. **SIP media** keeps the RTP bridge (20 ms PCMU
  packets). Hang-up after view closed is inferred from Talk stopping,
  ignoring a stop immediately after start (Press #5). The SIP Call-ID
  cannot be passed into the SDK voice APIs.
- The virtual ISAPI server remains phase 2 (interface only).

## 0.1.2 — unreleased


Fixes from the 0.1.1 review. Not published; local build for review.

- SIGTERM shutdown finishes within 800 ms, because Scrypted sends SIGKILL about 1 s
  after SIGTERM.
- A closed door contact counts as Locked only after the new *Relay open time* (default
  5 s) since the last unlock, without an "always open" command and without a pending or
  failed auto re-lock. A failed re-lock stays Unlocked, logs an error and shows FAILED in
  the lock's settings (R1).
- After 3 SDK failures within 10 minutes the plugin stops requesting restarts and shows
  STOPPED in its settings until you press *Resume automatic restarts* or reload it (R2).
- The replay window starts when arming completes, and a failed clock re-read keeps the
  last good clock (R3).
- Call status is polled during talk again (every 2 s, 800 ms timeout, 10 s after a
  failure), so hang-ups and new rings are seen; the N6 frame skip stays (R4).
- The serial-number test also runs in the source archive, which has no .git (R5).

## 0.1.1 — unreleased

Fixes from the 0.1.0 review. Not published; local build for review.

- Ring detection defaults to **Alarm events + call status polling**, and imports set it
  too, because the KV9503 has not been seen sending the SDK ring alarm (S1).
- Replayed events are judged only during a 15 s window after each arm (and after the SDK
  re-arms on its own). Outside it every event is live, so a DST change or NTP jump can no
  longer drop events (S2). All motion is ignored in the window (N3).
- The doorbell clock is read between login and arming. If it cannot be read, timestamped
  events in the window are dropped (S3).
- A hung or dead SDK worker is no longer replaced in-process. The plugin tries a 2 s
  Logout/Cleanup, logs `HCNetSDK FAILURE` and asks Scrypted to restart it (S4).
- `unlock()` cancels a pending auto re-lock first (N1).
- Shutdown closes alarm channels, logs out, runs NET_DVR_Cleanup and only then frees the
  koffi callbacks. The provider releases its doorbells and closes the SDK host before a
  restart and on SIGTERM (N2).
- A closed door contact reports the lock Locked when no re-lock is pending (N4).
- The doorbell serial number is removed from docs/SPIKE.md and the tests (N5).
- Talk skips stalls over 200 ms instead of bursting stale audio, and call-status polling
  pauses during talk; the README documents the measured limitation (N6).
- README: Cutover section, replay window, and the end-of-life OpenSSL in the bundled SDK.

## 0.1.0 — unreleased

First version. Not published; local build for review.

- Doorbell over Hikvision HCNetSDK: SDK two-way talk (G.711, 20 ms frames, paced in
  the SDK worker), SDK alarm channel for ring / motion / door / tamper events, SDK
  snapshots, SDK reboot. Video stays on RTSP.
- Door locks open through the SDK gateway command, with ISAPI over the SDK as a
  fallback. Auto re-lock defaults to 4 seconds. No lock command at startup.
- Call control (answer, hang up, cancel, release by call state) over the SDK.
- All SDK calls run in one worker thread; a hung or crashed worker is restarted and
  every doorbell reconnects (changed in 0.1.1: the plugin restarts instead).
- Wrong passwords are never retried, so the doorbell account is not locked.
- Imports settings from an @vityevato/hikvision-doorbell device (read-only) or from
  a settings export.
- Bundles HCNetSDK for linux-arm64 and linux-x64 (Hikvision proprietary files; see
  fs/vendor/hcnetsdk/NOTICE), with an override for your own SDK folder.
- Not included: SIP, Windows and macOS.
