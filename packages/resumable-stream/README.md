<div align="center">
  <h1>@s2-dev/resumable-stream</h1>
  <p>Durable, resumable streaming for AI applications backed by <a href="https://s2.dev">S2</a>.</p>

  <p>
    <a href="https://discord.gg/vTCs7kMkAf"><img src="https://img.shields.io/discord/1209937852528599092?logo=discord" alt="Discord" /></a>
    <a href="https://github.com/s2-streamstore/s2-sdk-typescript/blob/main/LICENSE"><img src="https://img.shields.io/github/license/s2-streamstore/s2-sdk-typescript" alt="License" /></a>
  </p>
</div>

Persist model responses to S2 so clients can reconnect after network drops or page reloads without losing output or re-running the model. Because stream state lives in S2 rather than process memory, any server instance can resume, replay, or stop an in-flight generation.

See [SPEC.md](./SPEC.md) for the wire format, fencing protocol, and invariants.

**Contents:** [Installation](#installation) · [Setup](#setup) · [Generic resumer](#generic-resumer) · [AI SDK](#ai-sdk) · [Anthropic](#anthropic) · [TanStack AI](#tanstack-ai) · [Production notes](#production-notes)

## Installation

```bash
npm install @s2-dev/resumable-stream @s2-dev/streamstore
```

Requires `@s2-dev/streamstore` `^0.36.0 || ^0.37.0`. Framework adapters use optional peer dependencies: `ai` `>= 5.0.0`, `@anthropic-ai/sdk`, and `@tanstack/ai` `^1.15.0`.

## Setup

1. Create an [access token](https://s2.dev/docs/access-control) in the [S2 dashboard](https://s2.dev/dashboard) and set `S2_ACCESS_TOKEN`.
2. Create a basin with **Create Stream on Append** enabled and set `S2_BASIN`. Configure retention and delete-on-empty to clean up finished streams:

```bash
s2 create-basin my-resumable-streams \
  --create-stream-on-append \
  --retention-policy 1d \
  --delete-on-empty-min-age 1d
```

Leave **Create Stream on Read** disabled so probing a missing stream returns `null` or `204` instead of creating an empty stream.

### Entry points

| Import | Purpose |
| --- | --- |
| `@s2-dev/resumable-stream` | Generic text/SSE resumable streams (drop-in API for Vercel's `resumable-stream`). |
| `@s2-dev/resumable-stream/aisdk` | Server adapter for Vercel AI SDK's `useChat` and `DefaultChatTransport`. |
| `@s2-dev/resumable-stream/anthropic` | Server adapter for Anthropic's `client.messages.stream()`. |
| `@s2-dev/resumable-stream/anthropic/client` | Browser client for following Anthropic replay endpoints with auto-reconnect. |
| `@s2-dev/resumable-stream/tanstack-ai` | Durability adapter (`s2Stream`) and cross-server cancellation (`cancelRun`) for TanStack AI. |

All entry points automatically split payloads exceeding S2's 1 MiB record limit (such as large tool outputs or files) on UTF-8 boundaries and reassemble them on read.

## Generic resumer

Provides the `createResumableStreamContext` API compatible with Vercel's [`resumable-stream`](https://github.com/vercel/resumable-stream) for any text or SSE stream.

```ts
import { createResumableStreamContext } from "@s2-dev/resumable-stream";
import { after, type NextRequest } from "next/server";

const streamContext = createResumableStreamContext({ waitUntil: after });

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ streamId: string }> },
) {
  const { streamId } = await params;
  const stream = await streamContext.resumableStream(streamId, () =>
    makeStream(),
  );
  if (!stream) return new Response(null, { status: 204 });
  return new Response(stream.pipeThrough(new TextEncoderStream()), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ streamId: string }> },
) {
  const { streamId } = await params;
  const resumeAt = req.nextUrl.searchParams.get("resumeAt");
  const stream = await streamContext.resumeExistingStream(
    streamId,
    resumeAt ? Number.parseInt(resumeAt, 10) : undefined,
  );
  if (!stream) return new Response(null, { status: 204 });
  return new Response(stream.pipeThrough(new TextEncoderStream()), {
    headers: { "Content-Type": "text/event-stream" },
  });
}
```

### With the AI SDK's `consumeSseStream`

If you follow the AI SDK [resumable streams guide](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams), persist serialized SSE with one unique stream ID per generation (AI SDK 7):

```ts
// app/api/chat/route.ts
import { createResumableStreamContext } from "@s2-dev/resumable-stream";
import {
  createUIMessageStreamResponse,
  generateId,
  toUIMessageStream,
} from "ai";
import { after } from "next/server";

const streamContext = createResumableStreamContext({ waitUntil: after });

// Inside POST:
return createUIMessageStreamResponse({
  stream: toUIMessageStream({
    stream: result.stream,
    originalMessages: messages,
  }),
  async consumeSseStream({ stream }) {
    const streamId = generateId();
    // The AI SDK does not await this callback.
    try {
      const created = await streamContext.createNewResumableStream(
        streamId,
        () => stream,
      );
      if (created) await saveActiveStreamId(chatId, streamId);
    } catch (error) {
      console.error("[resumable-stream] Failed to persist stream:", error);
    }
  },
});
```

```ts
// app/api/chat/[id]/stream/route.ts
import { UI_MESSAGE_STREAM_HEADERS } from "ai";

const stream = await streamContext.resumeExistingStream(activeStreamId);
if (!stream) return new Response(null, { status: 204 });
return new Response(stream.pipeThrough(new TextEncoderStream()), {
  headers: UI_MESSAGE_STREAM_HEADERS,
});
```

### Migrating from `resumable-stream`

Replace the package import and set `S2_ACCESS_TOKEN` and `S2_BASIN`. Instead of `keyPrefix`, isolate streams with a dedicated basin or a stream-name prefix such as `chat-${id}`:

```diff
- import { createResumableStreamContext } from "resumable-stream";
+ import { createResumableStreamContext } from "@s2-dev/resumable-stream";
  import { after } from "next/server";

  const streamContext = createResumableStreamContext({
    waitUntil: after,
+   compression: "gzip", // optional
  });
```

Existing `consumeSseStream` and resume routes work without further changes. For `useChat`, consider the [AI SDK adapter](#ai-sdk) below, which avoids tracking an `activeStreamId` per chat, supports cross-server `stop()`, and lets retried POST requests rejoin active generations via `requestId`.

### API

#### `createResumableStreamContext(options)`

Returns a `ResumableStreamContext`.

| Option | Default | Description |
| --- | --- | --- |
| `waitUntil` | required | Lifecycle hook to keep background persistence alive after returning a response (`after` from `next/server`, or `waitUntil` from `@vercel/functions` / `cloudflare:workers`). Pass `null` on long-running servers. |
| `s2` | — | Existing `S2` client instance. The caller owns its lifecycle. |
| `accessToken` | `S2_ACCESS_TOKEN` | S2 access token (used when `s2` is not provided). |
| `endpoints` | `S2_ACCOUNT_ENDPOINT`, `S2_BASIN_ENDPOINT` | Custom S2 endpoints, such as a local `s2-lite` instance (used when `s2` is not provided). |
| `compression` | — | Request/response compression: `"gzip"`, `"zstd"`, or `"none"` (used when `s2` is not provided). |
| `basin` | `S2_BASIN` | Target S2 basin name. |
| `batchSize` | `S2_BATCH_SIZE` or `10` | Maximum records per append batch. |
| `lingerDuration` | `S2_LINGER_DURATION_MS` or `50` | Maximum wait before flushing a partial batch, in milliseconds. |
| `leaseDurationMs` | `60000` | Idle duration (ms) before readers reap an abandoned generation and expired streams become reclaimable. Active writers heartbeat every `leaseDurationMs / 3`. |
| `onPersistError` | `console.error` | Callback invoked on background persistence failures and `createNewResumableStream` claim errors. |

#### `ResumableStreamContext`

| Method | Returns | Description |
| --- | --- | --- |
| `resumableStream(id, makeStream, skip?)` | `Promise<ReadableStream<string> \| null>` | Claims and persists a new stream, or resumes it if already active. Returns `null` if the generation has completed. |
| `createNewResumableStream(id, makeStream, skip?)` | `Promise<ReadableStream<string> \| null>` | Claims and persists a new stream. Returns `null` if the stream already exists (or on S2 error, after reporting to `onPersistError`). |
| `resumeExistingStream(id, skip?)` | `Promise<ReadableStream<string> \| null>` | Resumes an active stream from its start. Returns `null` if missing or completed. |
| `hasExistingStream(id)` | `Promise<null \| true \| "DONE">` | Checks stream state from its tail without reading payload records. |
| `resumeStream(id, skip?)` | `Promise<ReadableStream<string> \| null>` | Reads a stream from its start, including after completion. Returns `null` if missing or expired. |
| `stopStream(id)` | `Promise<void>` | Ends an active generation and cancels its writer's source. No-op if no generation is active. |
| `close()` | `Promise<void>` | Closes the internally created `S2` client. No-op when `s2` was supplied by the caller. |

- **`skip`**: Drops the specified number of leading UTF-16 code units from the stream output.
- **Lazy readers**: Readers returned by `resumableStream`, `createNewResumableStream`, `resumeExistingStream`, and `resumeStream` open no live S2 read session until first pulled, so discarding an unread stream (as in `consumeSseStream`) leaks no open read session or handle (state checks perform only bounded probes that close before returning; if a generation expires before the first pull, the first pull fails with `StreamExpiredError`). Call `cancel()` if you stop consuming a stream after pulling.
- **Error semantics**: `null` represents stream state only; S2 errors reject the returned promise. The only exception is `createNewResumableStream` (which the AI SDK's `consumeSseStream` does not await), which reports S2 errors to `onPersistError` and resolves to `null`.

## AI SDK

`@s2-dev/resumable-stream/aisdk` integrates directly with Vercel AI SDK's `useChat` and `DefaultChatTransport`. Each chat maps to a stable S2 stream name: `POST` claims the stream, persists chunks in the background, and streams SSE back from S2; `GET` replays an active generation from its start or returns `204` when idle. Persist completed messages in your application database.

### Usage

Example with Next.js and AI SDK 7 (`npm install @s2-dev/resumable-stream @s2-dev/streamstore ai @ai-sdk/react @ai-sdk/openai`):

```ts
// lib/s2.ts
import { createResumableChat } from "@s2-dev/resumable-stream/aisdk";
import { after } from "next/server";

export const chat = createResumableChat({
  waitUntil: after,
  accessToken: process.env.S2_ACCESS_TOKEN!,
  basin: process.env.S2_BASIN!,
  mode: "shared",
  leaseDurationMs: 60_000,
});
```

`mode: "shared"` reuses a single stream per chat across turns and trims older generations automatically (retaining the two most recent). The default, `"single-use"`, expects a fresh stream name per turn.

```ts
// app/api/chat/route.ts
import { openai } from "@ai-sdk/openai";
import {
  convertToModelMessages,
  generateId,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from "ai";
import {
  loadMessages,
  requireChatAccess,
  saveMessage,
} from "@/lib/chat-store";
import { chat } from "@/lib/s2";

export async function POST(req: Request) {
  const { id, message } = (await req.json()) as {
    id: string;
    message: UIMessage;
  };
  await requireChatAccess(id);
  if (message?.role !== "user") return new Response(null, { status: 400 });

  return chat.makeResumable(
    `chat-${id}`,
    async (abortSignal) => {
      await saveMessage(id, message);
      const messages = await loadMessages(id);
      const result = streamText({
        model: openai("gpt-4o-mini"),
        messages: await convertToModelMessages(messages),
        abortSignal,
      });
      return toUIMessageStream({
        stream: result.stream,
        originalMessages: messages,
        generateMessageId: generateId,
        async onEnd({ outcome, responseMessage }) {
          if (outcome.status === "completed") {
            await saveMessage(id, responseMessage);
          }
        },
      });
    },
    { requestId: message.id },
  );
}
```

- Implement `requireChatAccess`, `loadMessages`, and `saveMessage` for your application store, validating incoming messages and sizing storage appropriately.
- The source factory runs only after the S2 claim succeeds. Retrying a `POST` with the same `requestId` rejoins the active generation instead of returning `409`.
- Forward the provided `abortSignal` to `streamText` rather than `req.signal` so client disconnects do not cancel generation; `after` / `waitUntil` keeps persistence running within the platform's execution limit.
- On AI SDK 6, use `result.toUIMessageStream({ originalMessages, generateMessageId, onFinish })` (see the [AI SDK 7 migration guide](https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0#stream-response-helpers)).

```ts
// app/api/chat/[id]/stream/route.ts
import { requireChatAccess } from "@/lib/chat-store";
import { chat } from "@/lib/s2";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  await requireChatAccess(id);
  return chat.replay(`chat-${id}`);
}
```

On page load, pass the chat `id` and persisted completed messages (excluding any in-progress assistant message so replay reconstructs it):

```tsx
// app/chat/[id]/chat.tsx
"use client";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";

const transport = new DefaultChatTransport({
  api: "/api/chat",
  prepareSendMessagesRequest: ({ id, messages }) => ({
    body: { id, message: messages.at(-1) },
  }),
});

export function Chat({ id, messages }: { id: string; messages: UIMessage[] }) {
  const chat = useChat({ id, messages, transport, resume: true });

  async function stop() {
    const response = await fetch(`/api/chat/${encodeURIComponent(id)}/stop`, {
      method: "POST",
    });
    if (response.ok) await chat.stop();
  }

  // Render chat.messages and wire up chat.sendMessage and stop.
  return null;
}
```

With `resume: true`, calling `chat.stop()` on the client only closes the HTTP connection. Add a `POST /api/chat/[id]/stop` handler to terminate generation server-side:

```ts
const { id } = await params;
await requireChatAccess(id);
await chat.stop(`chat-${id}`);
return new Response(null, { status: 204 });
```

See [`examples/ai-sdk-resumable-chat`](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples/ai-sdk-resumable-chat) for a complete Bun application using a separate S2 transcript stream.

### Large tool results and files

- Payloads up to and exceeding 10 MiB work with the stock transport. Oversized chunks are split across S2 records within [S2's record limits](https://s2.dev/docs/platform/limits) and reassembled before emission; budget server and client memory for one full reassembled event.
- On [Vercel Functions](https://vercel.com/docs/functions/limitations#request-body-size), streamed responses are exempt from response-size caps, while request bodies default to 4.5 MB. [Send only the latest user message](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence#sending-only-the-last-message), load history on the server, and pass large uploads as file references.
- Exclude tool results larger than the model's context window from subsequent prompts.

### API

#### `createResumableChat(config)`

Returns a `ResumableChat`. `@s2-dev/resumable-stream/anthropic` accepts the same configuration.

| Option | Default | Description |
| --- | --- | --- |
| `waitUntil` | required | Lifecycle hook to keep background persistence running after returning a response (`after` or `waitUntil`). Pass `null` on long-running servers. |
| `basin` | required | Target S2 basin name. |
| `s2` | — | Existing `S2` client instance. The caller owns its lifecycle. |
| `accessToken` | — | S2 access token (required when `s2` is not provided). |
| `endpoints` | — | Custom S2 endpoints, such as `s2-lite` (used when `s2` is not provided). |
| `compression` | — | Request/response compression: `"gzip"`, `"zstd"`, or `"none"` (used when `s2` is not provided). |
| `mode` | `"single-use"` | Stream layout: `"single-use"` (one stream per generation), `"shared"` (one stream reused across turns, trimming older generations on claim; replay serves the active generation), or `"session"` (append-only session log across generations). |
| `leaseDurationMs` | `60000` | Idle duration (ms) before readers reap an abandoned generation or claims take it over. Active writers heartbeat every `leaseDurationMs / 3`. |
| `batchSize` | `10` | Maximum chunks per append batch. |
| `lingerDuration` | `50` | Maximum wait before flushing a partial batch, in milliseconds. |
| `onError` | `"An error occurred."` | Maps a source error to the error message emitted to clients. |
| `onPersistError` | `console.error` | Callback invoked on background persistence failures. |

#### `ResumableChat`

| Method | Description |
| --- | --- |
| `makeResumable(name, source, options?)` | Claims `name`, persists `source` to S2, and returns an SSE `200` (or `202` with `delivery: "replay"`). Returns `409` if in use by another request. `source` may be an `AsyncIterable`, `ReadableStream`, or `(signal: AbortSignal) => ...` factory invoked after the claim succeeds. |
| `replay(name, options?)` | Streams stored chunks as SSE. Returns `204` when no generation is active (or no chunks exist after the cursor in `"session"` mode), unless `live: true` is set. |
| `stop(name)` | Ends the active generation with the adapter's stop events and aborts its writer. Resolves to `false` if no generation is active. |
| `close()` | Closes the internally created `S2` client. No-op when `s2` was supplied by the caller. |

| `makeResumable` option | Default | Description |
| --- | --- | --- |
| `delivery` | `"response"` | `"response"` streams SSE on the starting request; `"replay"` returns `202` so the client consumes from `replay()`. |
| `requestId` | — | Deduplication key (e.g., user message ID). Retries with the same ID rejoin the active generation instead of returning `409`. |

| `replay` option | Description |
| --- | --- |
| `fromSeqNum` | Resume cursor from an SSE `id:` (a non-negative integer sequence number, or `"<incarnation>:<seqNum>"` in `"session"` mode). In `"single-use"` and `"shared"` modes, skips earlier chunks within the active generation; in `"session"` mode, a cursor from a deleted and recreated stream restarts at `0`. |
| `live` | `"session"` mode only. Keeps the SSE response open at the tail to deliver future generations across tabs. |

#### `readStoredChunks(stream, fromSeqNum?)`

Available from `@s2-dev/resumable-stream/aisdk`. Yields `{ chunk, nextSeqNum }` for all chunks currently stored in `stream` (reassembling multipart payloads) without waiting for new records. The caller owns and closes `stream`.

## Anthropic

`@s2-dev/resumable-stream/anthropic` persists raw `client.messages.stream()` events to S2 and replays them as Anthropic-formatted SSE. For multi-turn chats, use `mode: "session"` with a dedicated replay route.

```ts
import Anthropic from "@anthropic-ai/sdk";
import { createResumableChat } from "@s2-dev/resumable-stream/anthropic";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

const chat = createResumableChat({
  waitUntil: null, // pass `after` or `waitUntil` on serverless runtimes
  accessToken: process.env.S2_ACCESS_TOKEN!,
  basin: process.env.S2_BASIN!,
  mode: "session",
});

export async function POST(req: Request) {
  const { id, messages } = await req.json();
  const source = (signal: AbortSignal) =>
    anthropic.messages.stream(
      {
        model: "claude-haiku-4-5-20251001",
        max_tokens: 1024,
        messages,
      },
      { signal },
    );

  return chat.makeResumable(`chat-${id}`, source, { delivery: "replay" });
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  return chat.replay(`chat-${url.searchParams.get("id")}`, {
    fromSeqNum: url.searchParams.get("from") ?? undefined,
    live: url.searchParams.get("live") === "1",
  });
}
```

On the client, `subscribe` consumes the replay endpoint, tracks the SSE `id:` cursor, and reconnects with `?from=<cursor>` after transient failures or dropped connections:

```ts
import { subscribe } from "@s2-dev/resumable-stream/anthropic/client";

const ac = new AbortController();

await fetch("/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ id: chatId, message: "hi" }),
});

for await (const event of subscribe({
  url: (cursor) =>
    `/api/chat/stream?id=${chatId}&live=1${cursor ? `&from=${encodeURIComponent(cursor)}` : ""}`,
  signal: ac.signal,
})) {
  // RawMessageStreamEvent or error envelope
}
```

Iteration ends cleanly on HTTP `204`, when `signal` aborts, or when the response ends with reconnects disabled (`reconnectBackoffMs: []`).

See [`examples/anthropic-resumable-chat`](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples/anthropic-resumable-chat) for a complete Bun server and browser client.

### API

#### `createResumableChat(config)`

Accepts the same configuration and returns the same `ResumableChat` interface as the [AI SDK adapter](#createresumablechatconfig), typed for Anthropic `RawMessageStreamEvent` chunks.

#### `subscribe(options)`

Returns an `AsyncIterable<Chunk>`.

| Option | Default | Description |
| --- | --- | --- |
| `url` | required | Replay endpoint URL. A string receives `?from=<cursor>` on reconnect; a function receives the current `cursor` (`string \| undefined`). |
| `signal` | — | `AbortSignal` to stop the subscription. |
| `fetch` | `globalThis.fetch` | Custom `fetch` implementation. |
| `headers` | — | Static headers or a sync/async factory invoked on each request. |
| `credentials` | `"same-origin"` | Forwarded to `fetch`. |
| `reconnectBackoffMs` | `[0, 250, 500, 1000, 2000, 5000]` | Reconnect delay schedule in milliseconds. Repeats the last entry; resets to index `0` after any data event. Pass `[]` to disable reconnects. |

## TanStack AI

`@s2-dev/resumable-stream/tanstack-ai` provides `s2Stream`, a `StreamDurability` adapter for TanStack AI 1.x (drop-in replacement for `memoryStream`), and `cancelRun` for cross-server cancellation via TanStack's `cancelUrl`. It works with TanStack's SSE, NDJSON, and JSON response helpers.

```ts
import { cancelRun, s2Stream } from "@s2-dev/resumable-stream/tanstack-ai";
import { S2 } from "@s2-dev/streamstore";
import {
  chat,
  chatParamsFromRequest,
  resumeServerSentEventsResponse,
  toServerSentEventsResponse,
} from "@tanstack/ai";
import { openaiText } from "@tanstack/ai-openai";

const durability = {
  s2: S2.fromEnv(),
  basin: process.env.S2_BASIN!,
};

// POST /api/chat: produces and records the run.
export async function POST(request: Request) {
  const abortController = new AbortController();
  const adapter = s2Stream(request, { ...durability, abortController });
  const { messages, threadId, runId } = await chatParamsFromRequest(request);
  const stream = chat({
    adapter: openaiText("gpt-4o-mini"),
    messages,
    threadId,
    runId,
    abortController,
  });
  return toServerSentEventsResponse(stream, {
    abortController,
    durability: { adapter },
  });
}

// GET /api/chat: joins an active or completed run.
export function GET(request: Request) {
  return resumeServerSentEventsResponse({
    adapter: s2Stream(request, durability),
  });
}

// POST /api/chat/cancel: cancels a run from any server instance.
export async function cancel(request: Request) {
  const { runId } = await request.json();
  await cancelRun(runId, durability);
  return new Response(null, { status: 204 });
}
```

On the client, use TanStack AI's stock transport, which forwards `runId`, reconnects using `Last-Event-ID`, and calls `cancelUrl` on `stop()`:

```tsx
import {
  fetchServerSentEvents,
  localStoragePersistence,
  useChat,
} from "@tanstack/ai-react";

const { messages, sendMessage, stop } = useChat({
  threadId,
  connection: fetchServerSentEvents("/api/chat", {
    cancelUrl: "/api/chat/cancel",
  }),
  persistence: localStoragePersistence(),
});
```

See [`examples/tanstack-ai-chat`](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples/tanstack-ai-chat) for a complete application.

### API

#### `s2Stream(source, options?)`

Returns a TanStack `StreamDurability<S2StreamOffset>`. Pass it as `durability.adapter` when producing a run and as `adapter` when joining one.

`source` is either a `Request` carrying the run ID (`X-Run-Id` header or `?runId`) and optional resume offset (`Last-Event-ID` header or `?offset`), or an explicit `{ runId, offset? }` object. Calls without an offset produce the run.

| Option | Default | Description |
| --- | --- | --- |
| `s2` | process-wide client from `S2.fromEnv()` | Caller-owned `S2` client. Defaults to a shared client created with `S2.fromEnv()`. |
| `basin` | `S2_BASIN` | Target S2 basin name. |
| `streamPrefix` | `"tanstack-ai/runs/"` | Prefix prepended to `runId` to form the S2 stream name. |
| `abortController` | — | Producer `AbortController` aborted with `RUN_CANCEL_REASON` on remote cancel or reader reaping. Pass the same instance to `chat()` and the response helper. |
| `leaseDurationMs` | `30000` | Idle duration (ms) before readers reap an abandoned run. Active producers heartbeat every `leaseDurationMs / 3`. |
| `firstChunkDeadlineMs` | `1000` | Maximum wait (ms) for a join at `"-1"` or an unstarted `"now"` before timing out. |

#### `cancelRun(runId, options?)`

Cancels a run from any server instance. Accepts `S2StreamOptions` (`s2`, `basin`, `streamPrefix`, and `leaseDurationMs`). Resolves to `true` if the cancel was recorded for an active or unstarted run, or `false` if the run had already finished. Cancelling before a run starts writes a terminal `RUN_ERROR` at sequence number `0` so a later producer cannot start it.

## Production notes

- **Authorization:** Verify that the caller owns the chat or run before calling `replay()`, `stop()`, `stopStream()`, or `cancelRun()`.
- **Liveness and clock skew:** Active writers heartbeat every `leaseDurationMs / 3` while idle, and readers reap abandoned generations after `leaseDurationMs` using S2-assigned timestamps. Keep application server clocks within `leaseDurationMs / 3` of S2's clock.
- **Retention:** Basin retention should exceed the maximum duration of a generation plus any reconnect window. Chat streams retain one generation in `"single-use"`, the last two in `"shared"`, and all generations in `"session"`.
- **Storage class and compression:** Use S2's Express storage class for lowest tail latency. Pass `compression: "gzip"` or `"zstd"` (or a pre-configured `s2` client) to compress large payloads on the wire.
- **Resource cleanup:** Call `close()` on contexts and chat instances during graceful shutdown to release internal S2 connections.

## License

MIT
