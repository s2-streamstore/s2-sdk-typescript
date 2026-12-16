---
"@s2-dev/streamstore": minor
"@s2-dev/resumable-stream": minor
---

Use `batchRecords(records, options)` to split an iterable into append batches, or `BatchAccumulator` to build one batch at a time. When a record would exceed both the batch size and the safe sequence number range, the batcher now emits the previous batch before reporting the error.

**Breaking:** Replace `BatchTransform` with `Batcher`, `BatchTransformOptions` with `BatcherOptions`, `BatchOutput` with `AppendInput`, and `producer.batchTransform` with `producer.batcher`. For automatic batching and appending, use `await stream.producer(options)`.

Upgrade the two packages together. `@s2-dev/resumable-stream` now uses `stream.producer()` and requires `@s2-dev/streamstore` 0.35.0 or later.
