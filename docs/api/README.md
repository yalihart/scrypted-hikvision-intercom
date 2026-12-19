# Local HTTP API

The plugin serves an HTTP/JSON API at `/api/v1` so you can build local apps
(Home Assistant restful sensors, a workshop dashboard, a small script) without
going through the cloud.

The OpenAPI 3.1 description is in [openapi.yaml](openapi.yaml).

## Bind address and port

The API is **off by default**. When you enable it, the listener binds
**127.0.0.1** (this host only). Turn on **Expose API to local network** to
bind the host's LAN IPv4 (the same address used for the SIP Contact). If
no LAN address can be found, the listener binds `0.0.0.0` so the API is
still reachable on the LAN, and a warning is logged. Token auth is still
required. The default port is **18789**. A previously stored bind address
other than loopback, or an existing install whose bind was never saved,
is treated as expose-on. Only a truly new install defaults to off.

A later virtual ISAPI server (phase 2) is designed to sit beside this API on
the same listener. It is not started in 0.2.0.

## Tokens and scopes

Tokens are created in the plugin **Settings** (Local API → Tokens):

1. Enter a name (for example `Home Assistant`) and the scopes you need.
2. Click **Create token**.
3. Copy the token from the read-only notice. This is the only time the full
   value is shown. It is not stored. Click **I have copied this token** (or
   reload the plugin) to hide it.
4. Listings show the name, prefix (`hik_` + 8 hex characters), scopes, created
   time and last used time. **Rotate** issues a new secret (the old one stops
   working immediately). **Revoke** deletes the token.

Plugin storage keeps only a **sha256 hash** and the prefix, never the token.
The API compares hashes with `crypto.timingSafeEqual`. Tokens are never written
to the console.

| Scope | Endpoints |
|---|---|
| `read` | `GET /status`, `/events`, `/events/recent`, `/events/{id}/picture`, `/snapshot`, `/stream`, view-only `POST /webrtc/sessions` (`recvonly`), `DELETE /webrtc/sessions/{id}` |
| `control` | `POST /calls/current/answer`, `/reject`, `/hangup` |
| `talk` | Two-way audio over WebRTC (`POST /webrtc/sessions` with `audio: "sendrecv"`; also requires `read`) |
| `unlock` | `POST /locks/{id}/unlock` (body must still be `{ "confirm": true }`) |
| `admin` | Every scope above |

A request with no token, or a token whose hash does not match, returns **401**.
A valid token that is missing the scope returns **403**.

**Allow unauthenticated loopback** is off by default: clients on `127.0.0.1`
and `::1` also need a token. If you turn it on, loopback clients without a
token may only **read**. Unlock, answer, reject and hangup still require a
token. `GET /health` never requires a token and returns `{ "ok": true }` only.

Every `POST` must send `Content-Type: application/json`. CORS origins are an
allow-list (empty by default; there is no wildcard). The `Host` header must be
an IP literal, `localhost`, or a name listed in **API allowed Host names**.

## curl

Replace the host, port and token. The examples use `192.168.1.50` as the Scrypted
host (Asia/Jerusalem network used in development).

```bash
# Liveness (no token)
curl -sS http://192.168.1.50:18789/api/v1/health

# Status (read)
curl -sS -H "Authorization: Bearer $TOKEN" \
  http://192.168.1.50:18789/api/v1/status

# Recent unlocks since a timestamp
curl -sS -H "Authorization: Bearer $TOKEN" \
  'http://192.168.1.50:18789/api/v1/events/recent?type=unlock&limit=20&since=2026-11-24T13:00:00.000Z'

# Answer the current ring (control). Safe to retry: already-answered is 200.
# Without a HomeKit talk session the plugin sends silence, not a microphone.
curl -sS -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  http://192.168.1.50:18789/api/v1/calls/current/answer

# Hang up. The body reports which method ended the call and whether it was verified.
curl -sS -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  http://192.168.1.50:18789/api/v1/calls/current/hangup

# Unlock door 1 — confirm is required
curl -sS -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"confirm":true}' \
  http://192.168.1.50:18789/api/v1/locks/1/unlock

# Snapshot (JPEG)
curl -sS -H "Authorization: Bearer $TOKEN" \
  -o snapshot.jpg \
  http://192.168.1.50:18789/api/v1/snapshot

# Stream URLs (no credentials in the response)
curl -sS -H "Authorization: Bearer $TOKEN" \
  http://192.168.1.50:18789/api/v1/stream
```

A structured error looks like:

```json
{ "error": { "code": "no_call", "message": "No call is in progress" } }
```

## JavaScript

```js
const base = 'http://192.168.1.50:18789/api/v1';
const token = process.env.DOORBELL_TOKEN; // never hard-code a live token

async function api(path, { method = 'GET', body, scope } = {}) {
    const res = await fetch(base + path, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(`${res.status} ${err.error?.code ?? res.statusText}: ${err.error?.message ?? ''}`.trim());
    }
    const type = res.headers.get('content-type') ?? '';
    return type.includes('json') ? res.json() : res.arrayBuffer();
}

const status = await api('/status');
if (status.call.state === 'ring') {
    await api('/calls/current/answer', { method: 'POST' });
}

const recent = await api('/events/recent?type=unlock,motion&limit=10');
for (const event of recent.events) {
    console.log(event.at, event.type, event.source ?? '', event.lockName ?? '');
}
```

## Server-sent events

```js
const token = process.env.DOORBELL_TOKEN;
const source = new EventSource(
    // EventSource cannot set Authorization headers in the browser.
    // On loopback you can enable "Allow unauthenticated loopback", or use
    // fetch() as shown below.
    'http://192.168.1.50:18789/api/v1/events',
);

// Preferred: fetch() so the bearer token can be sent.
const res = await fetch('http://192.168.1.50:18789/api/v1/events', {
    headers: { Authorization: `Bearer ${token}` },
});
const reader = res.body.getReader();
const decoder = new TextDecoder();
let buffer = '';
for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const name = (/^event: (.+)$/m.exec(frame) ?? [])[1];
        const data = (/^data: (.+)$/m.exec(frame) ?? [])[1];
        if (name && data) console.log(name, JSON.parse(data));
    }
}
```

Unlock frames include a `source` (`face`, `card`, `fingerprint`, `password`,
`exit_button`, `remote`, `platform`, `sip_call`, or `other`), the lock id and
name, a person or card identifier when the station sent one, and a `picture`
path (`/api/v1/events/{id}/picture`) when the 0x1132 unlock log carried a JPEG.

Door-not-closed and forced-open (SDK alarm 0x1133 types 6 and 23) are published
as `door-not-closed` and `door-forced`.

## Event log

`GET /events/recent` reads an in-memory ring buffer (default 500 events,
configurable). Optional persistence writes **metadata only** to plugin storage;
pictures stay in memory and are dropped on reload. Pass `limit`, `since`
(event id or ISO timestamp, exclusive) and `type` (comma-separated) to page.

## Test page

The plugin also serves a static test bench at **`GET /test`** (for example
`http://192.168.1.50:18789/test`). `GET /api/v1/ui` redirects there. Loading the
page does not require a token. Paste a token into the page; it is stored in
`sessionStorage` only (this tab) and sent as `Authorization: Bearer` on every
API call, including the SSE feed and snapshots.

The page shows live registration and call status, Answer / Reject / Hang up,
an Unlock button per lock with a confirm dialog, a snapshot with refresh, a
live event feed, and a filterable recent-events table with picture thumbnails
when an event has one.

It is plain HTML/CSS/JS with no external CDNs. Responses include a strict
Content-Security-Policy (`default-src 'none'`, `script-src 'self'`, no
`unsafe-inline` or `unsafe-eval`). Event text is written with `textContent`,
never `innerHTML`.

## WebRTC video and two-way audio

`POST /api/v1/webrtc/sessions` negotiates a single LAN WebRTC peer connection
carrying H.264 video passthrough (zero video transcoding) and PCMU audio from a
shared in-plugin media hub. The hub prefers Scrypted's local prebuffer
rebroadcast stream when available so the doorbell does not see extra RTSP pulls,
falling back to a single shared RTSP pull.

- **Request:** `Content-Type: application/json` with
  `{ "sdp": "<offer>", "video": "sub" | "main", "audio": "recvonly" | "sendrecv" }`
  (`video` defaults to `"sub"`, `audio` defaults to `"recvonly"`).
- **Response:** `201 Created` with `{ "id": "rtc_…", "sdp": "<answer>", "talk": { "owner", "route" } }`.
- **ICE:** full ICE (non-trickle, LAN-only, no STUN/TURN, configurable UDP port
  range defaulting to `40000–40099`). Wait for local ICE gathering to complete
  before sending the offer.
- **Close:** `DELETE /api/v1/webrtc/sessions/{id}`. Sessions are also closed
  automatically if the peer disconnects, the owning token is revoked/rotated, or
  the server stops. Concurrent sessions default to a cap of 4 (`429`).

### Codec preference (`setCodecPreferences`)

Prefer **PCMU** on the audio transceiver before `createOffer()` so microphone
audio flows directly to the doorbell with zero transcoding. If the client sends
Opus, the plugin automatically falls back to an audio-only Opus→PCMU ffmpeg
decoder.

### Two-way audio rules & HomeKit arbitration

- **Idle:** `sendrecv` routes microphone audio to the Hikvision SDK voice
  channel (`NET_DVR_StartVoiceCom_MR_V30`); doorbell audio arrives over RTSP PCMU.
- **Ringing:** `recvonly` does **not** answer the ring. `sendrecv` answers the
  SIP `INVITE` via the existing answer path and bridges uplink audio onto the
  SIP RTP bridge (respecting the **Call audio path** setting).
- **Transitions:** if a ring is answered while an API session holds idle SDK
  talk, uplink switches smoothly to the SIP bridge while video stays up. When a
  call ends while viewing, video stays open and talk resets to stopped (the
  microphone never silently reopens on idle SDK talk). Muting sends silence and
  keeps the call; hanging up remains explicit `POST /calls/current/hangup`.
- **Single-owner lease:** only one talk owner (`homekit` or `api:<sessionId>`)
  is allowed at a time. Contention returns `409 talk_busy` with
  `details.owner`. HomeKit always preempts API talk (the API session is muted
  and notified via an SSE `talk` event while its video stays live). API
  sessions never preempt HomeKit. Idle API talk leases expire after ~10 s of
  silence.
- **Viewer registration:** active WebRTC sessions register as call viewers so
  closing HomeKit does not hang up while an API client is watching or talking.

### JavaScript / browser client example

```js
const pc = new RTCPeerConnection({ iceServers: [] });
pc.addEventListener('track', (ev) => {
    videoEl.srcObject = ev.streams[0] || new MediaStream([ev.track]);
});
pc.addTransceiver('video', { direction: 'recvonly' });
const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
const audioTx = pc.addTransceiver(stream.getAudioTracks()[0], { direction: 'sendrecv' });
if (audioTx.setCodecPreferences && RTCRtpSender.getCapabilities) {
    const codecs = RTCRtpSender.getCapabilities('audio').codecs;
    const pcmu = codecs.filter((c) => c.mimeType.toLowerCase() === 'audio/pcmu');
    if (pcmu.length) audioTx.setCodecPreferences([...pcmu, ...codecs.filter((c) => !pcmu.includes(c))]);
}
const offer = await pc.createOffer();
await pc.setLocalDescription(offer);
// Wait for iceGatheringState === 'complete', then POST /api/v1/webrtc/sessions
const session = await api('/webrtc/sessions', {
    method: 'POST',
    body: { sdp: pc.localDescription.sdp, video: 'sub', audio: 'sendrecv' },
});
await pc.setRemoteDescription({ type: 'answer', sdp: session.sdp });
// When done:
await api(`/webrtc/sessions/${session.id}`, { method: 'DELETE' });
```

## TLS (HTTPS) on port 18789

Browsers only allow `navigator.mediaDevices.getUserMedia()` (microphone access)
in a **secure context** (`https://` or `localhost`). Enable **TLS (HTTPS)** in
plugin Settings (**Local API → TLS (HTTPS)**) to serve the API and `/test` UI
over HTTPS on port `18789`:

- **Auto-generated certificate (default when paths are blank):** the plugin
  generates an ECDSA P-256 self-signed X.509 v3 certificate valid for 825 days
  with SANs covering `localhost`, `127.0.0.1`, the host's LAN IPv4 (e.g.
  `192.168.1.50`), and any configured **API allowed Host names**. It is persisted
  in plugin storage so it stays stable across reloads. Private keys are never
  logged or exposed.
- **Custom certificate:** set both **TLS certificate path** and **TLS private
  key path** to PEM files on the Scrypted host (for example a cert signed by a
  local CA such as `mkcert` or Tailscale).
- **Public SHA-256 fingerprint:** shown read-only in plugin Settings and returned
  in `GET /api/v1/status` (`api.certFingerprint`) for pinning or verification.

### Trusting the certificate on LAN clients

- **LAN browsers (Safari / Chrome / Firefox):**
  - Easiest zero-warning setup: issue a cert with `mkcert` (or your local CA)
    covering the Pi's LAN IP / hostname, set the cert & key paths in Settings,
    and install the local CA root on your phone/laptop.
  - With the auto-generated self-signed cert: open `https://<lan-ip>:18789/test`
    once, verify the SHA-256 fingerprint against Scrypted Settings, and accept
    the browser security exception. (On iOS Safari, installing a local CA
    profile via Settings → General → About → Certificate Trust Settings is the
    cleanest way to avoid repeated prompts.)
- **Native apps (iOS Swift / Android Kotlin):**
  - Native WebRTC stacks do not require HTTPS for microphone access, so they can
    use plain HTTP or HTTPS.
  - When TLS is enabled with the auto-generated cert, pin the public SHA-256
    certificate fingerprint (from Scrypted Settings) in `URLSessionDelegate`
    (`urlSession(_:didReceive:completionHandler:)` on iOS) or a custom
    `X509TrustManager` / OkHttp `CertificatePinner` on Android instead of
    disabling TLS verification globally.
