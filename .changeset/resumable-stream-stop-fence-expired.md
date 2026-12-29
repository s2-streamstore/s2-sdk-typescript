---
"@s2-dev/resumable-stream": patch
---

Fail closed with `StreamExpiredError` when an active `stop-` fence's opening claim cannot be read during replay (SPEC R7/D1).
