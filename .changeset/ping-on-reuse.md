---
"@s2-dev/streamstore": patch
---

An HTTP/2 connection reused after being idle for longer than the keep-alive interval is now pinged at once, so a connection that died while idle is found without waiting for the next interval.
