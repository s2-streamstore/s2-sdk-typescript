---
"@s2-dev/streamstore": minor
---

Add `nextEvent()` to read sessions. It returns the next record as `{ type: "record", record }`, or the heartbeat the server sends while the session is caught up as `{ type: "heartbeat", tail }`, and `null` once the session ends. Reading the session as a stream still hides heartbeats.
