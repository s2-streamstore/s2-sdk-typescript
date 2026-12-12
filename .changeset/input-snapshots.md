---
"@s2-dev/streamstore": patch
---

The SDK copies what it is given when a call is made, so changing an object or `Uint8Array` afterwards does not change what is sent.

- This covers arguments to every call, read and session options, and records and batches passed to `append()`, `submit()`, `BatchAccumulator.push()`, `Batcher` and `batchRecords()`.
- Before, a change made while a call was waiting, retrying or batching could reach the server.
- Batches from `BatchAccumulator`, `Batcher` and `batchRecords()` hold copies of the records, not the objects that were passed in.
