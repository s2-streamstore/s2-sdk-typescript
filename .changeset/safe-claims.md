---
"@s2-dev/resumable-stream": major
---

Claim streams safely, in every integration.

- A claim whose reply was lost is now recognized as made. Before, a retry that met the claim's own fence was taken for another writer: the generic API never ran its source or tailed an empty stream, and a chat answered `409`, or, with a `requestId`, rejoined a generation nobody wrote.
- A claim whose outcome an error left open, as when every reply was lost, counts as made if its fence is stored where it would be.
- A stream whose records have expired can be claimed again: after its last generation ended, or, for `shared` and `session` chats, after the lease of a generation that never ended. S2 keeps a stream's fencing token after its records go, so a chat or a reused stream ID answered `409` or `null` until the stream was deleted. A lazy reader of an expired stream ends with an error instead of reading the next generation.
- `persistToS2` recovers from an append that landed even when its conflict arrives bare, as after a re-send by Bun's `fetch` that the SDK never saw.
- **Breaking:** `createResumableStream` and `readableStreamToAsyncIterable` are no longer exported. Use `createResumableStreamContext`. Without them, the per-call `S2` client they could create, and its leak when a returned stream went unread, are gone.
