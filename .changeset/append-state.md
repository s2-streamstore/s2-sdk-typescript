---
"@s2-dev/streamstore": minor
"@s2-dev/resumable-stream": patch
---

Use `session.state()` or `producer.state()` to inspect status, pending bytes, pending and acknowledged counts, and the last acknowledged batch. Producers count records, including those in a partial batch.

**Breaking:** Replace `lastAckedPosition()` and `failureCause()` with `state().lastAck` and `state().failure`. Custom append sessions must implement `state()`. Await `producer.submit()` before closing to ensure acceptance. Pending submissions that have reserved space but have yet to pass validation now reject on close.

Producer tickets and `producer.readable` now return a `RecordAck` in place of `IndexedAppendAck`. Use `ack.seqNum` and `ack.batch` in place of `ack.seqNum()` and `ack.batchAppendAck()`. The record's index is `ack.seqNum - ack.batch.start.seqNum`. Upgrade `@s2-dev/resumable-stream` alongside the SDK.
