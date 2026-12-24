---
"@s2-dev/streamstore": patch
---

Cancel shared HTTP/2 connection attempts on `AbortSignal` once all waiting calls abort, and force-close idle or stalled HTTP/2 connections instead of hanging during `stream.close()` (fixing hangs on Bun 1.4.x after cancelling a read session and releasing stalled sockets so the process can exit).
