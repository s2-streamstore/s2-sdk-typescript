---
"@s2-dev/streamstore": minor
"@s2-dev/resumable-stream": patch
---

Append sessions and `Producer` follow the shared SDK spec's state rules.

**Breaking:**

- `Producer` owns its append session. Create one with `stream.producer({ lingerDurationMillis, maxBatchRecords, maxUnackedBytes, ... })` instead of `new Producer(new Batcher(...), await stream.appendSession())`. `producer.appendSession` and `producer.pump` are gone.
- A producer ticket resolves to a `RecordAck` with `seqNum` and `batch` properties. `ack.seqNum()` is now `ack.seqNum`.
- `maxInflightBytes` is renamed `maxUnackedBytes`, and `maxInflightBatches` is removed.
- `session.lastAckedPosition()` and `session.failureCause()` are replaced by `session.state()`, which returns `status`, `failure`, `unackedBytes`, `unackedBatches`, `ackedBatches` and `lastAck` in one snapshot. `producer.state()` returns the same with `unackedRecords` and `ackedRecords`.
- An append session sends no request until its first batch is submitted.
- An invalid batch or record is rejected by `submit()` and leaves the session open.
- `Batcher.flush()` is removed.

Added:

- `flush()` on append sessions and producers waits for everything submitted so far.
- `S2.close()` aborts the client's open append sessions and producers, and later `basin()` and `stream()` calls throw `ClientClosedError`.
- Every append request carries an `s2-attempt` header.
