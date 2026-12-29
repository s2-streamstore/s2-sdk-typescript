---
"@s2-dev/resumable-stream": patch
---

Run `tailStringRecords`'s reconnect incarnation check even when record 0 was initially unreadable, failing closed if the reconnected stream's incarnation cannot be verified (SPEC A5/I5/D4).
