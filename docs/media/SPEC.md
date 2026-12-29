# Resumable Stream Protocol Specification

This document specifies the protocol, invariants, and public interface for `@s2-dev/resumable-stream` across all entry points. Implementations uphold the [invariants](#8-invariants), verified by the [model-based test suite](#11-verification).

**Contents**
1. [Terms](#1-terms)
2. [S2 guarantees and transport assumptions](#2-s2-guarantees-and-transport-assumptions)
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
| **Stream** | A single S2 stream named by the caller: a stream ID, a chat stream name, or `<prefix><runId>` for a TanStack AI run. |
| **Incarnation** | A single lifetime of a stream, from creation to deletion. Recreating a deleted stream under the same name starts a new incarnation whose sequence numbers reset to `0`. |
| **Generation** | A single response written to a stream: its claim fence, data records, and terminal fence. Generic streams and `single-use` chats hold one active or readable generation at a time (reusable only after expiration); TanStack AI runs hold at most one generation ever; `shared` and `session` chats append generations sequentially. |
| **Writer** | The owner that claimed a generation and appends its records (called the *producer* in the TanStack AI adapter). |
| **Reader** | Any consumer reading a generation from S2: a lazy reader, resume stream, chat replay, or TanStack AI join. |
| **Claim token** | The unique fencing token set by a generation's claim fence. Because it is unique to that claim, it identifies the generation. |
| **Tail** | The stream's next assignable sequence number and the S2-assigned timestamp of its latest record. |
| **Lease** | The maximum duration an active generation may remain idle (no new records appended) before it is considered abandoned and eligible for reaping or takeover. |
| **Foreign record** | A record appended by a party other than the active writer—specifically a trim command or a TanStack AI cancel request—which may appear at any sequence number. |

## 2. S2 guarantees and transport assumptions

The protocol relies on the following server guarantees and transport behaviors. Each row states what depends on it.

| ID | Assumption | Depends on it |
| --- | --- | --- |
| A1 | Every append is atomic and ordered: either all records in the batch are committed contiguously and in order, or none are. | Atomic claims (including `shared` trims and `session` takeovers) and atomic pairing of TanStack's terminal chunk with `s2-final`. |
| A2 | Only a fence command changes a stream's fencing token. The token persists across trims, retention expiration, and empty streams. A recreated stream starts with the empty token (`""`). | Writer fencing, claim outcome reconciliation, and reclaiming expired streams. |
| A3 | On a conditional append, S2 evaluates `fencingToken` before `matchSeqNum`. | Retrying a claim that already committed returns `FencingTokenMismatchError` carrying the claim's own token rather than `SeqNumMismatchError`. |
| A4 | When an appended record omits a timestamp, S2 assigns its arrival time. Writers never set client timestamps on records. | Leases are evaluated against S2's clock rather than writer clocks. |
| A5 | Deleting and recreating a stream resets sequence numbers to `0`. | Generations are identified by claim token rather than sequence number alone. |
| A6 | Reading from a sequence number before the earliest retained record starts at the first retained record (if any). Read sessions signal when they have caught up to the tail. | Reliable detection of record expiration. |
| A7 | An append batch holds at most 1,000 records and 1 MiB metered bytes; a single record holds at most 1 MiB metered bytes (`8 + 2 × headers.length + sum(header bytes) + body bytes`); a fencing token is at most 36 bytes. | Multipart chunk splitting, batching, and reserving space for `s2-final`. |
| A8 | A `412` conflict (`SeqNumMismatchError` or `FencingTokenMismatchError`) can arrive unwrapped—without `IndefiniteAppendError`—even when an earlier attempt committed, because some `fetch` runtimes (such as Bun before 1.3.14) silently resend a `POST` after a connection reset without notifying the SDK. This applies whenever unary calls use `fetch` (for example, `http://` endpoints, servers without HTTP/2, browsers or workers, `forceTransport: "fetch"`, or a replaced `globalThis.fetch`). | Writers treat bare conflicts as potentially committed and verify stored records before failing. |

## 3. Records

Every record stored in a stream has one of the following types:

| Record | Body | Headers | Written by |
| --- | --- | --- | --- |
| **Claim fence** | Unique claim token: `session-…`, `req-<digest>-…`, or `run-…` | `["", "fence"]` | Writer, to start a generation. |
| **Terminal fence** | `end-…` or `error-…`, optionally encoding the generation's opening fence sequence number in base 36 (`end-<seq36>-…`, `error-<seq36>-…`) | `["", "fence"]` | Writer on completion or error; chat `stop`; generic `stopStream`; pre-start `cancelRun`; chat `session` takeover; or a reader reaping an abandoned generation. |
| **Stop fence** | `stop-<seq36>-…` (encoding the generation's opening fence sequence number in base 36) | `["", "fence"]` | Chat `stop`, when freezing the stream before deriving dynamic stop events from stored chunks. |
| **Data** | UTF-8 text (generic) or JSON-encoded chunk (chat, TanStack AI) | none | Writer (and error/stop chunks written by `stop`, `session` takeovers, reader reaping, or pre-start `cancelRun`). |
| **Data part** | Slice of a payload exceeding the single-record limit | `["part", "first" \| "more" \| "last"]` | Writer (or oversized error/stop chunks). |
| **Heartbeat** | empty | `["s2-heartbeat", ""]` | Writer, while its source is idle. |
| **Final marker** | empty | `["s2-final", ""]` | TanStack AI producer, in the same atomic append as the last record of the run's terminal chunk. |
| **Cancel request** | empty | `["s2-cancel", ""]` | `cancelRun`, conditional on the run's claim token (or pinned to `matchSeqNum` if the claim record expired while the run is still within its lease). |
| **Trim** | 8-byte big-endian unsigned integer sequence number | `["", "trim"]` | `shared`-mode claims, or any external caller. |

- **Server-assigned timestamps:** Writers never set record timestamps (A4).
- **Empty-body control records:** Heartbeats, final markers, and cancel requests have empty bodies and carry their meaning solely in their header.

### 3.1 Chunking and reassembly

Payloads larger than a single S2 record are split on write and reassembled on read using the `part` header (`["part", "first" | "more" | "last"]`).

**Sizing and encoding (writer):**

Let `B` be the payload's UTF-8 byte length, `M_plain = 1 MiB - 8 = 1,048,568` (maximum body of a headerless record under A7), `M_part = 1 MiB - (8 + 2 + 4 + 5) = 1,048,557` (reserving the metered overhead of `["part", "first"]`, the longest part header), and `s >= 0` be any `spareBytes` reserved for a companion record in the same append batch (`s = 18` for TanStack AI's `s2-final` record on a run's final terminal chunk; `s = 0` otherwise).

| Payload size | Record format | Headers | Count |
| --- | --- | --- | --- |
| `B <= 32 KiB` | `string` | none | `1` |
| `32 KiB < B <= M_plain - s` | `bytes` (UTF-8) | none | `1` |
| `B > M_plain - s` | `bytes` (UTF-8) | `["part", "first" \| "more" \| "last"]` | `>= 2` |

- **Why 32 KiB:** Over `fetch`, string-only batches are serialized as JSON, where escapes (`\"`, `\\`, `\uXXXX`) can expand payloads up to 6× and exceed S2's HTTP request-body limit. Encoding records above 32 KiB—and all multipart parts—as `bytes` causes the SDK to send `application/protobuf` instead.
- **UTF-8 boundaries:** Multipart payloads are split sequentially into parts of at most `M_part - s` UTF-8 bytes without ever splitting a multi-byte UTF-8 sequence or UTF-16 surrogate pair. The first part carries `["part", "first"]`, zero or more intermediate parts carry `["part", "more"]`, and the final part carries `["part", "last"]`.
- **Non-atomicity across parts:** Because each part can fill a 1 MiB append batch (A7), a multipart payload may span multiple append batches. A writer crash or takeover mid-payload can leave a dangling `first` / `more` prefix on the stream.

**Reassembly state machine (reader):**

Readers decode records as UTF-8 strings and maintain a single `pending` buffer (`string[] | null`, initially `null`):

1. **Before reassembly:**
   - Any **fence** record resets `pending = null` before generation-boundary handling (R5–R6).
   - Any **trim** command (`["", "trim"]`) or **empty-body** record (including `s2-heartbeat`, `s2-final`, and `s2-cancel`) is skipped without modifying `pending`, so control and foreign records may interleave between parts without corrupting the chunk.
2. **Remaining records** (non-command, non-empty body):

| Record header | `pending` before | Action | Emits |
| --- | --- | --- | --- |
| Plain (not single `part` header) | any | `pending = null` | `record.body` |
| `["part", "first"]` | any | `pending = [record.body]` (replaces any prior incomplete buffer) | nothing |
| `["part", "more"]` | active | append `record.body` to `pending` | nothing |
| `["part", "more"]` | `null` | ignore (orphaned fragment) | nothing |
| `["part", "last"]` | active | append `record.body`, emit `pending.join("")`, set `pending = null` | joined payload |
| `["part", "last"]` | `null` | ignore (orphaned fragment) | nothing |
| `["part", <other>]` | any | `pending = null` | nothing |

**Cursors and mid-chunk joins:**
- Every emitted payload's cursor/offset is taken from its completing record (`last` part for multipart payloads, or the plain record itself): chat SSE `id:` carries `seqNum + 1`, and TanStack AI offsets carry `String(seqNum)` (resuming at `offset + 1`). Intermediate parts never emit data or advance a client cursor, so resuming from any delivered cursor always lands on a payload boundary.
- A TanStack AI join at `"now"` inspects the stream's own last record (skipping foreign trims and `s2-cancel` records). If that record is `["part", "first"]` or `["part", "more"]`, the reader walks backward past foreign records to the `["part", "first"]` record so the in-progress chunk is delivered whole.

## 4. Stream layouts

**Generic resumer** and **chat `single-use`:** one generation at a time.

```
seq   0          1      2            n-1     n
      claim T    data   data   ...   data    terminal (end- | error-)
```

**Chat `shared`:** sequential generations in one stream. Each claim atomically appends its claim fence and trims everything strictly before the previous generation (when that generation's opening sequence number is greater than `0`), retaining at most two generations.

```
      ... terminal(G1) | claim T2  trim(<G1)  data ... terminal(G2) | claim T3  trim(<G2) ...
```

**Chat `session`:** sequential generations in one stream, never trimmed by the adapter; basin retention bounds storage. On a lease takeover, the claim atomically appends an error chunk, a terminal `error-` fence, and the new claim fence in one batch so existing readers terminate cleanly.

**TanStack AI run:** at most one run per stream; run IDs are never reused. TanStack AI's `durableStreamSource` emits a synthetic `run.accepted` `CUSTOM` chunk before pulling the first model chunk so joiners see data immediately during cold starts. A pre-start `cancelRun` writes `[RUN_ERROR, error-]` starting at sequence number `0` with no claim fence.

```
seq   0           1              2 ...       k             k+1         k+2
      claim run-  run.accepted   chunk ...   final chunk   [s2-final]  terminal (end-)
                       heartbeats and cancel requests may appear anywhere between records
```

## 5. Lifecycle

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Absent
    Absent --> Active: claim at seq 0
    Active --> Ended: terminal fence (end-, error-)
    Active --> Ended: reader reaps after lease expiry
    Active --> Active: chat takeover after lease expiry
    Ended --> Active: next chat generation (shared, session)
    Ended --> Expired: retention or trim removes all generation records
    Active --> Expired: retention or trim while abandoned
    Expired --> Active: claim at tail over retained token
    Expired --> Absent: delete-on-empty
```

- **Absent:** The stream does not exist (never created, or deleted). A claim creates a new incarnation starting at sequence number `0`.
- **Active:** A generation is in progress under its claim token (or a transient `stop-` fence while dynamic stop events are being computed).
- **Ended:** The latest generation closed with a terminal fence (`end-` or `error-`) and its records remain readable. Generic streams and `single-use` chats reject new claims while readable; `shared` and `session` chats can start the next generation.
- **Expired:** No generation records remain readable (removed by retention or a trim, though foreign trim records may remain), while S2 retains the stream's last fencing token (A2). The stream can be claimed at its tail immediately if that token is terminal, or once the lease elapses if it is active.

## 6. Operations

### 6.1 Claim

A claim appends a batch whose final fence sets a fresh, unique claim token, conditional on both the expected `fencingToken` and `matchSeqNum` at the observed tail. A single low-level append primitive (`appendClaim`) settles individual claim attempts for all integrations, and generic and chat streams share one claim state machine (`claimStream`) implementing the table below. Every claim resolves to **claimed** (with the claim fence's sequence number and the writer's next sequence number), returns **in use**, or **throws** on an unresolvable S2 error—never assuming an ambiguous outcome.

| Observed stream state | Generic, `single-use` | `shared` | `session` |
| --- | --- | --- | --- |
| Absent | Claim at seq `0` | Claim at seq `0` | Claim at seq `0` |
| Retry observes own claim token | **claimed** | **claimed** | **claimed** |
| Outcome ambiguous (initial attempt lost) | Resend the same append once; if still ambiguous, **throw** | Same | Same |
| Active, within lease (or no lease configured) | **in use** | **in use** | **in use** |
| Active, past lease, records readable | **in use** (not reused while readable; readers reap per 6.6) | Take over at tail, trimming records before the abandoned generation | Atomically append error chunk, terminal `error-` fence, and new claim at tail |
| Ended, records readable | **in use** | Claim at tail, trimming records before the previous generation | Claim at tail |
| Expired under a terminal token | Claim at tail | Same | Same |
| Expired under an active token, past lease | Take over at tail | Same | Same |
| Deleted during claim | Restart from scratch | Same | Same |

A TanStack AI run is claimed only when absent (`fencingToken: ""`, `matchSeqNum: 0`). Because run IDs are never reused, any other state means **in use**.

Rules:
- **Tail-first inspection:** A claim inspects the stream's last readable record for both its sequence number and S2 timestamp. Single-generation claims (generic and `single-use` chat) optimistically attempt an empty-stream claim at sequence number `0` first, since most streams are new.
- **Empty readable range:** When no record is readable, the claim calls `checkTail()` to obtain the tail sequence number and last-record timestamp. Any record appended between the two calls changes the fencing token or advances the tail, causing the conditional append to fail rather than preempting a live writer.
- **Trailing trims:** Trims are transparent to state inspection. When the last record is a trim—or when a takeover needs the abandoned generation's opening fence—the claim scans backward to the last fence. A stream with only trim records readable is treated as expired.
- **Foreign trims and leases:** Because a trim updates the stream's tail timestamp, a foreign trim counts as activity for lease timing; it can delay a takeover by at most one lease, never trigger one prematurely.
- **Conditional enforcement (no TOCTOU):** Every claim append conditions on both the expected `fencingToken` and `matchSeqNum` at the observed tail (I10). On conflict, the claim re-observes the stream and retries up to a bounded number of iterations before returning **in use**.
- **Self-token conflict confirms commitment:** Because claim tokens are unique and S2 evaluates `fencingToken` before `matchSeqNum` (A3), a `FencingTokenMismatchError` reporting this claim's own token proves the entire claim batch committed atomically at the pinned sequence number (A1).
- **Other conflicts vs. concurrent stops or ends:** Within a single `appendClaim` attempt, a `SeqNumMismatchError` or a `FencingTokenMismatchError` naming another active token proves the claim did not commit (allowing the outer loop to re-observe and retry if eligible). However, if an attempt committed without its reply reaching the writer and a `stop-` or terminal fence landed before the retry arrived, S2 reports that stop or terminal token. In that case, `appendClaim` reads back its pinned claim sequence number: finding its own claim fence there returns **claimed** (leaving the stop intact—the writer's first append will be fenced out—and preventing a duplicate claim on `shared` or `session` streams).
- **Discovering retained tokens after expiration:** When no fence record is readable (after retention expiry or trim), the claim first attempts with `fencingToken: ""`. S2's `FencingTokenMismatchError` reveals the retained fencing token, which the next iteration uses to decide whether the stream is free or past its lease.

```mermaid
sequenceDiagram
    participant W as Writer
    participant S as S2
    W->>S: append [claim T], fencingToken "", matchSeqNum 0
    S--xW: acknowledgment lost
    W->>S: retry: append [claim T], fencingToken "", matchSeqNum 0
    S-->>W: FencingTokenMismatchError (current = T)
    Note over W: T is unique to this claim, so it committed at seq 0
```

### 6.2 Write

- **Fenced, ordered appends:** Every data append specifies the generation's claim token (`fencingToken`) and pins `matchSeqNum` to the writer's next expected sequence number.
- **Batching:** Generic and chat writers batch up to `batchSize` records, flushing after at most `lingerDuration` ms, within S2's record and byte limits (A7). TanStack AI batches chunks before calling `append(chunks)`, which splits records into valid S2 append batches.
- **Reconciling ambiguous appends:** When an append fails with an ambiguous outcome—including lost replies, indefinite errors after SDK retries, and bare `412` conflicts (A8)—the writer reads back the records stored at the pinned sequence number and credits them only if they match byte-for-byte. Otherwise the generation fails; the writer never assumes an unverified write succeeded.
- **Terminal writes:** Terminal records (optional error chunk and terminal fence) are appended under the generation's claim token. On fallback paths that omit `matchSeqNum` once data writes finish, conditioning on `fencingToken` alone remains idempotent because the terminal fence atomically rotates the stream's token, preventing duplicate appends on retry.
- **Heartbeats:** Once a writer has appended nothing for `lease / 3`, it appends an empty-body `s2-heartbeat` record through its fenced write path so its `matchSeqNum` remains exact and the tail timestamp stays fresh.
- **Stop and takeover polling:** While idle, the writer polls the stream tail at least every `min(1 s, lease / 3)`. Seeing any fence it did not write means the generation was stopped or taken over, so it cancels or aborts its source even while waiting on a slow model or tool call. In TanStack AI, seeing an `s2-cancel` record aborts the producer's `AbortController` with `RUN_CANCEL_REASON` so TanStack writes `RUN_ERROR` and closes the run. Poll requests accept an `AbortSignal` so a finishing writer never blocks on an in-flight poll.
- **Skipping foreign records:** If a trim or cancel request takes the writer's pinned `matchSeqNum`, the writer verifies that all intervening records are foreign, advances `matchSeqNum` past them, and retries the append.
- **Background persistence:** Where the platform provides a lifecycle hook, persistence is registered with `waitUntil` so a disconnecting reader does not abort the generation.

### 6.3 End

- **Normal and error termination:** The writer appends a terminal fence—`end-` on clean completion, or an error chunk followed by `error-` on source failure—and stops writing.
- **Pre-start source failure:** If a generic stream's `makeStream()` throws (or returns an invalid value) after the claim commits, the writer still appends an `error-` terminal fence before rethrowing so readers do not hang.
- **Single termination:** A generation terminates once: one terminal fence, with no records of that generation appended after it.
- **Atomic final marker (TanStack AI):** The final record of TanStack's terminal chunk (`RUN_ERROR`, or a `RUN_FINISHED` that ends the run rather than continuing tool calls) is appended atomically with an `s2-final` marker. If the producer crashes before calling `close()`, a reader reaping the run sees `s2-final` and appends only an `end-` fence instead of a spurious `RUN_ERROR`.

### 6.4 Stop and cancel

| Integration | Operation | Effect |
| --- | --- | --- |
| Generic | `stopStream(id)` | Appends an `end-` terminal fence conditional on the active generation's claim token (no-op if no generation is active). The writer detects the fence on its next poll and cancels its source. |
| Chat | `stop(name)` | Appends the adapter's stop events and an `end-` terminal fence conditional on the active generation's token (writing a `stop-<seq36>-…` fence first if the adapter derives stop events dynamically from stored chunks). Returns `false` if no generation is active or another termination won the race. The writer detects the fence and aborts its source. |
| TanStack AI | `cancelRun(runId, options?)` | Appends an `s2-cancel` record under the run's claim token (or pinned to `matchSeqNum` if the claim record expired while the run is still within its lease). The producer aborts with `RUN_CANCEL_REASON`, and TanStack writes `RUN_ERROR` and closes the run. Before the run starts, `cancelRun` atomically writes `RUN_ERROR` and an `error-` fence at sequence number `0`. Returns `true` if recorded for an active or unstarted run, or `false` if already ended. |

### 6.5 Read

A single reader state machine serves every single-generation read. It reads **one generation**, identified by its claim sequence number *c* and claim token *T*, in **one** S2 read session, making every delivery and termination decision from that session's records.

| ID | Rule |
| --- | --- |
| R1 | Start at sequence number *c*. The first delivered record must be the claim fence at *c* carrying token *T*; otherwise the generation has expired or been replaced—fail with **expired**. |
| R2 | If the read session catches up to the tail before delivering record *c*, the generation's records are gone—fail with **expired**. Catch-up detection must not depend on promise-settlement ordering. |
| R3 | Sequence numbers must be contiguous (`next = prev + 1`). Any gap indicates mid-read retention expiry—fail with **expired**. |
| R4 | Skip trim commands and empty-body control records before part reassembly, and reassemble multipart data records per [3.1](#31-chunking-and-reassembly). |
| R5 | A terminal fence ends the read: `end-` completes cleanly; `error-` fails with the writer's error when known in-process, or a generic error otherwise (for chat adapters, the preceding stored error chunk is delivered first). |
| R6 | Any non-terminal fence after *c* other than a `stop-` fence for generation *c* means the generation has ended and another generation has begun: chat replays complete cleanly at that boundary; generic reads fail with **expired**. |
| R7 | If token *T* cannot be established because the claim record itself expired, **fail closed**: report **expired** rather than guessing ([D1](#10-design-decisions)). |
| R8 | While idle waiting for records, check liveness at least every `min(lease, 5 s)`. If the generation's latest record is at least one lease old according to S2's timestamp, reap the generation (6.6). |
| R9 | Retry transient S2 read failures from the next unread sequence number while the reader remains open. Permanent errors (such as missing permissions or invalid credentials) fail the read with that error. |
| R10 | **Pull-based with cancellation.** Readers open no S2 read session until first pulled, fetch records only as the consumer pulls, and immediately abort the S2 read session when cancelled. |

How each caller identifies its generation:
- **Generic lazy reader:** Knows its own claim (*c* = claim sequence number, *T* = claim token).
- **Generic resume (`resumeExistingStream`, `resumeStream`, `resumableStream` rejoin):** Probes the stream's earliest and latest records to identify the generation (*c*, *T*), then reads that generation.
- **Chat replay (`single-use`, `shared`, and `requestId` rejoin):** Reads the active generation from its claim fence (*c*, *T*).
- **Chat `session` replay (`live: false` and `live: true`):** Spans generations by design; its identity is the stream incarnation ([D2](#10-design-decisions)).
- **TanStack AI join:** Reads the run starting from sequence number `0` (or after a caller-supplied offset / from `"now"`), terminating cleanly on the terminal fence (`end-` or `error-`) because run failures are delivered as `RUN_ERROR` chunks beforehand.

### 6.6 Liveness

- **Heartbeats and clock-skew budget:** Because an idle writer polls every `min(1 s, lease / 3)` and appends a heartbeat once idle for `lease / 3` (6.2), a live writer appends at least once every `2/3` of the lease in the worst case. That leaves `1/3` of the lease as headroom for clock skew between application servers and S2.
- **Reader reaping:** When a reader finds that an active generation's latest record is at least one full lease old by S2's timestamp, it terminates the generation with a single conditional append specifying the generation's claim token and `matchSeqNum` equal to the observed tail. The append writes an error chunk followed by an `error-` terminal fence—or only an `end-` terminal fence if an `s2-final` marker shows the run's terminal chunk already committed. If the writer or another reader appends first, the conditional append fails with a conflict and has no effect.
- **Clock skew requirement:** Readers compare local wall-clock time against S2's record timestamps, so server clocks must remain within `lease / 3` of S2's clock.

## 7. Interface

### 7.1 Entry points and configuration

| Import | Exports | Optional peer |
| --- | --- | --- |
| `@s2-dev/resumable-stream` | `createResumableStreamContext`, `CreateResumableStreamContextOptions`, `ResumableStreamContext` | — |
| `@s2-dev/resumable-stream/aisdk` | `createResumableChat`, `readStoredChunks`, `Chunk`, `ResumableChat`, chat option/config types | `ai` >= 5.0.0 |
| `@s2-dev/resumable-stream/anthropic` | `createResumableChat`, `Chunk`, `ResumableChat`, chat option/config types | `@anthropic-ai/sdk` |
| `@s2-dev/resumable-stream/anthropic/client` | `subscribe`, `SubscribeOptions`, `Chunk` | — |
| `@s2-dev/resumable-stream/tanstack-ai` | `s2Stream`, `cancelRun`, `S2StreamOptions`, `S2StreamInit`, `S2StreamOffset` | `@tanstack/ai` ^1.15.0 |

`@s2-dev/streamstore` `^0.36.0 || ^0.37.0` is a required peer dependency.

Connection settings and environment defaults:
- **Client configuration:** Generic and chat entry points accept either a caller-owned `S2` client (`s2`) or credentials/transport options (`accessToken`, `endpoints`, `compression`) to construct an internal client. TanStack AI accepts `s2` or falls back to a process-wide client created with `S2.fromEnv()`.
- **Environment defaults:**
  - Generic resumer: `S2_ACCESS_TOKEN`, `S2_ACCOUNT_ENDPOINT`, `S2_BASIN_ENDPOINT`, `S2_BASIN`, `S2_BATCH_SIZE`, and `S2_LINGER_DURATION_MS`.
  - Chat adapters (`./aisdk`, `./anthropic`): `basin` and either `s2` or `accessToken` must be passed explicitly.
  - TanStack AI: `S2_ACCESS_TOKEN`, `S2_ACCOUNT_ENDPOINT`, `S2_BASIN_ENDPOINT`, and `S2_BASIN`.
- **Client lifetime:** An `S2` client created by a context or chat instance is closed by its `close()` method (a no-op when `s2` was supplied by the caller). TanStack AI's default client lives for the process.
- **Basin settings:** Enable **Create Stream on Append**. Leave **Create Stream on Read** disabled so probing a missing stream returns `null` or `204` instead of creating an empty stream.

### 7.2 Generic resumer

`createResumableStreamContext(options)` returns a `ResumableStreamContext`, providing a drop-in API for Vercel's `resumable-stream` with one stream ID per generation.

| Option | Default | Meaning |
| --- | --- | --- |
| `waitUntil` | required | Keeps background persistence running after the response returns. Pass `null` on long-running servers. |
| `s2` / `accessToken`, `endpoints`, `compression` | environment | See 7.1. |
| `basin` | `S2_BASIN` | Target S2 basin name. |
| `batchSize` | `S2_BATCH_SIZE`, or `10` | Maximum records per append batch. |
| `lingerDuration` | `S2_LINGER_DURATION_MS`, or `50` | Maximum wait before flushing a partial batch (ms). |
| `leaseDurationMs` | `60000` | Generation idle lease duration (ms); see 6.6. |
| `onPersistError` | `console.error` | Callback for background persistence failures and `createNewResumableStream` S2 errors. |

| Method | Behavior | Result |
| --- | --- | --- |
| `resumableStream(id, makeStream, skip?)` | Attempts to claim (6.1). If claimed, persists `makeStream()` (6.2) and returns a lazy reader. If in use, resumes the active generation (or returns `null` if it has ended). | `ReadableStream<string> \| null` |
| `createNewResumableStream(id, makeStream, skip?)` | Attempts to claim. If claimed, persists `makeStream()` and returns a lazy reader. Otherwise returns `null`. | `ReadableStream<string> \| null` |
| `resumeExistingStream(id, skip?)` | Identifies the stream's generation. Returns `null` if missing or ended; otherwise reads it (6.5). | `ReadableStream<string> \| null` |
| `hasExistingStream(id)` | Checks the stream's tail (skipping trailing trims) without reading payload records. | `null \| true \| "DONE"` |
| `resumeStream(id, skip?)` | Reads the stream's generation from its start, including after completion. | `ReadableStream<string> \| null` |
| `stopStream(id)` | Stops the active generation (6.4). | `void` |
| `close()` | Closes the internally created `S2` client, if any. | `void` |

- **Error handling:** `null` represents stream state only; S2 errors reject the returned promise. The exception is `createNewResumableStream` (which the AI SDK's `consumeSseStream` does not await): it reports S2 errors to `onPersistError` and returns `null`.
- **`makeStream()`:** Invoked only after the claim commits; must return a `ReadableStream<string>`. If it throws or returns an invalid value, the writer appends an `error-` terminal fence and rethrows.
- **Lazy readers:** Readers returned by `resumableStream`, `createNewResumableStream`, `resumeExistingStream`, and `resumeStream` open no live S2 read session until first pulled (R10), so discarding an unread stream (as in `consumeSseStream`) leaks no open read session or handle (state checks in `resumeExistingStream`, `resumeStream`, and rejoin perform only bounded metadata probes that close before returning). If a resumed generation expires between that probe and the first pull, the first pull fails closed with `StreamExpiredError`. On an `error-` fence, the lazy reader fails with the source's error when available.
- **`skip`:** Skips that many leading UTF-16 code units of the generation's text.

### 7.3 Chat adapter

`createResumableChat(config)` returns a `ResumableChat`. Both `./aisdk` and `./anthropic` share the same implementation and differ only in chunk encoding and wire format (7.3.1).

| Option | Default | Meaning |
| --- | --- | --- |
| `waitUntil` | required | As in 7.2. |
| `basin` | required | Target S2 basin name. |
| `s2` / `accessToken`, `endpoints`, `compression` | required (`s2` or `accessToken`) | See 7.1. |
| `mode` | `"single-use"` | Stream layout (Section 4): `"single-use"`, `"shared"`, or `"session"`. |
| `leaseDurationMs` | `60000` | Lease duration (ms) for liveness reaping (6.6) and claim takeover (6.1). |
| `batchSize` | `10` | Maximum chunks per append batch. |
| `lingerDuration` | `50` | Maximum wait before flushing a partial batch (ms). |
| `onError` | `"An error occurred."` | Maps a source error to the error chunk's message text. |
| `onPersistError` | `console.error` | Callback for background persistence failures. |

**`makeResumable(name, source, options?)`:**
- **`source`:** An `AsyncIterable<Chunk>`, `ReadableStream<Chunk>`, or `(signal: AbortSignal) => ...` factory returning one (synchronously or as a promise). A factory runs only after the claim commits, receiving an `AbortSignal` that aborts on stop, takeover, or unrecoverable write failure.
- **Claiming and `requestId` rejoin:** Claims follow `mode` (6.1). When `requestId` is provided, the claim token starts with a SHA-256 prefix derived from `requestId` (`req-<digest>-…`) so a retry of the same request recognizes its active generation and rejoins instead of receiving `409`. On rejoin, `delivery: "response"` streams the generation from its start (`200`); `delivery: "replay"` returns `202`.
- **HTTP responses:**

| Status | Condition | Body / headers |
| --- | --- | --- |
| `200` | Claimed or rejoined with `delivery: "response"` (default) | Active generation streamed as SSE (7.3.1), read back from S2. |
| `202` | Claimed or rejoined with `delivery: "replay"` | Empty body, `Cache-Control: no-store`; client connects to `replay()`. |
| `409` | Stream is in use by another request | Plain text `Stream already in use`. |

- **Source failure:** When `source` throws, the writer appends the adapter's error chunk followed by an `error-` terminal fence.

**`replay(name, options?)`:**

| Mode | Behavior | Empty response |
| --- | --- | --- |
| `single-use`, `shared` | Streams the active generation from its start (or `fromSeqNum` if later within the generation) until its terminal fence. | `204` (`Cache-Control: no-store`) when no generation is active. |
| `session` (`live: false`) | Streams stored chunks from `fromSeqNum` (an opaque `<incarnation>:<seqNum>` cursor or non-negative integer, default `0`) through any active generation until its terminal fence. A cursor from a different incarnation restarts at `0`. | `204` (`Cache-Control: no-store`) when no chunks exist at or after the resolved start position. |
| `session` (`live: true`) | Streams everything from `fromSeqNum` across generations, remaining open at the tail. | — |

**`stop(name)`** follows 6.4 and resolves to `true` if an active generation was stopped or `false` otherwise. **`close()`** closes the internally created `S2` client, if any.

**`readStoredChunks(stream, fromSeqNum?)`** (`./aisdk` only) yields `{ chunk, nextSeqNum }` for all chunks currently stored in `stream` (reassembling multipart records) without waiting for new records. The caller owns and closes `stream`.

#### 7.3.1 Wire format

| Property | AI SDK (`./aisdk`) | Anthropic (`./anthropic`) |
| --- | --- | --- |
| Chunk type | `UIMessageChunk` | `RawMessageStreamEvent` or error envelope |
| Response headers | `UI_MESSAGE_STREAM_HEADERS` | `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no` |
| SSE frame | `id: <cursor>`<br>`data: <chunk>` | `event: <chunk.type>`<br>`data: <chunk>`<br>`id: <cursor>` |
| Clean EOF terminator | `data: [DONE]` | — |
| Error chunk | `{ type: "error", errorText }` | `{ type: "error", error: { type: "api_error", message } }` |
| Stop events | `[{ type: "abort" }]` | `[{ type: "message_stop" }]` |

Each SSE `id:` carries the resume cursor: `<nextSeqNum>` in `single-use` and `shared` modes, or `<incarnation>:<nextSeqNum>` in `session` mode (where `<incarnation>` is a 16-hex-char SHA-256 digest of sequence number `0`'s claim fence token), so clients resume without duplicating the last delivered chunk and automatically restart on delete-and-recreate ([D2](#10-design-decisions)).

### 7.4 Anthropic browser client

`subscribe(options)` returns an `AsyncIterable<Chunk>`.

| Option | Default | Meaning |
| --- | --- | --- |
| `url` | required | Replay endpoint URL. A string receives `?from=<cursor>` on reconnect; a function receives the current `cursor` (`string \| undefined`). |
| `signal` | — | `AbortSignal` to cancel the subscription. |
| `fetch` | `globalThis.fetch` | Fetch implementation override. |
| `headers` | — | Static headers or a function returning headers (sync or async) for every request. |
| `credentials` | `"same-origin"` | Forwarded to `fetch`. |
| `reconnectBackoffMs` | `[0, 250, 500, 1000, 2000, 5000]` | Delay schedule (ms) between reconnects. Repeats the last entry; resets to index `0` on any data event. Pass `[]` to disable reconnects. |

Behavior:
- **Requests and cursor:** Sends `GET` requests and tracks the latest valid SSE `id:` cursor (`<incarnation>:<seqNum>` or `<seqNum>`) as `cursor` (allowing resets when a server restarts a stale cursor or new incarnation at `0`).
- **Reconnects:** Reconnects from `cursor` when the response body ends or drops, or on transient errors (network errors, HTTP `408`, `429`, `5xx`), following `reconnectBackoffMs`.
- **Termination:** Ends cleanly on HTTP `204` (or an empty body), when `signal` aborts, or when the body ends with reconnects disabled (`[]`). Fails immediately on permanent HTTP errors (other `4xx`) or errors thrown by `url`/`headers` factories.
- **Consumer errors:** Errors thrown by the consumer into the async iterator propagate directly to the consumer and never trigger a reconnect.

### 7.5 TanStack AI

`s2Stream(source, options?)` returns a TanStack `StreamDurability<S2StreamOffset>`. Pass it as `durability.adapter` when producing a run and as `adapter` when joining one. It works with TanStack's SSE, NDJSON, and JSON response helpers.

- **`source`:** A `Request` carrying the run ID (`X-Run-Id` header or `?runId` query parameter) and optional resume offset (`Last-Event-ID` header or `?offset` query parameter), or an explicit `{ runId, offset? }` object. When no offset is present, the adapter produces the run.
- **Validation:** Throws synchronously if `runId` is missing, empty, or contains CR/LF; if `offset` is invalid; or if a numeric option is out of range (non-positive lease duration, negative `firstChunkDeadlineMs`, or non-finite).

| Option | Default | Meaning |
| --- | --- | --- |
| `s2` | Process-wide client from `S2.fromEnv()` | Caller-owned `S2` client (see 7.1). |
| `basin` | `S2_BASIN` | Target S2 basin name. |
| `streamPrefix` | `"tanstack-ai/runs/"` | Prefix prepended to `runId` to form the stream name. |
| `abortController` | — | On producers: aborted with `RUN_CANCEL_REASON` on remote cancel (6.4) or reader reaping (6.6). Pass the same controller to `chat()` and the response helper. |
| `leaseDurationMs` | `30000` | Run idle lease duration (ms); see 6.6. |
| `firstChunkDeadlineMs` | `1000` | Maximum time (ms) a join at `"-1"` or an unstarted `"now"` waits for the run to appear. |

| Member | Behavior |
| --- | --- |
| `resumeFrom()` | Returns the resume offset parsed from `source`, or `null`. |
| `append(chunks)` | Claims the run on first call (6.1), appends chunks (6.2), pairs the run's terminal chunk with `s2-final` (6.3), and returns each chunk's offset. Rejects appends after the terminal chunk. Fails with `AbortError` if readers already reaped the run. |
| `close()` | Appends an `end-` terminal fence (6.3), claiming the run first if nothing was appended so readers still observe completion. No-op if already fenced out. |
| `read(offset, signal?)` | Yields `{ offset, chunk }` until the terminal fence (6.5). `"-1"` waits up to `firstChunkDeadlineMs` for the run and reads from sequence number `0`; `"now"` starts at the tail at call time (backing up to the `first` part of any in-progress multipart chunk, or waiting up to `firstChunkDeadlineMs` if unstarted); a numeric offset reads starting at `offset + 1`. Fails if the run is unknown or expired. |
| `snapshot()` | Returns all currently stored `{ offset, chunk }` entries (reassembled), bounded by the tail at call time, without waiting. |

Offsets are stringified S2 sequence numbers: a chunk's offset is the sequence number of its last data record, and resuming continues at `offset + 1`.

`cancelRun(runId, options?)` stops a run from any server (6.4). It accepts `S2StreamOptions` (using `s2`, `basin`, `streamPrefix`, and `leaseDurationMs` for headless runs) and resolves to `true` if it recorded the cancel for an active or unstarted run, or `false` if the run had already ended or written its terminal chunk. A run whose terminal chunk was already in flight may still finish.

## 8. Invariants

| ID | Invariant |
| --- | --- |
| I1 | **Single writer.** Only the writer holding a generation's claim token can append data to it. |
| I2 | **Exactly-once durable writes.** Every record a writer submits is stored at most once and in order; every write reported as committed is stored exactly once. |
| I3 | **Unambiguous claim outcomes.** A claim returns *claimed* only when its claim fence is durable, returns *in use* only when its claim cannot commit, and throws when the outcome remains unknown. |
| I4 | **Generation isolation.** A single-generation reader delivers records belonging exclusively to its identified generation, in order, with no gaps or duplicates. |
| I5 | **Fail closed.** When a reader cannot verify which generation it is reading, it returns `null` or fails with an expiration error—never delivering data from another generation. |
| I6 | **Guaranteed read termination.** Every single-generation read eventually terminates: at a terminal fence, on expiration, or after an abandoned writer exceeds its lease. |
| I7 | **Single generation termination.** A generation ends with at most one terminal fence, and no records of that generation follow it. |
| I8 | **No false reaping of idle writers.** Heartbeats keep an active generation's lease from expiring while its source is idle. |
| I9 | **Foreign records are transparent.** Trims and cancel requests never alter the data a reader delivers and never cause a writer to fail. |
| I10 | **No TOCTOU races.** Every state-dependent mutation is enforced by a conditional append (`fencingToken` and `matchSeqNum`), and every read validity check runs on the same read session that delivers the records. |
| I11 | **Demand-driven reads.** No S2 read session opens before the first pull, records are fetched only as consumed, and cancelling a reader immediately aborts its S2 read session. |
| I12 | **Stop terminates both readers and writers.** Stopping a generation closes it for readers and aborts the writer's source, even while idle. |

## 9. Failure model

| Fault | Mitigation | Invariants |
| --- | --- | --- |
| Lost append acknowledgment | Unique claim token or single resend resolves claims (6.1); read-back verification reconciles data appends (6.2). | I2, I3 |
| All claim attempts fail ambiguously | Claim throws; if the fence actually committed, its lease expires and it is reaped or taken over (6.1, 6.6). | I3, I6 |
| Silent transport retry (`fetch` resend) | Bare `412` conflicts are treated as potentially committed and verified via read-back (A8). | I2, I3 |
| Concurrent writers racing for a stream | Conditional append with `fencingToken` and `matchSeqNum` (6.1). | I1 |
| Writer crashes mid-generation | Heartbeats stop; a reader reaps the generation after one lease (6.6); subsequent claims proceed. | I6, I7 |
| Long pause between chunks (e.g., slow tool call) | Periodic writer heartbeats (6.2, 6.6). | I8 |
| Generation stopped while writer is idle | Idle poll detects foreign fence and aborts the source (6.2). | I12 |
| Reader's S2 connection drops | Read retries from the next unread sequence number (R9). | I4, I6 |
| Slow or disconnected consumer | Pull-based reader with backpressure; cancellation aborts the S2 read session (R10). | I11 |
| Retention or trim expires records | Claims proceed at the tail over the retained token (6.1); readers fail closed (R1–R3, R7). | I3, I5 |
| Stream deleted and recreated | Generations are identified by claim token rather than sequence number (R1, D4). | I4, I5 |
| Foreign trim or cancel request interleaved | Skipped by readers before reassembly (R4) and skipped by writers on `SeqNumMismatchError` (6.2). | I9 |
| Server clock skew | Leases use S2-assigned timestamps; application clocks must stay within `lease / 3` of S2's clock (6.6). | I8 |

## 10. Design decisions

| ID | Decision | Rationale |
| --- | --- | --- |
| D1 | **Fail closed when a generation's claim fence has expired (R7).** Basin retention must exceed the longest generation. | Correctness over availability: without the claim fence, a reader cannot distinguish the original generation from a replacement. |
| D2 | **Include the stream incarnation in chat `session` cursors.** | Without an incarnation identifier, a cursor from before a delete-and-recreate points into the new incarnation. |
| D3 | **Apply leases to all writers, including generic streams.** | Abandoned streams eventually terminate and become reclaimable after expiration rather than remaining permanently active. |
| D4 | **Identify generations by claim token, never by sequence number alone.** | Sequence numbers reset to `0` on a new incarnation (A5); claim tokens are unique. |
| D5 | **Live writers own termination.** Stops and readers append terminal fences only when explicitly stopping or reaping an abandoned generation. | Only the writer knows when its source has finished. In TanStack AI, `cancelRun` signals intent via `s2-cancel` so TanStack itself emits `RUN_ERROR` and closes the run. |

## 11. Verification

A model-based test suite (`src/tests/model.e2e.test.ts`) drives S2 Lite through deterministic protocol scenarios and randomized interleavings of:
- claim, append, end, stop, and cancel operations;
- writer crashes and idle pauses;
- lost acknowledgments and silent transport resends;
- full stream trims, record expiration, and stream deletion/recreation;
- all read modes (lazy reader, resume, replay, live session, and TanStack join), including slow and cancelled consumers.

After each step, the suite verifies invariants I1–I12 against a reference model of each generation's committed state. Any discovered failure is captured as a deterministic seed for the model test rather than a one-off example test.
