---
"@s2-dev/streamstore": minor
"@s2-dev/resumable-stream": patch
---

**Breaking:** record and position timestamps are numbers of milliseconds since the Unix epoch, not `Date`. This covers `ReadRecord.timestamp`, `StreamPosition.timestamp` (in `AppendAck`, tails and `ReadUnwrittenError`), and the inputs `AppendRecord` `timestamp`, `start.from.timestamp` and `stop.untilTimestamp`. Use `new Date(record.timestamp)` to get a `Date`, and `date.getTime()` to pass one.

**Breaking:** numbers are no longer rounded or clamped. A fraction, a negative value, `NaN`, an infinity, or an integer above `Number.MAX_SAFE_INTEGER` fails with `ValidationError` before any request is sent. This applies to read `seqNum`, `timestamp`, `tailOffset`, `count`, `bytes`, `untilTimestamp` and `waitSecs`, to `retentionPolicy.ageSecs` and `deleteOnEmpty.minAgeSecs`, to `matchSeqNum`, and to the `BatchTransform` and append session options. Read `count` and `bytes` must be at least 1, and `maxBatchBytes` at least 8.

**Breaking:** `new S2()` checks its timeout and retry settings: `maxAttempts` must be an integer of at least 1, both timeouts must be greater than 0, and `maxBaseDelayMillis` must not be less than `minBaseDelayMillis`.

**Breaking:** metrics `start` and `end` take a `Date` only, between 1970 and 2106, and access token `expiresAt` takes a `Date` or RFC 3339 string only, within years 0000 to 9999. Neither accepts a number of milliseconds any more.
