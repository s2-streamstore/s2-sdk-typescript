---
"@s2-dev/streamstore": patch
---

Release HTTP/2 append requests after 90 seconds without pending batches or when the server ends an idle response. The session stays open and sends the next batch on a fresh request.
