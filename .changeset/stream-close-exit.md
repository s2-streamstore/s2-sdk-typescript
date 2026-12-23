---
"@s2-dev/streamstore": patch
---

Fix `await stream.close()` never settling when it is the last thing a Node script does over the s2s transport: Node exited with code 13 ("unsettled top-level await") because the HTTP/2 connection being closed did not keep the event loop alive.
