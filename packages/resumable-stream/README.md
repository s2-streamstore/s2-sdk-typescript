<div align="center">
  <h1>@s2-dev/resumable-stream</h1>
  <p>Resumable streams backed by S2.</p>

  <p>
    <!-- Discord (chat) -->
    <a href="https://discord.gg/vTCs7kMkAf"><img src="https://img.shields.io/discord/1209937852528599092?logo=discord" /></a>
    <!-- LICENSE -->
    <a href="../../LICENSE"><img src="https://img.shields.io/github/license/s2-streamstore/s2-sdk-typescript" /></a>
  </p>
</div>

## Install

```bash
npm install @s2-dev/resumable-stream @s2-dev/streamstore
```

Requires `@s2-dev/streamstore >= 0.34.0`. Framework adapters use optional peer dependencies (`ai >= 5.0.0`, `@anthropic-ai/sdk`, `@tanstack/ai`, `@tanstack/ai-client`).

## Usage

To use this package, create an S2 [access token](https://s2.dev/docs/access-control) and a basin.

1. Sign up [here](https://s2.dev/dashboard), generate an access token and set it as `S2_ACCESS_TOKEN` in your env.

2. Create a basin with **Create Stream on Append** enabled and set its name as `S2_BASIN`. Set retention and delete-on-empty age so finished streams expire automatically:

```bash
s2 create-basin my-resumable-streams \
  --create-stream-on-append \
  --retention-policy 1d \
  --delete-on-empty-min-age 1d
```

Leave **Create Stream on Read** off when using `resumeExistingStream`, `hasExistingStream`, or the `./aisdk`, `./anthropic`, and `./tanstack-ai` adapters so probing a missing stream returns `null` / `204` instead of creating an empty stream. Enable **Create Stream on Read** only if you use `resumeStream` and want a read before the first append to create an empty stream.

The incoming stream is batched and the batch size can be changed by setting `S2_BATCH_SIZE`. The maximum time to wait before flushing a batch can be tweaked by setting `S2_LINGER_DURATION_MS` to a duration in milliseconds.

The package exposes these entry points:

- **`@s2-dev/resumable-stream`**: a drop-in replacement for Vercel's `resumable-stream` (`createResumableStreamContext` with `resumableStream`, `createNewResumableStream`, `resumeExistingStream`, `hasExistingStream`, `resumeStream`, `stopStream`, and `close`). Use for plain text or SSE streams, including the AI SDK's `consumeSseStream` pattern.
- **`@s2-dev/resumable-stream/aisdk`**: a higher-level helper over `UIMessageChunk` streams for the AI SDK's `useChat`, with shared/session stream modes, server-side `stop`, `requestId` retry rejoin, and `readStoredChunks`. See the [AI SDK section](#ai-sdk) below.
- **`@s2-dev/resumable-stream/anthropic`**: persists and replays raw `client.messages.stream(...)` events. See the [Anthropic section](#anthropic) below.
- **`@s2-dev/resumable-stream/anthropic/client`**: browser helpers for subscribing to and reconnecting against the replay.
- **`@s2-dev/resumable-stream/tanstack-ai`**: a thin helper over TanStack AI stream chunks. See the [TanStack AI section](#tanstack-ai) below.
- **`@s2-dev/resumable-stream/tanstack-ai/client`**: a TanStack AI `useChat` connection helper.

All entry points automatically split payloads larger than S2's 1 MiB per-record limit (for example, 10 MiB+ files or tool outputs) across multiple S2 records and transparently reassemble them on read.

## Migrating from Vercel `resumable-stream` + Upstash Redis

If you are moving off Upstash Redis and Vercel's `resumable-stream` (for example, because of Redis request/payload size limits or pub/sub connection issues), you have two options:

### 1. Drop-in swap (smallest diff)

Replace `REDIS_URL` / `KV_URL` with `S2_ACCESS_TOKEN` and `S2_BASIN` (created with the `s2 create-basin` command above so streams expire automatically after 1 day like Redis's 24h TTL), then swap the package import:

```diff
- import { createResumableStreamContext } from "resumable-stream";
+ import { createResumableStreamContext } from "@s2-dev/resumable-stream";
  import { after } from "next/server";

  const streamContext = createResumableStreamContext({
    waitUntil: after,
+   compression: "gzip", // optional; recommended for large tool outputs / files
  });
```

Your existing `consumeSseStream` (`createNewResumableStream`) and resume (`resumeExistingStream` / `hasExistingStream`) routes work as shown in [Using with the AI SDK's `consumeSseStream`](#using-with-the-ai-sdks-consumessestream) below.

### 2. Upgrade to `@s2-dev/resumable-stream/aisdk` (recommended for `useChat`)

When you are ready to simplify further, the `./aisdk` adapter removes the `activeStreamId` column from your database (`mode: "shared"` reuses one `chat-${id}` stream per chat and returns `204` automatically when idle), adds cross-instance `chat.stop()` that aborts the upstream `streamText` call via `abortSignal`, and lets retry POSTs rejoin with `requestId`. See the [AI SDK section](#ai-sdk) below.

### Upstash Redis vs S2 at a glance

| Concern | Upstash Redis + `resumable-stream` | S2 + `@s2-dev/resumable-stream` |
| --- | --- | --- |
| Large chunks (>1 MiB / 10 MiB+) | Fails on Redis/REST payload limits unless you build custom chunking | Automatic transparent splitting across S2 records + reassembly on read; optional `compression: "gzip"` or `"zstd"` |
| Connections | Separate `publisher` & `subscriber` Redis pub/sub clients | Single shared S2 client over HTTP/2 (`s2s`) or `fetch` |
| Stream expiration | 24h Redis key TTL | Basin `--retention-policy` and `--delete-on-empty-min-age` |
| Namespacing | `keyPrefix` option | S2 basin (and/or stream name prefix like `chat-${id}`) |
| Active stream tracking | `activeStreamId` column in your DB | Same with drop-in, or none with `./aisdk` `mode: "shared"` |
| Cross-instance stop | Not built in | `stopStream(streamId)` (drop-in) or `chat.stop(streamName)` with upstream `AbortSignal` (`./aisdk`) |

### Generic resumer (Vercel `resumable-stream` drop-in)

```ts
import { createResumableStreamContext } from "@s2-dev/resumable-stream";
import { after, type NextRequest } from "next/server";

const streamContext = createResumableStreamContext({
  waitUntil: after,
  // Optional: accessToken, basin, endpoints, compression ("gzip" | "zstd"), or an existing s2 client.
  // Defaults to S2_ACCESS_TOKEN, S2_BASIN, and S2_ACCOUNT_ENDPOINT / S2_BASIN_ENDPOINT env vars.
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ streamId: string }> }) {
  const { streamId } = await params;
  const stream = await streamContext.resumableStream(
    streamId,
    () => makeTestStream(),
  );
  if (!stream) return new Response(null, { status: 204 });
  return new Response(stream.pipeThrough(new TextEncoderStream()), {
    headers: {
      "Content-Type": "text/event-stream",
    },
  });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ streamId: string }> }) {
  const { streamId } = await params;
  const resumeAt = req.nextUrl.searchParams.get("resumeAt");
  const stream = await streamContext.resumeExistingStream(
    streamId,
    resumeAt ? Number.parseInt(resumeAt, 10) : undefined,
  );
  if (!stream) {
    return new Response(null, { status: 204 });
  }
  return new Response(stream.pipeThrough(new TextEncoderStream()), {
    headers: {
      "Content-Type": "text/event-stream",
    },
  });
}
```

#### Using with the AI SDK's `consumeSseStream`

If you already follow the [AI SDK resumable streams guide](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams), use `@s2-dev/resumable-stream` to persist the serialized SSE. Use one unique stream ID per generation. The following excerpts use AI SDK 7.

```ts
// app/api/chat/route.ts
import { createResumableStreamContext } from "@s2-dev/resumable-stream";
import { createUIMessageStreamResponse, generateId, toUIMessageStream } from "ai";
import { after } from "next/server";

const streamContext = createResumableStreamContext({ waitUntil: after });

// Inside POST:
return createUIMessageStreamResponse({
  stream: toUIMessageStream({ stream: result.stream, originalMessages: messages }),
  async consumeSseStream({ stream }) {
    const streamId = generateId();
    const created = await streamContext.createNewResumableStream(streamId, () => stream);
    if (created) await saveActiveStreamId(chatId, streamId);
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

`createNewResumableStream` writes directly from `makeStream()` to S2 without buffering an unread tee branch in memory, and only opens an S2 reader if you consume the returned `ReadableStream`. Call `streamContext.hasExistingStream(streamId)` to probe stream state (`null`, `true`, or `"DONE"`), or `streamContext.close()` to release owned S2 connections on shutdown.

`createResumableStreamContext` options:

| Option | Description |
| --- | --- |
| `waitUntil` | Required. Keeps S2 persistence alive after the response returns: `after` from `next/server`, or `waitUntil` from `@vercel/functions` or `cloudflare:workers`. Pass `null` on long-running servers. |
| `accessToken` | S2 access token. Defaults to `S2_ACCESS_TOKEN` (omit when passing `s2`). |
| `basin` | S2 basin name. Defaults to `S2_BASIN`. |
| `endpoints` | Optional endpoint overrides (e.g. for `s2-lite`). Defaults to `S2_ACCOUNT_ENDPOINT` / `S2_BASIN_ENDPOINT`. |
| `compression` | Optional request/response compression (`"gzip"`, `"zstd"`, or `"none"`). |
| `s2` | Existing `S2` client to reuse. The caller owns its lifecycle. |
| `batchSize` | Max records per S2 append batch. Defaults to `S2_BATCH_SIZE` or `10`. |
| `lingerDuration` | Max wait in ms before flushing a batch. Defaults to `S2_LINGER_DURATION_MS` or `500`. |
| `onPersistError` | Called when background persistence fails. Defaults to `console.error`. |

`ResumableStreamContext` methods:

| Method | Description |
| --- | --- |
| `createNewResumableStream(streamId, makeStream, skipCharacters?)` | Claims a new stream and persists `makeStream()` directly to S2 without `.tee()`. Returns a lazy S2 reader (opens no read session if discarded, as in AI SDK `consumeSseStream`), or `null` if the stream already exists. |
| `resumableStream(streamId, makeStream, skipCharacters?)` | Creates a new resumable stream, resumes it if already active, or returns `null` if already completed. |
| `resumeExistingStream(streamId, skipCharacters?)` | Resumes an active stream from S2, or returns `null` if missing or already completed. |
| `hasExistingStream(streamId)` | Probes stream state from the tail without reading payloads: `null` (missing), `true` (active), or `"DONE"` (completed). |
| `resumeStream(streamId, skipCharacters?)` | Tails an S2 stream from `seqNum: 0`, replaying records even after completion. |
| `stopStream(streamId)` | Appends a terminal fence to close an active stream for readers. |
| `close()` | Closes the underlying `S2` client if created by this context (no-op when external `s2` was passed). |

## How the generic resumer works

### Creation
1. The context claims ownership of the S2 stream by appending an initial fence command with a unique session token (`matchSeqNum: 0` for `createNewResumableStream`), preventing concurrent writer races. S2 creates the stream on first append.
2. `createNewResumableStream` persists directly from `makeStream()` and returns a lazy reader (`highWaterMark: 0`) that only opens an S2 read session if consumed. `resumableStream` tees the source stream so one branch streams immediately to the caller while the other persists asynchronously.
3. Chunks larger than S2's 1 MiB record limit are automatically split on UTF-8 code-point boundaries into multipart records (`["part", "first" | "more" | "last"]`), batched, and flushed to S2.
4. When the input stream completes (or errors), a terminal fence command (`end-...` / `error-...`) marks the stream done.

### Resumption
1. `resumeExistingStream` checks the stream tail first (`hasExistingStream`) and returns `null` if missing or done; otherwise it opens an S2 read session from `seqNum: 0`. `resumeStream` tails from `seqNum: 0` even after completion.
2. Multipart records are transparently reassembled before enqueuing to the output stream, and optional `skipCharacters` trims leading UTF-16 code units.
3. When a terminal fence command is encountered, the output stream closes cleanly.

## Production notes

- **Large payloads:** chunks larger than S2's 1 MiB record limit (such as 10 MiB+ base64 files or tool outputs) are automatically split across S2 records and reassembled on replay. Pass `compression: "gzip"` or `"zstd"` (or share a configured `s2` client) to compress large payloads on the wire.
- **Retention:** chat adapters keep each stream in `single-use`, the last two generations in `shared`, and all generations in `session`. Set basin retention to bound storage.
- **Auth:** check that the caller owns the chat before `replay` or `stop`.
- **Leases:** a generation idle longer than `leaseDurationMs` can be taken over. Raise it for long tool calls.
- **Failures:** persistence errors go to `onPersistError` (default: `console.error`).
- **Shutdown:** call `chat.close()` (or `streamContext.close()`) when shutting down to release owned S2 connections.

## AI SDK

Use `@s2-dev/resumable-stream/aisdk` with the AI SDK's stock `DefaultChatTransport`. Each chat gets a stable ID and one shared S2 stream. The POST starts an assistant response and reads it back from S2. On refresh, `useChat` requests the active response from the beginning, then follows new events. An idle chat returns HTTP 204. Keep completed messages in your application history.

### Large tool results and files

A **single 10 MiB tool result** works without a custom transport. The adapter splits its serialized UI event into records within [S2's 1 MiB limit](https://s2.dev/docs/platform/limits) and reassembles it before emitting the event. Readers receive the whole result once per replay. Budget memory for a complete event on the server and client. Compression is optional.

If you deploy on [Vercel Functions](https://vercel.com/docs/functions/limitations#request-body-size), streamed responses are exempt from the response size limit. Requests default to 4.5 MB. By default the transport posts the full chat again on the next turn, including large tool results. [Send only the new user message](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence#sending-only-the-last-message) and load history on the server. For large user uploads, send a file reference. Keep large results out of the model prompt if they exceed its context window.

### Next.js with AI SDK 7

Install `@s2-dev/resumable-stream`, `@s2-dev/streamstore`, `ai`, `@ai-sdk/react` and your model provider. Set `S2_ACCESS_TOKEN` and `S2_BASIN` on the server. Enable **Create Stream on Append**. Set retention long enough to cover the generation and reconnect window.

Use `mode: "shared"` when you reuse the stream name across turns. The default `single-use` mode needs a new name every turn. Choose a lease longer than the longest expected pause between model or tool events.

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

The example handles new user turns. Supply your own `requireChatAccess`, `loadMessages` and `saveMessage` helpers. Validate incoming messages against your application's schemas and store each message by ID. The history store must also support the size of your messages.

```ts
// app/api/chat/route.ts
import { convertToModelMessages, generateId, streamText, toUIMessageStream, type UIMessage } from "ai";
import { openai } from "@ai-sdk/openai";
import { chat } from "@/lib/s2";
import { loadMessages, requireChatAccess, saveMessage } from "@/lib/chat-store";

export async function POST(req: Request) {
  const { id, message } = (await req.json()) as { id: string; message: UIMessage };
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
          if (outcome.status === "completed") await saveMessage(id, responseMessage);
        },
      });
    },
    { requestId: message.id },
  );
}
```

On AI SDK 6, use `result.toUIMessageStream({ originalMessages: messages, generateMessageId: generateId, onFinish: ... })` in place of the standalone helper. See the [AI SDK migration guide](https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0#stream-response-helpers).

The function source starts only after S2 grants the claim. A retry with the same `requestId` can rejoin an active generation. Use the supplied `abortSignal` for the model so a browser disconnect leaves generation running. Next.js `after` keeps persistence alive within the function's execution time limit.

```ts
// app/api/chat/[id]/stream/route.ts
import { chat } from "@/lib/s2";
import { requireChatAccess } from "@/lib/chat-store";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  await requireChatAccess(id);
  return chat.replay(`chat-${id}`);
}
```

Pass the same ID on every page load, along with saved messages. Leave the partial assistant response out of the initial history so replay can rebuild it.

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
    const response = await fetch(`/api/chat/${encodeURIComponent(id)}/stop`, { method: "POST" });
    if (response.ok) await chat.stop();
  }

  // Render chat.messages and wire up chat.sendMessage and stop.
  return null;
}
```

With `resume: true`, client `stop()` disconnects the reader. To end generation, add a `POST /api/chat/[id]/stop` handler using the same route params as the GET handler.

```ts
const { id } = await params;
await requireChatAccess(id);
await chat.stop(`chat-${id}`);
return new Response(null, { status: 204 });
```

For reading stored chunks directly without waiting for new records (for example to inspect or reconstruct history), `readStoredChunks(stream, fromSeqNum?)` from `@s2-dev/resumable-stream/aisdk` reassembles multipart chunks and yields `{ chunk, nextSeqNum }`.

See the [runnable Bun example](../../examples/ai-sdk-resumable-chat/) for a text chat with a separate S2 transcript stream.

## Anthropic

The `./anthropic` subpath persists raw `client.messages.stream(...)` events to
S2 and replays them as SSE that matches the Anthropic wire format.

Demo (Bun server + vanilla-JS client): [`examples/anthropic-resumable-chat`](../../examples/anthropic-resumable-chat/).

For chat apps, use `mode: "session"` and read responses from a replay route:

```ts
import Anthropic from "@anthropic-ai/sdk";
import { createResumableChat } from "@s2-dev/resumable-stream/anthropic";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

const chat = createResumableChat({
  waitUntil: null, // long-running server; pass `after` or `waitUntil` on serverless
  accessToken: process.env.S2_ACCESS_TOKEN!,
  basin: process.env.S2_BASIN!,
  mode: "session",
});

export async function POST(req: Request) {
  const { id, messages } = await req.json();
  const source = (signal: AbortSignal) => anthropic.messages.stream({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 1024,
    messages,
  }, { signal });

  return chat.makeResumable(`chat-${id}`, source, { delivery: "replay" });
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  return chat.replay(`chat-${url.searchParams.get("id")}`, {
    fromSeqNum: url.searchParams.has("from")
      ? Number(url.searchParams.get("from"))
      : undefined,
    live: url.searchParams.get("live") === "1",
  });
}
```

The browser helper is a single async generator. POSTs are plain `fetch`;
`subscribe` handles the SSE tail, cursor tracking, and auto-reconnect with
`?from=<seqNum>` on body drop:

```ts
import { subscribe } from "@s2-dev/resumable-stream/anthropic/client";

const ac = new AbortController();

await fetch("/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ id: chatId, message: "hi" }),
});

for await (const event of subscribe({
  url: (cursor) => `/api/chat/stream?id=${chatId}&from=${cursor ?? 0}&live=1`,
  signal: ac.signal,
})) {
  // Anthropic events plus the adapter's `error` envelope.
}
```

The loop ends on body close followed by HTTP 204 from a reconnect, on an
aborted `signal`, or when `reconnectBackoffMs: []` is passed and the body
ends without 204.

Server fields:

| Field | Description |
| --- | --- |
| `waitUntil` | Required. Keeps persistence running after the response returns: `after` from `next/server`, or `waitUntil` from `@vercel/functions` or `cloudflare:workers`. Pass `null` on long-running servers. |
| `accessToken` | S2 access token (omit when passing `s2`). |
| `s2` | Existing `S2` client to reuse instead of creating a new one. |
| `basin` | S2 basin that stores chat streams. |
| `endpoints` | Optional S2 endpoint overrides, commonly used with `s2-lite`. |
| `compression` | Optional S2 request/response compression (`"gzip"`, `"zstd"`, or `"none"`). |
| `mode` | Storage layout: `single-use`, `shared`, or `session`. Use `session` for multi-turn chats and multi-tab replay. |
| `batchSize` | Maximum number of chunks to append to S2 at once. Defaults to `10`. |
| `lingerDuration` | Maximum batching delay in milliseconds. Defaults to `50`. |
| `leaseDurationMs` | `shared` and `session` mode takeover window for stale active generations. Defaults to `5000`. |
| `onError` | Maps upstream errors to the stored/rendered error message. |
| `onPersistError` | Called when persisting a generation fails. Defaults to `console.error`. |

`makeResumable` fields:

| Field | Description |
| --- | --- |
| `delivery` | `response` streams on the POST response; `replay` returns `202` and expects clients to read from `replay`. Defaults to `response`. |
| `requestId` | Id of the request, such as the last user message id. A retry with the same id rejoins the active generation instead of getting `409`. |

`replay` fields:

| Field | Description |
| --- | --- |
| `fromSeqNum` | S2 cursor to resume from. The client tracks this automatically via SSE `id:`. |
| `live` | `session` mode only. Keeps the SSE open at the tail for future turns. |

`subscribe` options:

| Field | Description |
| --- | --- |
| `url` | Replay URL. String URLs get `?from=<cursor>` appended on reconnect; function URLs receive the cursor. |
| `signal` | Optional abort signal. |
| `fetch` | Optional fetch implementation override. |
| `headers` | Static or lazy headers sent on every request. |
| `credentials` | Fetch credentials mode. Defaults to `same-origin`. |
| `reconnectBackoffMs` | Millisecond backoff schedule for reconnects. Pass `[]` to disable reconnect. |

## TanStack AI

The `./tanstack-ai` subpath persists TanStack AI stream chunks to S2 and replays
them as SSE.

```ts
import { chat as tanstackChat, convertMessagesToModelMessages } from "@tanstack/ai";
import { openaiText } from "@tanstack/ai-openai";
import { createResumableChat } from "@s2-dev/resumable-stream/tanstack-ai";

const chat = createResumableChat({
  waitUntil: null, // long-running server; pass `after` or `waitUntil` on serverless
  accessToken: process.env.S2_ACCESS_TOKEN!,
  basin: process.env.S2_BASIN!,
  mode: "session",
});

export async function POST(req: Request) {
  const { id, messages } = await req.json();
  const source = (signal: AbortSignal) => {
    const abortController = new AbortController();
    const abort = () => abortController.abort(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    return tanstackChat({
      adapter: openaiText("gpt-4o-mini"),
      messages: convertMessagesToModelMessages(messages),
      threadId: id,
      abortController,
    });
  };
  return chat.makeResumable(`chat-${id}`, source, { delivery: "replay" });
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  return chat.replay(`chat-${url.searchParams.get("id")}`, {
    fromSeqNum: url.searchParams.has("from")
      ? Number(url.searchParams.get("from"))
      : undefined,
    // Pass `live` through so the client's `&live=1` keeps the SSE open at the
    // tail; without it an idle replay returns 204.
    live: url.searchParams.get("live") === "1",
  });
}
```

For history loading, `readStoredChunks(stream)` from `./tanstack-ai` reads the
currently stored chunks without waiting. It reassembles large chunks and yields
`{ chunk, nextSeqNum }`; use `nextSeqNum` to resume replay, and close the S2 stream
handle when finished.

The `./tanstack-ai/client` subpath builds a `SubscribeConnectionAdapter` for
TanStack `useChat`. It tracks the last seen SSE `id:` internally, so repeated
`subscribe()` calls resume from the previous chunk without exposing cursor
state to app code.

```tsx
import { createConnection } from "@s2-dev/resumable-stream/tanstack-ai/client";
import { useChat } from "@tanstack/ai-react";

const connection = createConnection({
  sendUrl: "/api/chat",
  subscribeUrl: `/api/chat/replay?id=${encodeURIComponent(chatId)}&live=1`,
  body: { id: chatId },
});

const chat = useChat({ connection, live: true });
```

Stop a generation from a server route with `await chat.stop(streamName)`.
The stop is stored in S2, so it works even when another server owns the
generation; the source's signal then aborts the upstream model call. Retry a
failed stop request to finish closing the generation. See
[`examples/tanstack-ai-chat`](../../examples/tanstack-ai-chat) for a complete
TanStack `useChat` setup.
