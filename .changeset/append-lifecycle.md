---
"@s2-dev/streamstore": minor
---

**Breaking:** Access `session.readable`, `session.acks()`, or `producer.readable` before submitting writes to receive every acknowledgment. Writers that only use tickets no longer buffer a second copy of each acknowledgment.

Canceling the reader now waits for accepted writes to finish. To stop immediately, abort the writable or the session's signal. Aborting with no pending work now closes cleanly.
