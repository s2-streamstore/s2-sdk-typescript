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

## Usage

To use this package, create an S2 [access token](https://s2.dev/docs/access-control) and a basin.

1. Sign up [here](https://s2.dev/dashboard), generate an access token and set it as `S2_ACCESS_TOKEN` in your env.

2. Create a basin with **Create Stream on Append** enabled and set its name as `S2_BASIN`. Enable **Create Stream on Read** if you want a read before the first append to create an empty stream.

The incoming stream is batched and the batch size can be changed by setting `S2_BATCH_SIZE`. The maximum time to wait before flushing a batch can be tweaked by setting `S2_LINGER_DURATION_MS` to a duration in milliseconds.

The package exposes these entry points:

- **`@s2-dev/resumable-stream`**: a drop-in replacement for Vercel's `resumable-stream` (`createResumableStreamContext` with `resumableStream`, `createNewResumableStream`, `resumeExistingStream`, `hasExistingStream`, `resumeStream`, and `stopStream`). Use for plain text or SSE streams, including the AI SDK's `consumeSseStream` pattern.
- **`@s2-dev/resumable-stream/aisdk`**: a higher-level helper over `UIMessageChunk` streams for the AI SDK's `useChat`, with shared/session stream modes, server-side `stop`, and `requestId` retry rejoin. See the [AI SDK section](#ai-sdk) below.
- **`@s2-dev/resumable-stream/anthropic`**: persists and replays raw `client.messages.stream(...)` events. See the [Anthropic section](#anthropic) below.
- **`@s2-dev/resumable-stream/anthropic/client`**: browser helpers for subscribing to and reconnecting against the replay.
- **`@s2-dev/resumable-stream/tanstack-ai`**: a thin helper over TanStack AI stream chunks. See the [TanStack AI section](#tanstack-ai) below.
- **`@s2-dev/resumable-stream/tanstack-ai/client`**: a TanStack AI `useChat` connection helper.

All entry points automatically split payloads larger than S2's 1 MiB per-record limit (for example, 10 MiB+ files or tool outputs) across multiple S2 records and transparently reassemble them on read.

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

## How the generic resumer works

### Creation with `resumableStream`
1. The input stream is immediately duplicated into two identical streams.
2. One stream is returned to the caller for immediate consumption and the other stream is processed asynchronously:
   - An initial fence command is appended to the S2 stream with a unique session token, claiming ownership of the stream to prevent any races. S2 streams are created on the first append (configured at the basin level).
   - Data is continuously batched and flushed as it is read from the duplicated input stream to the S2 stream when the batch is full or a timeout occurs.
   - When the input stream completes, a final fence command marking the stream as done is appended.

### Resumption
1. A caller requests to resume an existing stream by ID.
2. A stream is returned that reads data from the S2 stream and processes it:
   - Data is read from the S2 stream from the beginning. S2 streams are also created on read (configured at the basin level) if a read happens before an append to prevent any races.
   - Data records are enqueued to the output stream controller for consumption.
   - If a sentinel fence command is encountered, the stream is closed.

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

export const chat = createResumableChat({
  accessToken: process.env.S2_ACCESS_TOKEN!,
  basin: process.env.S2_BASIN!,
  mode: "shared",
  leaseDurationMs: 60_000,
});
```

The example handles new user turns. Supply your own `requireChatAccess`, `loadMessages` and `saveMessage` helpers. Validate incoming messages against your application's schemas and store each message by ID. The history store must also support the size of your messages.

```ts
// app/api/chat/route.ts
import { after } from "next/server";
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
    { requestId: message.id, waitUntil: after },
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

  return chat.makeResumable(`chat-${id}`, source, {
    delivery: "replay",
    waitUntil: (p) => p.catch(console.error),
  });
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
| `delivery` | `response` streams on the POST response; `replay` returns `202` and expects clients to read from `replay`. Defaults to `response`. With `replay`, also pass `waitUntil`; otherwise the POST is held open until persistence finishes so background work isn't dropped by serverless runtimes. |
| `waitUntil` | Keeps persistence running after the response returns. Pass your runtime's hook on Vercel/Cloudflare; on long-running servers, pass `(p) => p.catch(...)` so the POST returns immediately and the task continues. |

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
  return chat.makeResumable(`chat-${id}`, source, {
    delivery: "replay",
    waitUntil: (p) => p.catch(console.error),
  });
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
