---
"@s2-dev/streamstore": patch
---

Reject incomplete compressed reads and missing response bodies. Limit non-streaming responses to 8 MiB and error bodies to 1 MiB.

Drain accepted producer submissions on close, respect batch backpressure, and release HTTP/2 requests promptly during shutdown and reconnects.

Validate the 253-byte stream name limit, reject dot segments in stream names and access token IDs, and report invalid retention policies, encryption keys, and location responses as SDK errors.
