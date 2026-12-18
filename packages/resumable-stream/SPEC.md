# Resumable stream protocol

**Status:** draft. It describes the target design. [Changes from today](#9-changes-from-today) lists what the code must still do to match it.

This document specifies how `@s2-dev/resumable-stream` stores streams in S2 and how its writers and readers behave. Every integration follows it:
- the generic resumer (`@s2-dev/resumable-stream`);
- the chat adapter behind `./aisdk` and `./anthropic`;
- the TanStack AI adapter (`./tanstack-ai`).

The code must uphold the [invariants](#7-invariants), and the [model test](#10-verification) checks them.

**Contents:**
1. [Terms](#1-terms)
2. [What we rely on from S2](#2-what-we-rely-on-from-s2)
3. [Records](#3-records)
4. [Stream layouts](#4-stream-layouts)
5. [Lifecycle](#5-lifecycle)
6. [Operations](#6-operations)
7. [Invariants](#7-invariants)
8. [Failure model](#8-failure-model)
9. [Changes from today](#9-changes-from-today)
10. [Verification](#10-verification)
11. [Decisions](#11-decisions)

## 1. Terms

| Term | Meaning |
| --- | --- |
| **Stream** | One S2 stream, named by the caller: a stream ID, a chat's name, or `tanstack-ai/runs/<runId>`. |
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
| A8 | A runtime may re-send a request without the SDK seeing it, as Bun's `fetch` does before 1.3.14. The retry's conflict then arrives without the SDK's "indefinite" wrapper. | Writers treat a bare conflict as possibly landed. |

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
- **Expired:** no records are left, but S2 keeps the token (A2). The stream is free if that token is final, or for chats, if the abandoned generation's lease is over.

## 6. Operations

### 6.1 Claim

A claim appends a fence carrying a fresh, unique token. It is pinned with `matchSeqNum` at the position it was decided for, and carries the fencing token S2 should currently hold. One primitive serves every claim site. It answers **claimed at *s***, **in use**, or **throws**, and never guesses.

| Stream as found | Generic, `single-use` | `shared` | `session` |
| --- | --- | --- | --- |
| Absent | claim at 0 | claim at 0 | claim at 0 |
| Our token is current: a retry of our own claim | **claimed** | **claimed** | **claimed** |
| Outcome unknown: every reply lost | read back the claim's position: our fence there means **claimed**; anything else means not claimed; S2 unreadable means **throw** | same | same |
| Held, within the lease | **in use**, with no further reads | **in use** | **in use** |
| Held, past the lease, records readable | **in use**; a reader ends it first (6.5) | take over at the tail | end it with an error chunk and a final fence, then claim, in one append |
| Ended, records readable | **in use**; `resumableStream` answers `null` (done) | claim at the tail, trimming before the previous generation | claim at the tail |
| Expired under a final token | claim at the tail | same | same |
| Expired under a held token, past the lease | **in use** until a reader ends it | take over at the tail | take over at the tail |
| Deleted during the claim | start over | same | same |

Rules:
- **A claim is pinned at the tail it read,** and that tail is read *before* checking for readable records. Anything appended in between makes the claim fail (no check-then-act).
- **A conflict on the claim's own token is proof** that the whole claim landed where it was pinned (A1, A3), so no read-back is needed.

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
- **An append whose outcome is unknown** is reconciled by reading back what S2 stored at the pinned position. This covers a lost reply, a conflict after the SDK's retries, and a bare conflict (A8). The records are credited only if they are byte for byte ours. Otherwise the generation fails; it never guesses.
- **Final records go under the token only.** Those are the error chunk and the final fence. A retry after they landed fails on the new final token, so they can't be written twice.
- **A quiet writer heartbeats.** Once it has written nothing for a third of the lease, it appends a heartbeat through its own append path, so its position stays exact.
- **The writer watches for being stopped.** While idle, it polls the tail. A fence it didn't write means it was stopped or taken over, so it stops its source. A cancel request (TanStack) aborts the source and lets TanStack write the end.
- **Foreign records don't stop a writer.** A trim or cancel request that takes the writer's pinned position is skipped, and the append is retried after it.

### 6.3 End

- **Normal end:** the writer appends the final fence, `end-` on success or `error-` after an error chunk on failure, then stops writing.
- **A generation ends once:** exactly one final fence, and nothing of the generation after it.
- **TanStack's final chunk** lands together with its final marker, so a run that finished but whose close never landed is recognized from its last record alone.

### 6.4 Stop and cancel

| Integration | Operation | Effect |
| --- | --- | --- |
| Generic | `stopStream(id)` | Appends a final fence under the token of the generation in progress, if there is one. The writer sees it within a poll and stops its source. |
| Chat | `stop(name)` | Appends the adapter's stop events and a final fence, under the token. It returns `false` if no generation is in progress. |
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
| R7 | If *T* can't be established, because the claim itself expired, **fail closed**: answer **expired** and never guess. Basin retention must exceed the longest generation. |
| R8 | While waiting, check liveness at least every `min(lease, 5 s)`. If no record has arrived for a whole lease by S2's clock, end the generation (6.6). |
| R9 | A failed S2 read is retried from the next sequence number while the reader is open. A permanent error, such as a missing permission, ends the read with that error. |

How each caller identifies a generation:
- **Lazy reader (generic):** it knows its own claim: *c* = claim position, *T* = its token.
- **Resume (generic):** reads the stream's first record (the claim) and last record. The answer is `null` if the generation has ended or is missing; otherwise it reads that generation by R1–R9.
- **Chat replay and rejoin:** read the generation in progress (its active fence: position and token) by R1–R9.
- **Chat `session` live replay:** reads across generations by design. Its identity is the incarnation; see [D2](#11-decisions).
- **TanStack join:** the run's claim at seq 0, with R5 replaced by TanStack's own ending, which comes at the producer's close.

Resume cursors:
- **Chat SSE id:** the next sequence number to read.
- **TanStack offset:** the sequence number of the chunk's last record; a resume continues after it.
- **Generic `skipCharacters`:** UTF-16 code units of the generation's text.

### 6.6 Liveness

- **Heartbeats keep quiet writers alive.** A live writer appends at least once every two thirds of a lease: data, or a heartbeat (6.2).
- **A reader ends a dead generation.** When a reader finds the generation's last record older than the lease by S2's timestamp, it ends it with one conditional append: under the generation's token, at the tail it saw. The append holds an error chunk and a final fence, or only the final fence if the generation's last chunk had already finished it. If another append lands first, the reader's fails and changes nothing.
- **Clock skew.** Readers compare their own clock against S2's timestamps, so server clocks must stay within a third of the lease of S2's.

## 7. Invariants

| | Invariant |
| --- | --- |
| I1 | **One writer.** Only the writer holding a generation's token can append to it. |
| I2 | **Exactly once.** Each record a writer sends is stored at most once, in order. A write reported as done is stored exactly once. |
| I3 | **Claims are certain.** A claim reports *claimed* exactly when its fence is stored, and never reports an outcome it doesn't know. |
| I4 | **One generation per read.** A reader delivers records of exactly the generation it identified, in order, with no gaps or repeats. |
| I5 | **Fail closed.** When a reader can't prove which generation it has, it answers `null` or "expired", never another generation's data. |
| I6 | **Every read ends:** at the final fence, at expiry, or once the writer is dead past its lease. |
| I7 | **A generation ends once:** one final fence, and none of its records after it. |
| I8 | **A quiet writer is never taken for dead.** Its heartbeats keep the lease from running out. |
| I9 | **Foreign records are inert.** Trims and cancel requests never change what a reader delivers, and never make a writer fail. |
| I10 | **No check-then-act.** Every decision that is acted on is enforced by a conditional append (token and `matchSeqNum`) or re-checked by the same read session that delivers the data. |

## 8. Failure model

| Fault | Handled by | Invariants |
| --- | --- | --- |
| An append's reply is lost, on any attempt | the token proves the claim landed (6.1); read-back for data (6.2) | I2, I3 |
| A request is re-sent without the SDK seeing it | a bare conflict is treated as possibly landed (A8) | I2, I3 |
| Two writers race for a stream | fencing token and `matchSeqNum` | I1 |
| A writer crashes mid-generation | heartbeats stop; a reader ends it after the lease (6.6); the next claim proceeds | I6, I7 |
| A writer is quiet for a long tool call | heartbeats | I8 |
| A reader's connection to S2 drops | retried from the next sequence number (R9) | I4, I6 |
| Retention removes records | claims at the tail (6.1); readers fail closed (R1–R3, R7) | I3, I5 |
| The stream is deleted and recreated | generations are identified by token, not position (R1) | I4, I5 |
| A foreign trim or cancel request lands | skipped by readers (R4) and writers (6.2) | I9 |
| Server clocks drift | leases are judged by S2's timestamps; skew must stay within a third of a lease | I8 |

## 9. Changes from today

What the code must still do to match this spec:

**#507: claims and reads**
- One reader for every generic and chat read (R1–R9), replacing `createLazyTailStream`, `resumeStream` and the chat tail helpers.
- One claim primitive covering the whole table in 6.1:
  - an unknown outcome is resolved, or thrown, never guessed;
  - a stream deleted during the claim means starting over;
  - a held stream with no lease answers *in use* before any further read.
- Fail closed when a generation's claim has expired (R7).
- Detect catching up without depending on promise ordering (R2).

**#504: liveness**
- Heartbeats (6.2) and readers ending dead generations (6.6), for the generic resumer and the chat adapter.
- No client-set timestamps on fences (A4).
- `stopStream` stops only a generation in progress, under its token, and stops an idle writer (6.4).
- Readers retry S2 failures (R9). Writers skip foreign records (6.2).
- One lease option name across the package: `leaseDurationMs`.

**#511 (major release)**
- Chat `session` cursors carry the incarnation ([D2](#11-decisions)).

## 10. Verification

One model-based test drives S2 Lite through random interleavings of:
- claim, append, end, stop and cancel;
- a writer crashing;
- a lost or re-sent reply;
- trimming every record, deleting and recreating the stream;
- every kind of read, resume and replay.

After each step it checks I1–I10 against a model of what each generation holds. Where the code allows it, a new failure becomes a seed of that test, not a new example test.

## 11. Decisions

| | Decision | Status |
| --- | --- | --- |
| D1 | **Fail closed when a generation's claim has expired** (R7). A generation that outlives retention can't be resumed, so retention must exceed the longest generation. | Proposed |
| D2 | **Chat `session` cursors carry the stream's incarnation.** Otherwise a cursor from before a delete and recreate points into the new incarnation. This changes the SSE id format of the Anthropic client, so it ships in #511's major release. | Proposed |
| D3 | **Generic streams get a lease** (6.6), so an abandoned stream ends and can be claimed again instead of staying held forever. | Proposed |
