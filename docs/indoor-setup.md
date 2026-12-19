# Indoor-station setup (doorbell side and plugin)

This is the Phase 1 setup that produced a local INVITE at the same time as a Hik-Connect ring on a DS-KV9503-WBE1 (firmware V2.3.13 build 260828), 24 November 2026 (Asia/Jerusalem, IST / UTC+2).

Indoor emulation is **off by default**. Turn it on in the doorbell's **Indoor station** settings only after the doorbell is provisioned as below. The registration password is a Scrypted password setting: it is never shown again and is never written to the console.

## 1. Add an indoor station on the doorbell

In iVMS-4200 (or the web panel — they expose the same Device Management settings):

1. Open **Device Management** for the outdoor station.
2. Add an indoor station on IOT channel 1:
   - Floor **1**, room **1**.
   - Registration number **10010110001** (the plugin default).
   - A serial such as `Q12345678` is fine (this is a documentation fake, not a real device serial).
   - IP of the machine that will run Scrypted (for example `192.168.1.50`).
3. Set the indoor registration password in iVMS, then enter the same password in the plugin. Do not put that password in chat, tickets or logs.

The doorbell is the registrar. The plugin registers **to** `doorbell-ip:5065` as `10010110001`.

## 2. Point the button at room 1

The web panel field is **Call Number** (`/ISAPI/VideoIntercom/keyCfg/1`, `callNumber`). It is a room number, **1–9999**, not the 11-digit extension.

Set `callNumber` to **`1`** (room 1). Putting `10010110001` in that field is rejected (`badXmlContent`, errorMsg `callNumber`).

## 3. Call priority

`/ISAPI/VideoIntercom/callPriority` slot 0 should be `["platform","indoor"]` (timeout 60). On this firmware, VoIP cannot share that slot (the device returns 400 `badParameters`). Do not change other slots unless you have a reason.

With this order, Hik-Connect and the local indoor registration ring together, including with no internet.

## 4. Plugin settings

| Setting | Default | Notes |
|---|---|---|
| Emulate indoor station | Off | Turn on after the doorbell is provisioned. |
| Indoor number | 10010110001 | Must match the Device Management entry. |
| Registration password | — | Never shown again or logged. |
| SIP bind address / port | 0.0.0.0 / 5061 | Scrypted Docker needs host networking so this port is reachable. |
| SIP Contact address | (auto) | Set to the Pi's LAN address if auto-detect is wrong. |
| Registrar port | 5065 | The doorbell's indoor SIP port, not 5060. |
| REGISTER refresh | 30 s | Expires 600, matching the working live REGISTER. |
| Ring detection | Alarm events + call status polling | Choose **Indoor SIP** or **Indoor SIP and SDK** once emulation is on. A poll of idle does not clear a SIP ring. |
| Answer when talk starts | Off | **Indoor SIP** sends 200 OK with SDP and bridges RTP. **SDK** uses the existing call-signal path. |
| SIP answer trigger | Talk button | HomeKit has no Answer button. **Talk button** answers a ringing INVITE when talk starts (`startIntercom`). **Open view** also answers when the camera view opens (`getVideoStream`). **Never** leaves answering to the local API. |
| Call audio path | SDK talk | **SDK talk** (default) sends a signaling-only 200 OK (`a=inactive`) and uses `NET_DVR_StartVoiceCom` for two-way audio; the HomeKit view stays on doorbell RTSP. **SIP media** bridges the microphone over SIP RTP (the door-station VoIP channel). |
| Hang up after view closed (s) | 3 | After the last camera view or stream closes, wait this long before hanging up. Reopening or pressing Talk again within the grace period keeps the call. Because the prebuffer mixin hides stream disconnects, closing the view is inferred from Talk stopping (a stop immediately after a start is ignored). 0 hangs up immediately. |
| Max call length (s) | 180 | Hang up an active SIP call after this many seconds. 0 disables the limit. The call also ends if the panel sends CANCEL or BYE, or if the local API hangs up. |

## 5. What has been proven live, and what has not

Proven on this station (press test 2026-11-24 15:47 IST): REGISTER 200, INVITE at the same time as Hik-Connect, 100 then 180, CANCEL + BYE about 1 ms apart, 200/487. The SDK did **not** emit ring types 17/18; SIP is the local ring path.

Press #1 (2026-11-24, 17:17 IST): HomeKit notified and opened the camera view over RTSP; the panel cancelled after about 28 s. No SIP 200 OK was sent for the INVITE (only the CANCEL 200 and a 487). The talk button did not run during the ring, so the installed build never took the SIP-answer path. After the call ended, re-entering the HomeKit view used SDK talk, which can work once the station is idle.

Press #2 (2026-11-24) sent 200 OK + OPUS/16000 and got an ACK, but HomeKit had no two-way audio: the view stayed on prebuffer RTSP, outbound RTP left from FFmpeg's own port (not the advertised SIP port), mute silence was unpaced (`anullsrc` at 180x) and leaked past the panel BYE, and the answer codec was OPUS rather than the panel's G.711 µ-law. Those paths were fixed before press #3.

Press #3 (2026-11-24, 19:44–19:49 IST): two INVITEs were answered with 200 OK + PCMU/8000 (`a=sendrecv` on audio, H.264 `a=recvonly` on video) and ACKs. The RTP bridge received inbound audio/video and sent outbound packets (silence via `anullsrc`). `getVideoStream` switched to SIP playback, but `refreshAt: Date.now()` on every call made the prebuffer mixin reschedule with a delay of about -30000 ms (then NaN after hang-up), tight-looping the stream, creating a new playback port each time, and preventing the view-closed hang-up grace period from running; the panel sent BYE after about 91 s. SDK two-way talk worked again after the SIP call ended.

Press #4 (2026-11-24, 20:13 IST, build 3cb6f4c): the INVITE got 180 Ringing but no 200 OK. `startIntercom` was never called. HomeKit did open a ~12 s RTSP view with audio and video, then the panel sent CANCEL (~20 s). The Talk indicator stayed static. SIP playback no longer sets refreshAt or a distinct stream id.

Press #5 (2026-11-24, 20:33 IST, build ab166df): the call was answered on HomeKit (`startIntercom` → 200 OK, PCMU/8000 `a=sendrecv`, ACK) but the first HomeKit talk RTSP input failed (`Error opening input file rtsp://127.0.0.1:43055`), then `stopIntercom` muted to silence for about 33 s. A later attach transcoded Opus to PCMU for about 5 s; the panel sent BYE (~42 s after answer). There was no `Hanging up SIP call (view closed)` line. The default **Call audio path** is now **SDK talk**: SIP is used for ring/answer/hang-up only, and two-way audio uses the SDK talk channel. **SIP media** keeps the door-station VoIP RTP path. Hang-up after the view closes is inferred from Talk stopping (a rapid stop after start is ignored).
