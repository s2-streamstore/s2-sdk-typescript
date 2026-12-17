---
"@s2-dev/resumable-stream": patch
---

Recover from sequence-number mismatches caused by retried appends whose previous attempt already committed before a connection drop, instead of dropping remaining chunks and leaving readers waiting for a terminal fence.
