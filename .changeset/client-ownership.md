---
"@s2-dev/streamstore": minor
---

Add `S2.close()` to abort active calls and sessions and release client connections. Requests after close fail with `ClientClosedError`. Each client now owns its HTTP/2 pool. Connections carry up to 50 sessions and close after 90 seconds idle.

**Breaking:** The SDK copies inputs when you submit them and computes batch sizes from the records. Changing buffers or settings afterward no longer changes pending requests. The default HTTP/2 connection window now fits up to 50 stream windows. A smaller configured window limits how many sessions share a connection.
