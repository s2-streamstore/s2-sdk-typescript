---
"@s2-dev/streamstore": minor
---

Add `AppendSession.flush()` and support `flush({ signal })` on append sessions and producers. Canceling a wait leaves accepted appends running.

**Breaking:** Custom `AppendSession` implementations must implement `flush()`. Direct `Producer.flush()` and `Producer.close()` now cover accepted records only. Await `writer.write()` before flushing or use `writer.close()` to drain queued writes.
