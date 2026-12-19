# Door lock

Opens the door lock wired to the doorbell. The lock shows **Unlocked** after an unlock and
**Locked** again when one of these happens:

- the auto re-lock fires and its lock command succeeds (4 seconds by default),
- you lock it from Scrypted or HomeKit,
- the station reports the lock closed, or
- the door contact reports the door closed **and** the relay open time has passed since
  the last unlock, the door is not set to "always open", no auto re-lock is pending, and
  no auto re-lock has failed since the last unlock.

A closed door does not prove the bolt is locked, which is why those conditions apply.
**Relay open time** should match the station's door open duration (5 seconds by
default).

If an auto re-lock fails, the lock stays **Unlocked**, an error is logged, and the lock's
settings show "Auto re-lock: FAILED". A closed door never hides that. It clears on the
next unlock, a successful lock, or a lock event from the station.

With auto re-lock set to 0 and no door contact wired, nothing tells the plugin the relay
closed again, so the lock stays **Unlocked** in HomeKit until you lock it. The KV9503 has
a contact input for door 1 only, and the "closed" contact event and the remote
"always open" log entry have not yet been seen from a real device.

The plugin does not send a lock command when it starts, so a restart never clicks the
relay.
