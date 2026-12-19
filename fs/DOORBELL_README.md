# Hikvision Doorbell (SDK)

Video comes over RTSP. Talk, events, snapshots, door control and call control go
through Hikvision's HCNetSDK (port 8000) instead of ISAPI over HTTP.

- **Two-way audio** uses SDK voice talk (G.711, 20 ms frames). The ISAPI talk
  workarounds the old plugin needed are gone.
- **Ring, motion, door and tamper events** come from the SDK alarm channel.
- **Snapshots** come from the SDK. If that fails, Scrypted falls back to the prebuffer.
- **Locks** open through the SDK gateway command, with ISAPI over the SDK as a fallback.

Check the **Connection** status in the settings when something does not work. A wrong
password is never retried, so the doorbell does not lock the account; fix the
password and the plugin connects again.
