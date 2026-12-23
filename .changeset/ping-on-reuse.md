---
"@s2-dev/streamstore": patch
---

An HTTP/2 connection reused after being idle is now pinged once the keep-alive interval has passed since it went idle, or at once if it already has. Before, a connection that died while idle could go unnoticed for up to another whole interval.
