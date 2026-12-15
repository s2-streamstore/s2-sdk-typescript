---
"@s2-dev/streamstore": minor
---

**Breaking:**

- Access `session.readable`, `session.acks()`, or `producer.readable` before submitting writes to receive every acknowledgment. Writers that only use tickets no longer buffer a second copy of each acknowledgment.
- Canceling the reader now closes the session or producer and waits for accepted writes to finish instead of aborting immediately, and rejects if a drained write fails (including `producer.readable.cancel()`, which previously swallowed close errors). To stop immediately, abort the writable or the session's signal.

Aborting with no pending work now closes cleanly.
