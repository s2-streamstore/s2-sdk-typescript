---
"@s2-dev/streamstore": minor
---

**Breaking:** a read session now fetches only while you are reading from it, and its state accessors are properties.

- `readSession()` sends no request. The first request is sent when you first read, and its errors surface from that read. The session no longer fetches ahead of the reader.
- `session.nextReadPosition()` is now `session.nextSeqNum`, a number. `session.lastObservedTail()` and `session.isCaughtUp()` are now the properties `session.lastObservedTail` and `session.isCaughtUp`. `session.isOpen` is new.
- `session.caughtUp()` is removed. Use `for await (const record of session.untilCaughtUp())`, which yields records until the session has read through the tail and then ends, leaving the session open.
- The transports no longer read ahead either: a slow reader slows the server down instead of filling memory, and the 20 s heartbeat timeout only runs while a read is waiting for the server. The SSE heartbeat timeout is now 20 s, down from 25 s.
- A read session fails with `ProtocolError` when the server sends records out of order, before the session's position, or a tail that goes backwards.
- A read session with no `count`, `bytes`, `until` or `wait` treats a response that ends as a lost connection and retries, instead of finishing.
- `CaughtUpTracker`, `CaughtUpBatch` and `CaughtUpBoundary` are no longer exported.

Read sessions accept `retryPolicy: "unbounded"` to keep retrying retryable errors past `maxAttempts`. `S2.close()` now also ends open read sessions with `AbortedError`, and read session requests send the `s2-attempt` header.
