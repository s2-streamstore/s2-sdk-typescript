---
"@s2-dev/resumable-stream": major
---

Vercel `resumable-stream` parity, automatic > 1 MiB payload chunking, chat stop, abortable sources, request rejoin, and durability fixes.

- Automatic chunking and reassembly for payloads exceeding S2's 1 MiB record limit (such as 10 MiB+ tool outputs or files) across both `@s2-dev/resumable-stream` and all chat adapters (`./aisdk`, `./anthropic`, `./tanstack-ai`).
- Vercel `resumable-stream` API parity on `createResumableStreamContext`: added `createNewResumableStream` (streaming directly to S2 without buffering an unread tee branch for AI SDK's `consumeSseStream`), `resumeExistingStream`, `hasExistingStream`, `skipCharacters` support, explicit config (`accessToken`, `basin`, `endpoints`, `compression`, `s2`, `onPersistError`), shared S2 client pooling, and `close()`.
- `chat.stop(streamName)` ends the active generation; readers get the adapter's stop events (`{ type: "abort" }` for AI SDK).
- `makeResumable` accepts `(signal) => source` (and `ReadableStream` sources), called after the claim; `signal` aborts on stop or takeover.
- `requestId`: a retry rejoins the active generation instead of getting 409.
- `ResumableChatConfig` accepts `onPersistError`, `compression`, or an existing `s2` client, and `Chat` exposes `close()`.
- `readStoredChunks` exported from `./aisdk` and `./tanstack-ai` to read stored chunks with multipart reassembly and safe replay cursors.
- `session` mode honors `leaseDurationMs`, so a crashed writer no longer locks the stream.
- Tail-first fence lookups and generation-start encoding in terminal fences keep idle replays, stops, and shared-mode claims O(1) without scanning large previous payloads.
- Fix shared and session takeovers so they respect intervening writes. Reconnected readers stay within the original generation, and interrupted session clients receive an error before the next turn.
- Finish AI SDK responses and replays with the `[DONE]` event. A server-side stop cancels an idle `ReadableStream` source even while a read is pending.
- Fix: TanStack stop finishes the persisted active runs, including when called from another server instance.
- Fix: disconnecting an idle SSE reader releases its S2 subscription without stopping generation.
- Fix: concurrent Anthropic example requests cannot append duplicate user turns before claiming a generation.
- Fix: `createResumableStream` and `createNewResumableStream` write a terminal error fence when `makeStream()` throws, and default background persistence failures to `console.error` instead of silently swallowing them behind `debugLog`.
- Fix: `subscribe` (`./anthropic/client`) and `createConnection` (`./tanstack-ai/client`) surface errors thrown by user-supplied `url`/`headers` factories instead of retrying forever, and TanStack AI `subscribe()` yields a synthetic `RUN_FINISHED` on a clean empty 200 SSE response.
- Fix: chunks over 1 MiB hung the response and replays.
- Fix: readers hung when persistence failed.
- Fix: trims could truncate a lagging reader.
- Fix: replay of long `session` streams slowed down as they grew.
- Fix: a `fromSeqNum` past the tail failed instead of replaying from the start.
- **Breaking:** `resumableStream` / `createResumableStream` no longer call `.tee()` — they write directly to S2 and return a lazy `pull()`-based S2 tail reader (matching `createNewResumableStream`).
- **Breaking:** default `leaseDurationMs` on chat adapters increased from `5000` to `60000`, and default `lingerDuration` on `createResumableStreamContext` lowered from `500` to `50`.
- **Breaking:** `waitUntil` is a required `createResumableChat` config field (`fn | null`), no longer a `makeResumable` option, and `createResumableStreamContext` requires it as Vercel's does. `delivery: "replay"` no longer holds the POST open when `waitUntil` is absent; pass `null` on long-running servers.
- **Breaking:** the `waitUntil` promise no longer rejects; use `onPersistError`.
- **Breaking:** requires `@s2-dev/streamstore` >= 0.34.0.
