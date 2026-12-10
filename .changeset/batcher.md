---
"@s2-dev/streamstore": minor
---

**Breaking:** `BatchTransform` is now `Batcher`, and `BatchTransformOptions` is `BatcherOptions`. The `BatchOutput` type is gone; use `AppendInput`.

`Batcher` behaves differently in three ways:

- It waits for each batch to be read before it accepts more records or lets the linger timer emit another batch. Before, batches queued up without a reader.
- A record that would move a batch's end past `Number.MAX_SAFE_INTEGER` is rejected when it is written, not when its batch is emitted.
- Aborting `writable` or cancelling `readable` stops it at once and drops the partial batch, even while a write is waiting.

`Batcher` is no longer a subclass of `TransformStream`. It still has `readable` and `writable` and works with `pipeThrough()`.

New: `BatchAccumulator` builds batches one record at a time without a timer, and `batchRecords(records, options)` lazily splits an iterable of records into batches.
