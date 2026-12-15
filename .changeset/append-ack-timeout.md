---
"@s2-dev/streamstore": patch
---

Give each pending HTTP/2 append a full timeout once it becomes the oldest batch awaiting acknowledgment. Slow response headers or earlier batches could cause unnecessary retries and duplicate writes.
