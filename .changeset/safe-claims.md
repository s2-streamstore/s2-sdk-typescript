---
"@s2-dev/resumable-stream": major
---

Claim streams safely, in every integration.

- A claim whose reply was lost is now recognized as made. Before, a retry that met the claim's own fence was taken for another writer: the generic API never ran its source or tailed an empty stream, and a chat answered `409`, or, with a `requestId`, rejoined a generation nobody wrote.
- A claim whose outcome an error left open, as when every reply was lost, is sent again, which settles it. If that is lost too, the claim throws.
- A stream whose records have expired can be claimed again: after its last generation ended, or after the lease of a generation that never ended. S2 keeps a stream's fencing token after its records go, so a chat or a reused stream ID answered `409` or `null` until the stream was deleted. A stream cleared by a trim, which leaves the trim itself readable, counts as expired too. A lazy reader of an expired stream ends with an error instead of reading the next generation. The generic context takes a `leaseDurationMs` option, 60 seconds by default, as chats already did.
- A claim that races another, or a stream deleted along the way, looks again instead of failing. A `session` chat whose last generation ended behind a later trim is claimed at once, instead of answering `409` forever.
- Claims no longer set record timestamps from the server's clock.
- `persistToS2` recovers from an append that landed even when its conflict arrives bare, as after a re-send by Bun's `fetch` that the SDK never saw.
- **Breaking:** `createResumableStream` and `readableStreamToAsyncIterable` are no longer exported. Use `createResumableStreamContext`. Without them, the per-call `S2` client they could create, and its leak when a returned stream went unread, are gone.
