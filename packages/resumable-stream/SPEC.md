# Resumable stream protocol

This document specifies how `@s2-dev/resumable-stream` stores streams in S2, how its writers and readers behave, and what each entry point promises. The code must uphold the [invariants](#8-invariants), and the [model test](#11-verification) checks them.

**Contents:**
1. [Terms](#1-terms)
2. [What we rely on from S2](#2-what-we-rely-on-from-s2)
3. [Records](#3-records)
4. [Stream layouts](#4-stream-layouts)
5. [Lifecycle](#5-lifecycle)
6. [Operations](#6-operations)
7. [Interface](#7-interface)
8. [Invariants](#8-invariants)
9. [Failure model](#9-failure-model)
10. [Design decisions](#10-design-decisions)
11. [Verification](#11-verification)

## 1. Terms

| Term | Meaning |
| --- | --- |
| **Stream** | One S2 stream, named by the caller: a stream ID, a chat's name, or `<prefix><runId>` for a TanStack run. |
| **Incarnation** | One life of a stream, from its creation to its deletion. A stream recreated under the same name is a new incarnation, whose sequence numbers start again at 0. |
| **Generation** | One response written to a stream: a claim, its data, and its final fence. A generic stream or TanStack run holds one generation per incarnation. A chat stream holds one after another. |
| **Writer** | The process that claimed a generation and appends to it. It is called the producer in the TanStack adapter. |
| **Reader** | Anything that reads a generation back: a lazy reader, a resume, a replay, or a TanStack join. |
| **Token** | The fencing token a claim sets. It is unique to that claim, so it identifies the generation. |
| **Lease** | How long a generation may go without a new record before it is taken for dead. |
| **Foreign record** | A record that someone other than the writer may append, anywhere: a trim, or a TanStack cancel request. |

## 2. What we rely on from S2

These are assumptions. Each line says what breaks if it stops holding.

| | Assumption | What depends on it |
| --- | --- | --- |
| A1 | An append is atomic and ordered: all of its records land, contiguously and in order, or none do. | A claim lands whole, and a final chunk lands with its marker. |
| A2 | Only a fence command changes a stream's fencing token. The token survives trims, retention, and the loss of every record. A recreated stream starts with no token. | Writers are fenced. Claim outcomes are recognized. Expired streams can be reclaimed. |
| A3 | On append, S2 checks the fencing token before `matchSeqNum`. | A retry of a claim that landed fails on the claim's own token. |
| A4 | A record's timestamp is S2's arrival time, unless the client sets one. We never set one. | Leases are judged by S2's clock. |
| A5 | A deleted and recreated stream restarts its sequence numbers at 0. | Sequence numbers alone never identify a generation; tokens do. |
| A6 | A read from a trimmed position starts at the first record still stored. A read session reports when it has caught up with the tail. | Readers detect expiry. |
| A7 | An append holds at most 1000 records and 1 MiB, a record at most 1 MiB, and a fencing token at most 36 bytes. | Chunk splitting, batching, and the room left for the final marker. |
| A8 | A conflict can arrive without the SDK's "indefinite" wrapper even though an earlier attempt landed. Bun's `fetch` before 1.3.14 re-sends a request without the SDK seeing it. This applies wherever unary calls still go over `fetch`: `http://` endpoints, servers without HTTP/2, older Bun, and a replaced `globalThis.fetch`. Elsewhere, Node and Bun 1.3.11+ send them over HTTP/2. | Writers treat a bare conflict as possibly landed. |

## 3. Records

Every record in a stream is one of these:

| Record | Body | Headers | Written by |
| --- | --- | --- | --- |
| **Claim fence** | The token: `session-…`, `req-<request digest>-…` or `run-…` | `["", "fence"]` | The writer, to start a generation. |
| **Final fence** | `end-…` or `error-…`, optionally `<generation start in base 36>-` before the random part | `["", "fence"]` | The writer at the end; or a stop, a cancel, or a reader ending a dead generation. |
| **Stop fence** | `stop-<generation start in base 36>-…` | `["", "fence"]` | A chat stop, before stop events derived from the stored chunks. |
| **Data** | A chunk: UTF-8 text or JSON | none | The writer. |
| **Data part** | A slice of a chunk over the record limit | `["part", "first" \| "more" \| "last"]` | The writer. |
| **Heartbeat** | empty | `["s2-heartbeat", ""]` | The writer, while its source is quiet. |
| **Final marker** | empty | `["s2-final", ""]` | The TanStack writer, in the same append as the record that completes the run's final chunk. |
| **Cancel request** | empty | `["s2-cancel", ""]` | `cancelRun`, under the run's token. |
| **Trim** | — | S2 command | Anyone. |

Encoding rules:
- **Chunks within one record.** A chunk of at most 32 KiB is a string record, and one of at most 1 MiB is a bytes record.
- **Larger chunks** are split on UTF-8 code point boundaries into data parts, all within one generation. A reader reassembles them, and drops parts that never got their `last`.
- **Bodiless records carry no data.** Readers skip every record with an empty body before reassembly, so heartbeats, markers and cancel requests can sit between a chunk's parts.
- **No timestamps from the client.** Writers never set record timestamps (A4).

## 4. Stream layouts

**Generic resumer** and **chat `single-use`:** one generation.

```
seq   0          1      2            n-1     n
      claim T    data   data   ...   data    final (end- | error-)
```

**Chat `shared`:** generations one after another. A claim trims every generation before the previous one, in the same append, so at most two are stored.

```
      ... final(G1) | claim T2  trim(<G1)  data ... final(G2) | claim T3  trim(<G2) ...
```

**Chat `session`:** generations one after another, never trimmed by the adapter; basin retention bounds the stream. A takeover first ends the abandoned generation with an error chunk and a final fence.

**TanStack run:** one run per stream; run IDs are never reused.

```
      claim run-…   run.accepted   chunk ...   final chunk  [s2-final]   final (end-)
                         heartbeats and cancel requests may appear between them
```

## 5. Lifecycle

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Absent
    Absent --> Held: claim at 0
    Held --> Ended: final fence (end, stop, error)
    Held --> Ended: a reader ends it, dead past its lease
    Held --> Held: chat takeover after the lease
    Ended --> Held: next chat generation (shared, session)
    Ended --> Expired: retention removes every record
    Held --> Expired: retention, while abandoned
    Expired --> Held: claim at the tail over the kept token
    Expired --> Absent: delete-on-empty
```

- **Absent:** the stream doesn't exist; it was never written, or it was deleted. A claim creates a new incarnation.
- **Held:** a generation is in progress, under its token.
- **Ended:** the last generation has its final fence and its records are readable. A generic stream or `single-use` chat is done. `shared` and `session` chats can start the next generation.
- **Expired:** no records of its generations are left, though foreign ones may be, and S2 keeps the token (A2). The stream is free if that token is final, or once the abandoned generation's lease is over.

## 6. Operations

### 6.1 Claim

A claim appends a fence carrying a fresh, unique token. The append is conditional on the fencing token S2 should hold, and pinned with `matchSeqNum` at the tail the claim saw. Every claim is appended by one step that settles its outcome, and generic and chat claims share one procedure, the table below. A claim answers **claimed at *s***, **in use**, or **throws**, and never guesses.

| Stream as found | Generic, `single-use` | `shared` | `session` |
| --- | --- | --- | --- |
| Absent | claim at 0 | claim at 0 | claim at 0 |
| Our token is current: a retry of our own claim | **claimed** | **claimed** | **claimed** |
| Outcome unknown: every reply lost | send the same append again, which settles it; if that is lost too, **throw** | same | same |
| Held, within the lease or with no lease | **in use** | **in use** | **in use** |
| Held, past the lease, records readable | **in use**; a reader ends it first (6.6) | take over at the tail, trimming before the abandoned generation | end it with an error chunk and a final fence, then claim, in one append |
| Ended, records readable | **in use** | claim at the tail, trimming before the previous generation | claim at the tail |
| Expired under a final token | claim at the tail | same | same |
| Expired under a held token, past the lease | take over at the tail | same | same |
| Deleted during the claim | start over | same | same |

A TanStack run is claimed only when absent. Run IDs are never reused, so any other state means **in use**.

Rules:
- **A claim decides from the stream's last record,** whose position and timestamp give the tail. A `single` claim first tries the empty stream without reading, since most are new.
- **When no record is readable,** the claim asks S2 for the tail as well. A record appended between the two either changes the token or refreshes the tail's timestamp, so the claim still can't take a live generation.
- **A trim is looked past.** When the last record is a trim, or a takeover needs the token, the claim reads back to the stream's last fence. A stream where only trims are readable counts as expired.
- **A foreign trim counts as activity for the lease.** It can delay a takeover by one lease, never cause one.
- **A claim is enforced, not checked.** It is pinned at the tail it saw and on the token it expects, so anything appended since makes it fail (I10). After a failure it looks again, a bounded number of times, then answers **in use**.
- **A conflict on the claim's own token is proof** that the whole claim landed where it was pinned (A1, A3).
- **Any other conflict is final.** S2 holds another token or a later tail, and the claim, conditional on both, can't land after it.
- **Except a stop or an end.** Only those can follow the claim within its own call, if an attempt landed unseen, so the claim reads its position back. Its fence there means **claimed**: the writer's first append is then fenced, and the stop stands.
- **The token comes from the stream's last fence.** When no fence is readable, as after expiry, it comes from a conflict: the claim first expects no token, and S2's answer names the one it holds.

```mermaid
sequenceDiagram
    participant W as Writer
    participant S as S2
    W->>S: append [claim T], token "", at seq 0
    S--xW: reply lost
    W->>S: retry: append [claim T], token "", at seq 0
    S-->>W: fencing token mismatch, current = T
    Note over W: T is unique to this claim, so it landed at 0
```

### 6.2 Write

- **Every append is fenced.** It carries the generation's token and pins `matchSeqNum` to the writer's next position.
- **Writes are batched,** up to `batchSize` records, or for at most `lingerDuration` milliseconds, and within A7.
- **An append whose outcome is unknown** is reconciled by reading back what S2 stored at the pinned position. This covers a lost reply, a conflict after the SDK's retries, and a bare conflict (A8). The records are credited only if they are byte for byte ours. Otherwise the generation fails; it never guesses.
- **Final records go under the token only.** Those are the error chunk and the final fence. A retry after they landed fails on the new final token, so they can't be written twice.
- **A quiet writer heartbeats.** Once it has written nothing for a third of the lease, it appends a heartbeat through its own append path, so its position stays exact.
- **The writer watches for being stopped.** While idle, it polls the tail at least every `min(1 s, lease / 3)`. A fence it didn't write means it was stopped or taken over, so it cancels its source, even one waiting on a slow model. A cancel request (TanStack) aborts the source and lets TanStack write the end. Each poll can be aborted, so a finished writer never waits on one.
- **Foreign records don't stop a writer.** A trim or cancel request that takes the writer's pinned position is skipped, and the append is retried after it.
- **A writer outlives its response** where the platform allows. Persistence is handed to `waitUntil`, and a reader disconnecting never stops a generation.

### 6.3 End

- **Normal end:** the writer appends the final fence, `end-` on success or `error-` after an error chunk on failure, then stops writing.
- **A source that fails before it starts** (generic `makeStream()` throws) still gets an `error-` final fence, so readers end.
- **A generation ends once:** exactly one final fence, and nothing of the generation after it.
- **TanStack's final chunk** lands together with its final marker, so a run that finished but whose close never landed is recognized from its last record alone.

### 6.4 Stop and cancel

| Integration | Operation | Effect |
| --- | --- | --- |
| Generic | `stopStream(id)` | Appends a final fence under the token of the generation in progress, if there is one. The writer sees it within a poll and cancels its source. |
| Chat | `stop(name)` | Appends the adapter's stop events and a final fence, under the token. It returns `false` if no generation is in progress. The writer's source is aborted. |
| TanStack | `cancelRun(runId)` | Appends a cancel request under the run's token. The producer aborts with `RUN_CANCEL_REASON`, and TanStack writes the run's `RUN_ERROR` and end. Before the run starts, it ends the run in advance at seq 0. |

### 6.5 Read

One reader implementation serves every read. It reads **one generation**, identified by its claim's position *c* and token *T*, in **one** read session, and decides everything from the records that session delivers.

| | Rule |
| --- | --- |
| R1 | Start at *c*. The first record must be the claim fence with token *T*; otherwise the generation is gone, so answer **expired**. |
| R2 | If the session catches up with the tail before delivering the claim, the records are gone: **expired**. Detecting this must not depend on promise ordering. |
| R3 | Sequence numbers must be contiguous. A gap means records expired mid-read: **expired**. |
| R4 | Skip trims and records with an empty body. Reassemble data parts. |
| R5 | The final fence ends the read. `end` means complete. `error` means fail with the writer's error when it is known, or a generic one otherwise. For chats the stored error chunk comes first. |
| R6 | Another claim fence means the generation is over. A chat replay ends there; a generic read answers **expired**. |
| R7 | If *T* can't be established, because the claim itself expired, **fail closed**: answer **expired** and never guess ([D1](#10-design-decisions)). |
| R8 | While waiting, check liveness at least every `min(lease, 5 s)`. If no record has arrived for a whole lease by S2's clock, end the generation (6.6). |
| R9 | A failed S2 read is retried from the next sequence number while the reader is open. A permanent error, such as a missing permission, ends the read with that error. |
| R10 | **Readers are pull-based.** They open no S2 read until first pulled, fetch only as the consumer pulls, and abort the S2 read when cancelled. |

How each caller identifies a generation:
- **Lazy reader (generic):** it knows its own claim: *c* = claim position, *T* = its token.
- **Resume (generic):** reads the stream's first record (the claim) and last record, then reads that generation.
- **Chat replay and rejoin:** read the generation in progress, from its active fence (position and token).
- **Chat `session` live replay:** reads across generations by design. Its identity is the incarnation ([D2](#10-design-decisions)).
- **TanStack join:** the run's claim at seq 0, with R5 replaced by TanStack's own ending, which comes at the producer's close.

### 6.6 Liveness

- **Heartbeats keep quiet writers alive.** A live writer appends at least once every two thirds of a lease: data, or a heartbeat (6.2).
- **A reader ends a dead generation.** When a reader finds the generation's last record older than the lease by S2's timestamp, it ends it with one conditional append: under the generation's token, at the tail it saw. The append holds an error chunk and a final fence, or only the final fence if the generation's last chunk had already finished it. If another append lands first, the reader's fails and changes nothing.
- **Clock skew.** Readers compare their own clock against S2's timestamps, so server clocks must stay within a third of the lease of S2's.

## 7. Interface

### 7.1 Entry points and configuration

| Import | Contents | Optional peer |
| --- | --- | --- |
| `@s2-dev/resumable-stream` | `createResumableStreamContext`, its option and context types | — |
| `@s2-dev/resumable-stream/aisdk` | `createResumableChat`, `readStoredChunks`, chat types | `ai` >= 5.0.0 |
| `@s2-dev/resumable-stream/anthropic` | `createResumableChat`, chat types, `Chunk` | `@anthropic-ai/sdk` |
| `@s2-dev/resumable-stream/anthropic/client` | `subscribe`, `SubscribeOptions`, `Chunk` | — |
| `@s2-dev/resumable-stream/tanstack-ai` | `s2Stream`, `cancelRun`, `S2StreamOptions`, `S2StreamInit`, `S2StreamOffset` | `@tanstack/ai` ^1.15.0 |

`@s2-dev/streamstore` ^0.36.0 is a required peer.

Connection settings, wherever an entry point takes them:
- **Client:** an `S2` client you own (`s2`), or one the entry point creates from `accessToken`, `endpoints` and `compression`.
- **Environment defaults:** `S2_ACCESS_TOKEN`; `S2_ACCOUNT_ENDPOINT` and `S2_BASIN_ENDPOINT`; and `S2_BASIN` (generic resumer and TanStack).
- **Generic resumer only:** `S2_BATCH_SIZE` and `S2_LINGER_DURATION_MS`.
- **Lifetime:** a client an entry point created is closed by its `close()`. TanStack's default client lives for the process.

The basin needs **Create Stream on Append**. It should leave **Create Stream on Read** off, so that probing a missing stream answers `null` or `204` instead of creating it.

### 7.2 Generic resumer

`createResumableStreamContext(options)` returns a `ResumableStreamContext`. It is a drop-in for Vercel's `resumable-stream` API, with one stream ID per generation.

| Option | Default | Meaning |
| --- | --- | --- |
| `waitUntil` | required | Keeps persistence running after the response returns. `null` on long-running servers. |
| `s2` / `accessToken`, `endpoints`, `compression` | environment | See 7.1. |
| `basin` | `S2_BASIN` | |
| `batchSize` | `S2_BATCH_SIZE`, or `10` | Records per append. |
| `lingerDuration` | `S2_LINGER_DURATION_MS`, or `50` | Longest wait before a batch is appended, in milliseconds. |
| `leaseDurationMs` | `60000` | 6.6. |
| `onPersistError` | `console.error` | Persistence failures, and `createNewResumableStream`'s S2 errors. |

| Method | Behavior | Result |
| --- | --- | --- |
| `resumableStream(id, makeStream, skip?)` | If the stream's generation has ended, `null`. Otherwise claim (6.1). Claimed: write `makeStream()` (6.2) and return its lazy reader. In use: resume the generation that holds it, or `null` if it ended. | stream or `null` |
| `createNewResumableStream(id, makeStream, skip?)` | Claim. Claimed: write `makeStream()` and return its lazy reader. Otherwise `null`. | stream or `null` |
| `resumeExistingStream(id, skip?)` | Identify the stream's generation. Missing or ended: `null`. Otherwise read it (6.5). | stream or `null` |
| `hasExistingStream(id)` | Judge from the last record alone. | `null`, `true` or `"DONE"` |
| `resumeStream(id, skip?)` | Read the stream's generation from its start, even after it ended. | stream or `null` |
| `stopStream(id)` | 6.4. | — |
| `close()` | Close the client the context created. | — |

- **Errors:** `null` only ever describes stream state. S2 errors reject. The exception is `createNewResumableStream`, which the AI SDK's `consumeSseStream` does not await: it reports S2 errors to `onPersistError` and answers `null`.
- **`makeStream()`** is called only after a claim, and must return a `ReadableStream<string>`. If it throws, the generation gets its `error-` fence and the call rethrows.
- **Lazy readers:** the reader `resumableStream` and `createNewResumableStream` return reads the generation from S2. It opens no S2 read until pulled (R10), so an unread one, as in `consumeSseStream`, costs nothing. On an `error-` fence it fails with the source's own error.
- **`skip`** drops that many leading UTF-16 code units of the generation's text.

### 7.3 Chat adapter

`createResumableChat(config)` returns a `ResumableChat`. It is the same in `./aisdk` and `./anthropic`, which differ only in their chunks (7.3.1).

| Option | Default | Meaning |
| --- | --- | --- |
| `waitUntil` | required | As in 7.2. |
| `basin` | required | |
| `accessToken` or `s2`; `endpoints`, `compression` | — | See 7.1. |
| `mode` | `"single-use"` | The layout (4): `"single-use"`, `"shared"` or `"session"`. |
| `leaseDurationMs` | `60000` | 6.6, and when a claim may take over (6.1). |
| `batchSize` | `10` | Chunks per append. |
| `lingerDuration` | `50` | Longest wait before a batch is appended, in milliseconds. |
| `onError` | `"An error occurred."` | Maps a source's error to the error chunk's message. |
| `onPersistError` | `console.error` | Persistence failures. |

**`makeResumable(name, source, options?)`:**
- **`source`:** an async iterable or `ReadableStream` of chunks, or a function returning one (or a promise of one). A function runs only after the claim, with a signal that aborts on stop or takeover.
- **Claim:** made per `mode` (6.1).
  - **With `requestId`,** the token starts with a digest of it, so a retry of the same request recognizes its own generation. That retry rejoins the generation instead of getting `409`.
  - **The rejoin's response:** with `delivery: "response"` it streams the generation from its start; with `"replay"` it answers `202`.
- **Responses:**

| Status | When | Body |
| --- | --- | --- |
| `200` | Claimed or rejoined, `delivery: "response"` (the default) | The generation as SSE (7.3.1), read back from S2. |
| `202` | `delivery: "replay"` | Empty, `Cache-Control: no-store`; the client reads `replay`. |
| `409` | The stream is in use by another request | `Stream already in use`. |

- **On a source error,** the writer appends the adapter's error chunk and an `error-` fence.

**`replay(name, options?)`:**

| Mode | Behavior | Empty |
| --- | --- | --- |
| `single-use`, `shared` | The generation in progress, from its start, until its final fence. | `204` when none is in progress. |
| `session` | The stored chunks from `fromSeqNum` (default `0`) through the generation in progress, until its final fence. | `204` when there is nothing to send. |
| `session`, `live: true` | Everything from `fromSeqNum`, across generations, staying open at the tail. | — |

**`stop(name)`** follows 6.4 and resolves to whether a generation was in progress. **`close()`** closes the client the chat created.

**`readStoredChunks(stream, fromSeqNum?)`** (`./aisdk` only) yields `{ chunk, nextSeqNum }` for the chunks stored now, reassembled, without waiting for new ones. You own `stream`.

#### 7.3.1 Chunks on the wire

| | AI SDK | Anthropic |
| --- | --- | --- |
| Chunk | `UIMessageChunk` | `RawMessageStreamEvent`, or the error envelope |
| Response headers | the AI SDK's `UI_MESSAGE_STREAM_HEADERS` | `text/event-stream`, `no-cache`, `keep-alive`, `X-Accel-Buffering: no` |
| SSE frame | `id: <next seq>`, `data: <chunk>` | `event: <chunk type>`, `data: <chunk>`, `id: <next seq>` |
| End of a clean response | `data: [DONE]` | — |
| Error chunk | `{ type: "error", errorText }` | `{ type: "error", error: { type: "api_error", message } }` |
| Stop events | `{ type: "abort" }` | the events that close the open content block and the message: `content_block_stop`, `message_delta`, `message_stop` |

Each SSE `id` is the next sequence number to read; a client resumes from it.

### 7.4 Anthropic browser client

`subscribe(options)` returns an async iterable of `Chunk`s.

| Option | Default | Meaning |
| --- | --- | --- |
| `url` | required | The replay URL. A string gets `?from=<cursor>` on reconnect; a function receives the cursor. |
| `signal` | — | Ends the subscription. |
| `fetch` | `globalThis.fetch` | |
| `headers` | — | Headers for every request, or a function returning them. |
| `credentials` | `"same-origin"` | |
| `reconnectBackoffMs` | `[0, 250, 500, 1000, 2000, 5000]` | Waits between reconnects. The last value repeats, and any event resets the schedule. `[]` turns reconnects off. |

Behavior:
- **Requests:** each request is a `GET`. The cursor is the last SSE `id` received.
- **Reconnects:** when the body ends or drops, it reconnects from the cursor. A transient failure (network, `408`, `429`, `5xx`) is retried on the same schedule.
- **Endings:** it ends when a response is `204`, when `signal` aborts, or with reconnects off, when the body ends. A permanent failure (other `4xx`) ends it with an error.
- **Consumer errors:** an error the consumer throws into the iterator propagates to the consumer, and never triggers a reconnect.

### 7.5 TanStack AI

`s2Stream(source, options?)` returns TanStack's `StreamDurability`. Pass it as `durability.adapter` where a run is produced, and as `adapter` where one is joined. It works with TanStack's SSE, NDJSON and JSON response helpers.

- **`source`:** the `Request` carries the run ID (`X-Run-Id`, or `?runId`) and where to resume (`Last-Event-ID`, or `?offset`). Without a `Request`, pass `{ runId, offset? }`. Without an offset, the call produces the run.
- **Errors:** it throws if the run ID is missing or contains CR or LF, if the offset is invalid, or if an option is out of range.

| Option | Default | Meaning |
| --- | --- | --- |
| `s2` | one client for the process, from the environment | See 7.1. |
| `basin` | `S2_BASIN` | |
| `streamPrefix` | `"tanstack-ai/runs/"` | Each run's stream is this prefix and its run ID. |
| `abortController` | — | Where a run is produced: aborted with `RUN_CANCEL_REASON` when the run is cancelled (6.4). Pass the same one to `chat()` and the response helper. |
| `leaseDurationMs` | `30000` | 6.6. |
| `firstChunkDeadlineMs` | `1000` | How long a join from the start or at `now` waits for a run to appear. |

| Member | Behavior |
| --- | --- |
| `resumeFrom()` | The resume offset from `source`, or `null`. |
| `append(chunks)` | Claims the run on its first call (6.1), then writes the chunks (6.2). It resolves to each chunk's offset, and refuses anything after the run's final chunk. After a cancel or a reader's takeover, it fails with an `AbortError`. |
| `close()` | Appends the final fence (6.3). It claims the run first if nothing was appended, so readers still see an end. |
| `read(offset, signal?)` | Yields `{ offset, chunk }` until the producer's close (6.5). An `offset` of `"-1"` waits up to `firstChunkDeadlineMs` for the run, then reads it from the start. `"now"` reads from the tail at call time, including a chunk still being written. A number reads after that offset. An unknown or expired run fails. |
| `snapshot()` | The chunks stored when called, reassembled, without waiting. |

Offsets are sequence numbers: a chunk's offset is the sequence number of its last record, and a resume continues after it.

`cancelRun(runId, options?)` stops a run from any server (6.4). It takes `s2`, `basin` and `streamPrefix`. It resolves to `true` if it recorded the cancel while the run was going, and `false` if the run had already ended. A run whose final chunk was already on its way can still finish.

## 8. Invariants

| | Invariant |
| --- | --- |
| I1 | **One writer.** Only the writer holding a generation's token can append to it. |
| I2 | **Exactly once.** Each record a writer sends is stored at most once, in order. A write reported as done is stored exactly once. |
| I3 | **Claims are certain.** A claim answers *claimed* only when its fence is stored, *in use* only when its fence can't land, and throws when it can't tell. |
| I4 | **One generation per read.** A reader delivers records of exactly the generation it identified, in order, with no gaps or repeats. |
| I5 | **Fail closed.** When a reader can't prove which generation it has, it answers `null` or "expired", never another generation's data. |
| I6 | **Every read ends:** at the final fence, at expiry, or once the writer is dead past its lease. |
| I7 | **A generation ends once:** one final fence, and none of its records after it. |
| I8 | **A quiet writer is never taken for dead.** Its heartbeats keep the lease from running out. |
| I9 | **Foreign records are inert.** Trims and cancel requests never change what a reader delivers, and never make a writer fail. |
| I10 | **No check-then-act.** Every decision that is acted on is enforced by a conditional append (token and `matchSeqNum`) or re-checked by the same read session that delivers the data. |
| I11 | **Readers cost what is read.** No S2 read opens before a reader is pulled, records are fetched only as they are consumed, and cancelling a reader ends its S2 read. |
| I12 | **Stopping stops.** A stop ends the generation for its readers and cancels its writer's source, even an idle one. |

## 9. Failure model

| Fault | Handled by | Invariants |
| --- | --- | --- |
| An append's reply is lost, on any attempt | the token proves the claim landed, or a resend settles it (6.1); read-back for data (6.2) | I2, I3 |
| Every attempt of a claim is lost | the claim throws; if it landed, its lease runs out and it is taken over (6.1, 6.6) | I3, I6 |
| A request is re-sent without the SDK seeing it | a bare conflict is treated as possibly landed (A8) | I2, I3 |
| Two writers race for a stream | fencing token and `matchSeqNum` | I1 |
| A writer crashes mid-generation | heartbeats stop; a reader ends it after the lease (6.6); the next claim proceeds | I6, I7 |
| A writer is quiet for a long tool call | heartbeats | I8 |
| A writer is stopped while waiting on its source | its watcher cancels the source (6.2) | I12 |
| A reader's connection to S2 drops | retried from the next sequence number (R9) | I4, I6 |
| A slow or gone consumer | pull-based readers; cancel aborts the S2 read (R10) | I11 |
| Retention removes records | claims at the tail (6.1); readers fail closed (R1–R3, R7) | I3, I5 |
| The stream is deleted and recreated | generations are identified by token, not position (R1) | I4, I5 |
| A foreign trim or cancel request lands | skipped by readers (R4) and writers (6.2) | I9 |
| Server clocks drift | leases are judged by S2's timestamps; skew must stay within a third of a lease | I8 |

## 10. Design decisions

| | Decision | Why |
| --- | --- | --- |
| D1 | **Fail closed when a generation's claim has expired** (R7). Basin retention must exceed the longest generation. | Correctness over availability: without its claim, a generation can't be told apart from a replacement. |
| D2 | **Chat `session` cursors carry the stream's incarnation** as well as the sequence number. | Otherwise a cursor from before a delete and recreate points into the new incarnation. |
| D3 | **Every writer has a lease,** generic streams included. | An abandoned stream ends and can be claimed again, instead of staying held forever. |
| D4 | **Identity is a token, never a position.** | Sequence numbers restart with a new incarnation (A5); tokens are unique. |
| D5 | **The writer ends a generation it is alive to end.** A stop or a reader writes the end only for a generation that is stopped or dead. | Only the writer knows when its source has stopped. A TanStack cancel only asks, and TanStack writes the end. |

## 11. Verification

One model-based test drives S2 Lite through random interleavings of:
- claim, append, end, stop and cancel;
- a writer crashing or going quiet;
- a lost or re-sent reply;
- trimming every record, deleting and recreating the stream;
- every kind of read, resume, replay and join, including slow and cancelled readers.

After each step it checks I1–I12 against a model of what each generation holds. A new failure becomes a seed of that test, not a new example test.
