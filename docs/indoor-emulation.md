# Indoor-station emulation, ISAPI transport, and virtual ISAPI server

Status: **Phase 1 implemented** in the plugin (indoor SIP UA, ISAPI HTTP/fallback transport, local `/api/v1` API). Phase 2 (virtual ISAPI server) is still an interface only. Nothing was published or pushed.
Date: 2026-11-24 (Asia/Jerusalem, IST / UTC+2). Owner: Yali.
Related: [DESIGN.md](DESIGN.md), [indoor-setup.md](indoor-setup.md), [api/README.md](api/README.md). Yali t631u / t648u / t649u / t650u / t651u.

**Current implementation (0.2.0):** the indoor UA registers as `10010110001`
to the doorbell registrar on port **5065** (not 5060), digest URI
`sip:<number>@<host>:5065`. The local API is **off** by default; its bind is
the LAN IP unless you explicitly set `0.0.0.0`. SIP media is send-only (silence
or a talk session). Hang-up uses a configurable SIP / ISAPI / SDK / retransmit
chain. Sections below that mention `:5060`, `10010100001`, or a default-on API
are historical design notes.

This note supersedes the earlier DESIGN.md line “SIP is dropped,” but only for **indoor-protocol SIP** (the doorbell’s own YATE registrar). It does not replace outbound VoIP (`/ISAPI/System/Network/SIP` → a PBX). Those are different stacks (see §2.5).

## 0. Goal

The SDK plugin should keep using HCNetSDK for most actions (video/RTSP, two-way talk, locks, events, snapshots, device info). For **receiving, answering, and hanging up calls**, it should be able to **emulate a Hikvision indoor station**: register on the outdoor station’s private SIP server, treat an incoming INVITE as a ring on the Scrypted/HomeKit doorbell device, answer with 200 OK, and hang up with BYE/CANCEL.

Separately, the plugin should optionally **look like a doorbell to third-party ISAPI clients** (a virtual ISAPI server), so Home Assistant Hikvision integrations and similar tools can point at the plugin while the plugin talks to the real station via SDK + indoor emulation underneath.

Everything in this design is **configurable** (on/off and parameters). Nothing here is enabled until the corresponding setting is turned on, and the first indoor REGISTER is a write-ish step that needs Yali’s explicit OK (§7).

Phasing:

1. **Phase 1 (this work after design approval):** indoor SIP UA + HomeKit/Scrypted `ring=true` on INVITE. SDK remains the path for video, talk, locks, and events. Fallback to SDK alarms / `callStatus` polling stays available.
2. **Phase 2:** virtual ISAPI server so third-party ISAPI apps can target the plugin.

## 1. Feasibility (read-only, live on this KV9503)

Firmware: DS-KV9503-WBE1, V2.3.13 build 260828. Checks were GET-only ISAPI (digest) from the PC at 192.168.1.52, plus a SIP **OPTIONS** to `192.168.1.20:5060` (the indoor registrar that later accepted REGISTER is port **5065**). No REGISTER, no INVITE, no config PUTs. Raw redacted captures: `C:\Users\yalih\scrypted-ops\analysis\indoor-emulation-20261124\`.

### 1.1 What the reference does

pergolafabio’s [asterisk.as.indoor.md](https://github.com/pergolafabio/Hikvision-Addons/blob/main/asterisk/asterisk.as.indoor.md) and `hikvision_register.py` document registering **as a Hikvision indoor extension**. The write-up is primarily about registering on a **primary indoor panel** (Option 1 uses port 5065; Option 2 uses a custom REGISTER with `regXML` because Asterisk cannot send that body). The same REGISTER shape is the starting point for talking to an outdoor station that runs its own registrar.

The REGISTER body they require:

```xml
<regXML>
<version>V2.0.0</version>
<regDevName>Asterisk</regDevName>
<regDevSerial>Q12345678</regDevSerial>
<regDevMacAddr>00:0c:29:12:12:12</regDevMacAddr>
</regXML>
```

The script builds the request like this (`hikvision_register.py`, `send_sip_register`):

```python
def send_sip_register(self, register_frequency=600):
    self.register_packet = Packet()
    call_id = self.get_call_id()
    self.register_packet.set_header("Via", f"SIP/2.0/UDP {self.ip}:{self.bind_port};rport")
    self.register_packet.set_header("Max-Forwards", "70")
    self.register_packet.set_header("Contact", f"<sip:{self.username}@{self.ip}:{self.bind_port}>")
    self.register_packet.set_header("To", f'""<sip:{self.username}@{self.domain}:{self.domain_port}>')
    self.register_packet.set_header("From", f'"{self.display_name}"<sip:{self.username}@{self.domain}:{self.domain_port}>')
    self.register_packet.set_header("Call-ID", call_id)
    self.register_packet.set_header("CSeq", "1 REGISTER")
    self.register_packet.set_header("Expires", str(register_frequency))
    self.register_packet.set_header("Allow", "NOTIFY, INVITE, ACK, CANCEL, BYE, REFER, INFO, OPTIONS, MESSAGE")
    self.register_packet.set_header("Content-Type", "text/xml")
    self.register_packet.set_header("User-Agent", str(self.USER_AGENT))  # "eXosip/3.6.0"
    self.register_packet.body = '''\
<regXML>
...
</regXML>'''
    self.register_packet.status_line = f"REGISTER sip:{self.domain}:{self.account_port} SIP/2.0"
```

On `401 Unauthorized` it adds a Digest `Authorization` and resends (`CSeq + 1`). A `200 OK` with `CSeq … REGISTER` is treated as registered. Incoming `INVITE` gets `100 Trying` then `180 Ringing`; answer is `200 OK` + SDP; hangup is `BYE` / `CANCEL`.

Bugs to **not** copy: the request-URI uses `self.account_port` (the **local bind** port, default 5061) rather than the registrar port, and `http_auth` hard-codes the digest URI as `sip:{address}:5065`. For this doorbell the registrar is `192.168.1.20:5060`. The digest URI must be the challenge URI (or `sip:192.168.1.20:5060`).

Password in the reference is “the password you entered when adding the extension in iVMS,” not automatically the door admin password. Length on this firmware is 8–16 (§1.2).

### 1.2 Live ISAPI on 192.168.1.20 (2026-11-24 12:32 IST)

| Resource | Result |
| --- | --- |
| `GET /ISAPI/VideoIntercom/deviceId` | `unitType=outdoor`, `periodNumber=1`, `buildingNumber=1`, `unitNumber=1`, `floorNumber=0`, `deviceIndex=0`, `enabled=true`. (A 23 Nov sweep had `unitType=fence` and only period/index; this is the live document now. This work did not write it.) |
| `GET …/deviceId/capabilities` | `unitType` opt `outdoor,fence`; period 1–9; building 1–999; unit 1–99; floor −10–10; index 0–99. |
| `GET /ISAPI/VideoIntercom/deviceCommunication?format=json` | **`regNumber`: `10010100000`**, **`localPort`: 5060**. `ServerAddressList`: manage `0.0.0.0:5060`, sip `0.0.0.0:5065`. No password field was returned. |
| `GET …/deviceCommunication/capabilities?format=json` | `regNumber` **exactly 11 digits**. `regPassword` **min 8, max 16**. |
| `GET /ISAPI/VideoIntercom/relatedDeviceAddress` | `SIPServerAddress` / Manage / Center all `0.0.0.0`, `centerPort=0`. The outdoor is not pointing at an external indoor SIP server; it is the registrar. |
| `GET …/RelatedDeviceMgr/SearchRelatedDeviceInfo` | `notSupport` (no indoor list via this resource). |
| `GET /ISAPI/VideoIntercom/WorkStatus` | Lock 1 `online` only; no indoor list. |
| `GET /ISAPI/VideoIntercom/callPriority?format=json` | Slot 0 already **`["platform", "indoor"]`, timeout 60**. Slots 1–2 empty. This is the required layout for indoor emulation to be called in the same slot as Hik-Connect. (Web UI and firmware reject `platform`+`VoIP` in one slot; VoIP is exclusive. Indoor is the right target type.) |
| `GET /ISAPI/VideoIntercom/callCfg?format=json` | `callEZVIZType=0` (Default). |
| `GET /ISAPI/System/Network/SIP` | Outbound VoIP still **enabled, `registerStatus=true`**, proxy `192.168.1.51:47440`, user `10101`. Different stack from indoor SIP. |
| `GET /ISAPI/VideoIntercom/callStatus?format=json` | `idle`. |
| `GET /ISAPI/System/TwoWayAudio/channels` | Channel 1, `enabled=false`, codec **G.711ulaw**. |
| `GET …/PrivilegePasswordCfg/capabilities` | 4–6 digit door/engineering codes, **not** the SIP registration password. |
| `GET …/deviceId?type=newCallNumber` | `badURLFormat`. |

`10010100000` is **this outdoor station’s own** 11-digit number (period 1, building 1, unit 1, floor 0, index 0 packed into the usual villa scheme). An emulated indoor **must use a different 11-digit number**. A reasonable first candidate is `10010100001` (next index / first indoor). That must be confirmed before REGISTER; some kits encode “room 1” differently (for example `10010100101`). It is a setting, not hard-coded.

`regPassword` is not readable on GET. It may already be set on the device, or it may be the door admin / activation password, or a dedicated indoor registration password. We will not assume. It is a **separate secret setting** (8–16 characters). It is **not** the outbound VoIP password for user `10101`.

### 1.3 OPTIONS to 192.168.1.20:5060 (no REGISTER)

UDP OPTIONS from 192.168.1.52 was answered by the doorbell (100 Trying, then 200 OK, ~2 ms later):

```
SIP/2.0 200 OK
Server: YATE/5.5.0
Allow: ACK, INVITE, BYE, CANCEL, MESSAGE, OPTIONS, INFO
```

The KV9503 **does run a private SIP server** on UDP 5060: embedded **YATE 5.5.0**. That is the indoor-protocol registrar, independent of outbound VoIP to `192.168.1.51:47440`.

**Caution:** `Allow` does **not** list `REGISTER`. Many registrars omit it from OPTIONS; this is not proof that REGISTER is refused. Whether this YATE accepts a fake indoor (`regXML` + 11-digit number + digest password) **without a real panel** is exactly what the first REGISTER will tell us. That step is not done.

### 1.4 Will it work without a real indoor panel?

Evidence it might:

- YATE is listening and completes OPTIONS.
- `deviceCommunication.localPort=5060` and `regNumber=10010100000` are live, so the indoor addressing plane exists even with related-device SIP server `0.0.0.0`.
- Call priority already includes `indoor` in slot 0, so a successful indoor registration is the target the door station would invite on a press.
- This firmware’s call-priority UI allows `indoor` as a `unitType` without requiring a panel to be listed first.

Evidence of uncertainty:

- The published Asterisk guide registers to a **primary indoor**, not clearly to a KV9503 outdoor YATE.
- Search-related-device ISAPI is `notSupport`, so we cannot see a device list until after a REGISTER experiment.
- OPTIONS does not advertise REGISTER.
- Password identity is unknown until a 401/200 exchange.

**Conclusion:** feasibility is good enough to design and to propose one REGISTER as the first write-ish test. It is not proven. Do not REGISTER until Yali OKs the exact message in §7.

## 2. Architecture

```
                    HomeKit / Scrypted doorbell
                    ring / answer / hangup
                              ^
                              |
                    +-------------------+
                    |  doorbell.ts      |
                    |  (orchestration)  |
                    +-------------------+
                     /        |         \
                    /         |          \
           HCNetSDK          SIP UA       optional virtual
           (existing)     (new, indoor)   ISAPI HTTP server
           talk, locks,   REGISTER to     (phase 2)
           events,        192.168.1.20:5060
           snapshots,     INVITE/200/BYE
           ISAPI tunnel
                    \
                     real doorbell 192.168.1.20
```

- **SDK stays** the path for: login, alarm channel, voice talk (`StartVoiceCom`), door `ControlGateway` / ISAPI door fallback, JPEG, device info, RTSP URL for video, and (via the transport setting) ISAPI config reads/writes the plugin itself makes.
- **New SIP UA module** (in-process, TypeScript) registers as an indoor station. It does not ship Asterisk, YATE, or drachtio.
- Incoming **INVITE** → set Scrypted/HomeKit `ring=true` (and 100 Trying + 180 Ringing). Auto-answer is **off** by default.
- **Answer** (HomeKit / Scrypted answer, or virtual ISAPI `callSignal` requestAnswer) → SIP `200 OK` + SDP. Audio: either terminate G.711 RTP locally, or **bridge to SDK two-way talk** so existing talk/lock code stays in charge. Prefer the SDK bridge unless RTP-only is needed for a codec mismatch; make the choice a setting.
- **Hangup** → SIP `BYE` or `CANCEL` (if not yet 200), then `ring=false`.
- **Hik-Connect (or another indoor) answers first** → expect SIP `CANCEL` (or `BYE`) from the outdoor → `ring=false`. Do not steal the call.
- **Fallback:** if indoor emulation is off, or registration is down, keep today’s ring sources (SDK alarm types 17/18 when present, plus optional `callStatus` polling).

### 2.1 Library choice

| Option | Verdict |
| --- | --- |
| sip.js | Aimed at browsers / WebRTC. Poor fit for UDP SIP + a custom XML body inside a Scrypted plugin. |
| drachtio | Needs a separate `drachtio-server` daemon. Too much to operate next to Scrypted. |
| Asterisk / the reference script as a sidecar | Works as a prototype, but we would not own talk/ring inside the plugin, and it fights ports and lifecycle. Not the product path. |
| **Minimal TypeScript UA** on top of the small Node `sip` parser/transport (or `dgram` if `sip` is awkward) | **Chosen.** We only need REGISTER (with `regXML` + Digest), OPTIONS, INVITE / 100 / 180 / 200+SDP, ACK, BYE, CANCEL, MESSAGE/INFO ignore-or-log. Hikvision quirks (YATE, `regXML`, `User-Agent: eXosip/3.6.0`) stay in our code. |

### 2.2 Settings (all configurable)

Indoor emulation (phase 1):

- Enable indoor emulation (default off).
- Indoor number (11 digits; suggested default `10010100001`, not `10010100000`).
- Indoor SIP password: **secret setting**, never returned to the UI, never logged. 8–16 characters.
- Display name / `regDevName` (default e.g. `Scrypted`).
- `regDevSerial` and `regDevMacAddr`: configurable fakes (default the reference `Q12345678` / a generated locally-administered MAC). **Do not** use the doorbell’s real serial or MAC.
- Bind address and UDP port on the Pi (default: the Pi’s LAN IP, port **5061**). Do not default to `0.0.0.0`. Avoid **5060** (the doorbell’s YATE) and **47440** (old plugin’s emulate SIP proxy on 192.168.1.51).
- Registrar host/port (default `192.168.1.20:5060`).
- Expires (default 600 s, re-REGISTER at expires/2).
- Auto-answer (default off).
- Ring timeout (default 60 s, aligned with call-priority slot 0).
- Answer audio path: `SDK talk bridge` (default) | `SIP RTP G.711`.
- Which actions use SDK vs SIP: defaults as in the goal (SDK for most; SIP for receive/answer/hangup). Each overridable.
- Fallback to SDK alarm / `callStatus` when unregistered (default on).

Internal ISAPI transport (kept from t632u; applies to ISAPI **the plugin itself** makes):

- `ISAPI transport` = `HTTP direct` | `SDK tunnel` | `SDK with HTTP fallback` (default: today’s behaviour, SDK tunnel for the existing reads, until we explicitly switch the default).

Virtual ISAPI server (phase 2, t633u; default off):

- Enable virtual ISAPI server.
- Bind address (default the Pi LAN IP, **not** `0.0.0.0` unless set) and port (e.g. 8080 or 80 if free).
- Digest username + password: **own** credentials, secret, not the doorbell’s.
- Toggles per surface: `callStatus`, `alertStream`, `callSignal`, door unlock, RTSP passthrough, TwoWayAudio, unknown-endpoint passthrough.
- Passthrough of unknown paths: off | HTTP digest to the real doorbell | SDK `STDXMLConfig` tunnel.
- Passthrough must not silently loop back to the virtual server.

### 2.3 Call priority requirement

Slot 0 must include **`indoor`**, already true: `["platform", "indoor"]`, 60 s. Do not add `VoIP` to that slot (the web UI disables combining VoIP with platform/indoor; firmware returns `badParameters`). Outbound VoIP can stay enabled for other experiments; it is not how indoor emulation receives the call.

### 2.4 Failure modes

- **Registration expiry / 401 after reboot:** refresh at expires/2; on doorbell SDK logout/login or missed refresh, REGISTER again.
- **Doorbell reboot:** YATE comes back later; back off and retry REGISTER; ring fallback stays on.
- **Pi IP change:** Contact would be wrong; watch the bound interface and re-REGISTER.
- **Port conflict:** 5060 is the doorbell, 47440 is the old plugin’s proxy. Bind 5061 (or configured). If bind fails, disable emulation, log a clear error, fall back.
- **NAT:** none expected on this LAN. No STUN.
- **Scrypted Docker:** needs `network_mode: host` (or an equivalent published UDP port plus a reachable advertised Contact IP). Default bind is the LAN IP, not `0.0.0.0`.
- **YATE quirks:** OPTIONS is 100 Trying then 200 OK; Allow may omit REGISTER; keep logs of status lines without secrets.
- **Stolen or parallel answer:** CANCEL from the outdoor must clear HomeKit ring and must not send 200 OK after CANCEL.

### 2.5 Do not confuse the two SIP planes

| Plane | Role now | Port |
| --- | --- | --- |
| Outbound VoIP | Doorbell registers to the old plugin’s emulate proxy as user `10101` | 192.168.1.51:**47440** |
| Indoor / private SIP | Doorbell **is** the registrar (YATE). We register **to it** as an indoor | 192.168.1.20:**5060** |

Indoor emulation uses the second plane only.

## 3. Internal ISAPI transport (plugin → doorbell)

Extend the existing `IsapiTransport` / `IsapiTunnel` (`src/isapi-tunnel.ts`, worker `isapi()` via `NET_DVR_STDXMLConfig` in `src/sdk/host-worker.ts`).

Setting: **ISAPI transport** = HTTP direct | SDK tunnel | SDK with HTTP fallback.

What already works through the tunnel (spike + current plugin): GET and PUT of XML and JSON documents used for `deviceInfo`, door capabilities, door control fallback, and `callStatus?format=json`. `IsapiRequest.method` already allows GET, PUT, POST, DELETE. Request line is `{method} {path}`; optional body; default timeout **5 s** (`timeoutMs` override, e.g. 3 s for time / short poll).

Limits:

- Output buffer **256 KiB** (`ISAPI_OUT_BYTES`); status buffer **8 KiB**. Responses larger than 256 KiB are truncated — document this; it is enough for the config documents we use, not for media.
- The call is synchronous in the SDK worker (so `GetLastError` stays on the same thread).
- Auth: **none beyond the SDK login**. No second digest stack when the tunnel is used.

**Not tunnelable:** `alertStream` (and any other long-lived stream). It is an HTTP multipart stream, one subscriber on this unit, and the SDK alarm channel already fills that role. **Events stay on SDK callbacks** (`SetupAlarmChan` + message callback). The plugin must not steal `alertStream` from the old plugin, and must not pretend the tunnel can stream it.

Error mapping: never fail **silently** as `'unknown'` without a log. Today `callStatus()` returns `'unknown'` when the read fails or the body does not parse — keep that value for the state machine, but log method, path, SDK error code/name, and ISAPI `statusCode` / `subStatusCode` / `errorMsg` (no bodies that can hold passwords, no credentials). HTTP-direct failures use the HTTP status + ISAPI status document the same way. `SDK with HTTP fallback` tries the tunnel first and falls back only on transport/SDK failure, not on a definitive ISAPI 4xx from the device.

Timeouts: per-request `timeoutMs`; HTTP-direct has its own socket timeout (same order, default 5 s). No retry storm on 401 (one digest or one SDK error, then surface it).

Logging: path, method, duration, status; never passwords, digest responses, `regPassword`, verification codes, serials, or MACs.

Tests (extend `test/isapi-tunnel.test.ts`): parse status/callStatus/deviceInfo (already present); error mapping from SDK fail vs ISAPI 4xx vs truncated body; fallback policy; a transport fake that records method/path/body; no secrets in serialized errors.

## 4. Virtual ISAPI server (phase 2) — plugin as a virtual doorbell

Yali (t633u): third-party ISAPI apps should be able to point at **the plugin**, not the physical doorbell. The plugin uses SDK + indoor emulation underneath.

Bind: configurable LAN IP, default **not** `0.0.0.0`. Digest auth with **the plugin’s own** username/password (secret). Each surface toggleable.

### 4.1 Endpoints to synthesize

| Endpoint | Behaviour |
| --- | --- |
| `GET /ISAPI/VideoIntercom/callStatus?format=json` | `idle` / `ring` / `onCall` from the indoor SIP UA state (INVITE ringing, 200 answered, BYE/CANCEL idle). This is the important fix: real outdoor `callStatus` stayed `idle` in platform-only tests. |
| `GET /ISAPI/Event/notification/alertStream` | Multipart stream in doorbell format: ring and dismiss events (e.g. video intercom / `AccessControllerEvent` shapes that pergolafabio and similar clients already parse). Fed from indoor INVITE/CANCEL/BYE and, optionally, SDK alarms (motion, door). One subscriber per plugin instance is enough. |
| `PUT /ISAPI/VideoIntercom/callSignal?format=json` | `requestAnswer` / hangup / reject / hangUp → SIP 200 / BYE / CANCEL, or SDK `SetCallSignal` if indoor emulation is off. |
| Door unlock (`PUT /ISAPI/AccessControl/RemoteControl/door/{n}` and/or the SDK equivalent the clients use) | Always SDK `ControlGateway` (with existing ISAPI-tunnel fallback to the **real** door if configured). |
| Video | RTSP passthrough / Scrypted rebroadcast of the real `rtsp://…/Streaming/Channels/101` (and sub-stream 102). Advertise the plugin’s RTSP or the existing Scrypted stream URL. |
| Two-way audio ` /ISAPI/System/TwoWayAudio/channels/{n}/open` + streamed audio | Map to **SDK talk**. The real doorbell refuses ISAPI `TwoWayAudio/open` (400); the virtual server is how HA clients can still “open talk” against the plugin. Codec: G.711ulaw. |
| `GET /ISAPI/System/deviceInfo` and other read-only identity | Synthesize a stable identity (plugin model/name, not the real serial unless passthrough is on and redaction allows it). Prefer not exposing the real serial/MAC by default. |
| Unknown paths | If passthrough is enabled, forward via HTTP digest or the SDK tunnel to 192.168.1.20; otherwise 404 with a proper ISAPI `ResponseStatus`. Never pass through `alertStream` in a way that steals the real device’s single slot unless the operator explicitly opts in. Writes to the real device via passthrough should be setting-gated. |

### 4.2 Compatibility tests (phase 2)

Primary clients, in order:

1. **pergolafabio `hikvision-doorbell` / HA addon** (the integration this household already knows): `callStatus` poll, `alertStream`, `callSignal`, door open, optional TwoWayAudio.
2. Other HA “Hikvision ISAPI” / generic digest clients that only need `callStatus` + door.
3. An iVMS-like client only if (1) and (2) are solid; full iVMS compatibility is not a phase-2 gate.

Fixtures: recorded indoor INVITE/CANCEL traces, and the alertStream / `callStatus` JSON this unit has already produced, replayed into the virtual server’s unit tests.

## 5. Test plan

- **Unit, SIP:** parse and emit REGISTER (with `regXML`), 401 digest retry, 200 OK; INVITE → 180; 200+SDP; BYE/CANCEL; never log the password or digest response. Use recorded SIP fixtures (OPTIONS 100/200 from this YATE is the first fixture; REGISTER/INVITE fixtures after a consented test).
- **Unit, transport:** see §3.
- **Unit, virtual ISAPI (phase 2):** digest challenge, `callStatus` state machine, `callSignal` mapping, alertStream event shape.
- **Integration (needs Yali’s OK for REGISTER, then a press):** registration stays up; press → INVITE → HomeKit rings; answer from HomeKit → 200 and talk; hangup → BYE; answer on Hik-Connect instead → CANCEL and HomeKit ring clears; no unexpected door motion/rings generated by us. Revert: disable the setting and optionally send REGISTER with `Expires: 0`.

## 6. Revert plan

- Toggle “enable indoor emulation” off: send `REGISTER` with `Expires: 0` (unregister), stop the UA, restore fallback ring sources. Call priority can stay `platform+indoor` (that was already the live layout).
- Virtual ISAPI server: stop the listener; clients pointed at the plugin will fail until pointed back at the doorbell.
- No doorbell factory reset. Do not change outbound VoIP or call priority as part of revert unless a later consented write changed them.
- Backups of current SIP / callPriority already exist under `sip-sameslot-20261124-120720` (PC and Pi).

## 7. First REGISTER — needs Yali’s OK (not sent)

This is the first write-ish SIP step. It can create an indoor registration on the doorbell’s YATE. It must **not** be sent until Yali OKs: (1) sending REGISTER at all, (2) the 11-digit indoor number, (3) the password source (a secret file or a dedicated setting; **never** printed; not assumed to be the `10101` VoIP password), (4) the fake `regDevSerial` / MAC / name, (5) the Pi bind IP and port.

Proposed defaults to confirm: number `10010100001`; bind the Pi LAN IP (`192.168.1.50` if still current) port `5061`; name `Scrypted`; serial `Q12345678`; a locally-administered MAC; expires 600; `User-Agent: eXosip/3.6.0`; registrar `192.168.1.20:5060`.

Exact first request (placeholders, no secret):

```
REGISTER sip:192.168.1.20:5060 SIP/2.0
Via: SIP/2.0/UDP <PI_LAN_IP>:5061;rport;branch=z9hG4bK<random>
Max-Forwards: 70
Contact: <sip:10010100001@<PI_LAN_IP>:5061>
To: ""<sip:10010100001@192.168.1.20:5060>
From: "Scrypted"<sip:10010100001@192.168.1.20:5060>;tag=<random>
Call-ID: <random>
CSeq: 1 REGISTER
Expires: 600
Allow: NOTIFY, INVITE, ACK, CANCEL, BYE, REFER, INFO, OPTIONS, MESSAGE
Content-Type: text/xml
User-Agent: eXosip/3.6.0
Content-Length: <n>

<regXML>
<version>V2.0.0</version>
<regDevName>Scrypted</regDevName>
<regDevSerial>Q12345678</regDevSerial>
<regDevMacAddr><FAKE_MAC></regDevMacAddr>
</regXML>
```

Expected first answer: `401 Unauthorized` with `WWW-Authenticate` (Digest). Second request: same body, `CSeq: 2 REGISTER`, plus `Authorization` using the indoor number as username, the secret password, realm/nonce/opaque from the challenge, and digest URI `sip:192.168.1.20:5060` (not `:5065`). Success is `200 OK` for that REGISTER. Failure (403, 404, timeout) is reported and we stop. No INVITE is sent. No button press is required for this step. If YATE ignores unlisted methods, we may get no 401/200 — that itself is the result.

After a successful 200, a later press may INVITE us (that is the phase-1 experiment). Unregister with `Expires: 0` if we need to back out.

## 8. What was not done

No plugin source changes, no npm publish, no git push, no REGISTER/INVITE, no doorbell PUTs, no `alertStream` subscribe (the old plugin still owns that slot).
