---
"@s2-dev/streamstore": patch
---

Retry an append whose acknowledgement timed out on a new HTTP/2 connection, so a pooled connection that died while idle no longer uses up every attempt.
