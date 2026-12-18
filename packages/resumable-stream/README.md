<div align="center">
  <h1>@s2-dev/resumable-stream</h1>
  <p>Resumable streams for AI apps, backed by <a href="https://s2.dev">S2</a>.</p>

  <p>
    <!-- Discord (chat) -->
    <a href="https://discord.gg/vTCs7kMkAf"><img src="https://img.shields.io/discord/1209937852528599092?logo=discord" /></a>
    <!-- LICENSE -->
    <a href="https://github.com/s2-streamstore/s2-sdk-typescript/blob/main/LICENSE"><img src="https://img.shields.io/github/license/s2-streamstore/s2-sdk-typescript" /></a>
  </p>
</div>

When a connection drops or a page reloads, the response picks up where it
left off. Every stream is stored in S2, so any server instance can resume,
replay or stop it.

**Contents:** [Install](#install) · [Setup](#setup) ·
[Generic resumer](#generic-resumer) · [AI SDK](#ai-sdk) ·
[Anthropic](#anthropic) · [TanStack AI](#tanstack-ai) ·
[Production notes](#production-notes)

## Install

```bash
npm install @s2-dev/resumable-stream @s2-dev/streamstore
```

Requires `@s2-dev/streamstore` ^0.36.0. The framework adapters use optional
peer dependencies: `ai` >= 5.0.0, `@anthropic-ai/sdk`, and `@tanstack/ai`
^1.15.0.

## Setup

1. Create an [access token](https://s2.dev/docs/access-control) in the
   [S2 dashboard](https://s2.dev/dashboard) and set it as `S2_ACCESS_TOKEN`.
2. Create a basin with **Create Stream on Append** and set its name as
   `S2_BASIN`. Retention and delete-on-empty make finished streams expire:

```bash
s2 create-basin my-resumable-streams \
  --create-stream-on-append \
  --retention-policy 1d \
  --delete-on-empty-min-age 1d
```

Leave **Create Stream on Read** off, so that probing a missing stream returns
`null` or `204` instead of creating it. Turn it on only if you use
`resumeStream` and want a read before the first append to create an empty
stream.

| Import | Use it for |
| --- | --- |
| `@s2-dev/resumable-stream` | Any text or SSE stream. A drop-in replacement for Vercel's `resumable-stream`. |
| `@s2-dev/resumable-stream/aisdk` | The AI SDK's `useChat`. |
| `@s2-dev/resumable-stream/anthropic` | Anthropic's `client.messages.stream()`, on the server. |
| `@s2-dev/resumable-stream/anthropic/client` | Following an Anthropic stream from the browser. |
| `@s2-dev/resumable-stream/tanstack-ai` | TanStack AI's built-in resumable streams. |

Every entry point splits payloads larger than S2's 1 MiB record limit, such as
10 MiB files or tool outputs, across records and reassembles them on read.

## Generic resumer

The API of Vercel's
[`resumable-stream`](https://github.com/vercel/resumable-stream), for any
stream of text or SSE.

```ts
import { createResumableStreamContext } from "@s2-dev/resumable-stream";
import { after, type NextRequest } from "next/server";

const streamContext = createResumableStreamContext({ waitUntil: after });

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

### With the AI SDK's `consumeSseStream`

If you follow the AI SDK's
[resumable streams guide](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams),
persist the serialized SSE with one unique stream ID per generation. These
excerpts use AI SDK 7:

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
    // The AI SDK does not await this callback, so catch errors here.
    try {
      const created = await streamContext.createNewResumableStream(streamId, () => stream);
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

Swap the import. Set `S2_ACCESS_TOKEN` and `S2_BASIN`, and where you used
`keyPrefix`, use a basin or a stream-name prefix such as `chat-${id}`:

```diff
- import { createResumableStreamContext } from "resumable-stream";
+ import { createResumableStreamContext } from "@s2-dev/resumable-stream";
  import { after } from "next/server";

  const streamContext = createResumableStreamContext({
    waitUntil: after,
+   compression: "gzip", // optional; for large tool outputs and files
  });
```

Your `consumeSseStream` and resume routes keep working. For `useChat`, the
[AI SDK adapter](#ai-sdk) goes further: it needs no `activeStreamId` column,
stops a generation from any server, and lets a retried request rejoin it.

### API

#### createResumableStreamContext(options)

Returns a `ResumableStreamContext`.

| Option | Default | Description |
| --- | --- | --- |
| `waitUntil` | required | Keeps persistence running after the response returns: `after` from `next/server`, or `waitUntil` from `@vercel/functions` or `cloudflare:workers`. `null` on long-running servers. |
| `s2` | | An `S2` client to use. You own its lifecycle. |
| `accessToken` | `S2_ACCESS_TOKEN` | Used without `s2`. |
| `endpoints` | `S2_ACCOUNT_ENDPOINT`, `S2_BASIN_ENDPOINT` | Used without `s2`, for example with S2 Lite. |
| `compression` | | `"gzip"`, `"zstd"` or `"none"`. Used without `s2`. |
| `basin` | `S2_BASIN` | |
| `batchSize` | `S2_BATCH_SIZE`, or `10` | Records per append. |
| `lingerDuration` | `S2_LINGER_DURATION_MS`, or `50` | Longest wait before a batch is appended, in milliseconds. |
| `leaseDurationMs` | `60000` | Duration (in milliseconds) a generation may remain idle before readers reap it (and, once its records expire, claims can reclaim the stream). Live writers heartbeat every `leaseDurationMs / 3` while idle. |
| `onPersistError` | `console.error` | Called when background persistence fails, or when `createNewResumableStream` cannot claim its stream. |

#### ResumableStreamContext

| Method | Returns | Description |
| --- | --- | --- |
| `resumableStream(id, makeStream, skip?)` | stream or `null` | Creates the stream, or resumes it while it is active. `null` once it has completed. |
| `createNewResumableStream(id, makeStream, skip?)` | stream or `null` | Creates the stream. `null` if it already exists. |
| `resumeExistingStream(id, skip?)` | stream or `null` | Resumes an active stream. `null` if it is missing or completed. |
| `hasExistingStream(id)` | `null`, `true` or `"DONE"` | Whether the stream is missing, active or completed, from its tail alone. |
| `resumeStream(id, skip?)` | stream or `null` | Replays the stream from its start, even after it completed. |
| `stopStream(id)` | | Ends an active generation for its readers and cancels its writer's source. No-op if none is active. |
| `close()` | | Closes the `S2` client the context created. Does nothing for your own `s2`. |

`skip` drops that many leading UTF-16 code units. When they create a stream,
`resumableStream` and `createNewResumableStream` return a reader that opens an
S2 read only if you read it, so an unread one, as in `consumeSseStream`, costs
nothing.

A `null` result only ever describes the stream's state. S2 errors, such as a
bad token, a missing basin, network or 5xx errors, reject the promise. The
exception is `createNewResumableStream`, which the AI SDK does not await: it
reports them to `onPersistError` and returns `null`.

### How it works

1. A new stream is claimed with a fencing token, so two writers cannot race.
   S2 creates it on the first append.
2. The source is appended as it arrives, without `.tee()`, with chunks over
   1 MiB split on UTF-8 boundaries. A final fence marks the end.
3. A resume checks the tail, reads from the start, reassembles split chunks,
   and stops at the final fence.

## AI SDK

`@s2-dev/resumable-stream/aisdk` works with the AI SDK's stock
`DefaultChatTransport`. Each chat has a stable ID and one S2 stream. The POST
starts a response and reads it back from S2. After a reload, `useChat` asks for
the active response from its start and follows it. An idle chat returns `204`.
Keep finished messages in your own history.

### Usage

With Next.js and AI SDK 7. Install `@s2-dev/resumable-stream`,
`@s2-dev/streamstore`, `ai`, `@ai-sdk/react` and your model provider, and set
`S2_ACCESS_TOKEN` and `S2_BASIN` on the server. Keep the basin's retention
longer than a generation plus its reconnect window.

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

`mode: "shared"` reuses one stream name per chat across turns; the default,
`"single-use"`, needs a new name every turn. Choose a lease longer than the
longest pause between model or tool events.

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

- `requireChatAccess`, `loadMessages` and `saveMessage` are yours. Validate
  incoming messages against your schemas, store each by ID, and make sure the
  store holds messages of the sizes you expect.
- The source starts only once S2 grants the claim. A retry with the same
  `requestId` rejoins the generation in progress.
- Pass the given `abortSignal` to the model, so that a browser disconnect
  leaves the generation running. `after` keeps persistence alive within the
  function's time limit.
- On AI SDK 6, use `result.toUIMessageStream({ originalMessages, generateMessageId, onFinish })`
  instead of the standalone helper. See the
  [migration guide](https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0#stream-response-helpers).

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

On every page load, pass the same ID and the saved messages. Leave out the
partial assistant message, so that replay can rebuild it.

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

With `resume: true`, the client's `stop()` only disconnects the reader. To end
the generation, add a `POST /api/chat/[id]/stop` route with the same params as
the `GET` route:

```ts
const { id } = await params;
await requireChatAccess(id);
await chat.stop(`chat-${id}`);
return new Response(null, { status: 204 });
```

See the
[Bun example](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples/ai-sdk-resumable-chat)
for a text chat with a separate S2 transcript stream.

### Large tool results and files

- A single 10 MiB tool result works with the stock transport. It is split
  across records within [S2's limits](https://s2.dev/docs/platform/limits) and
  reassembled before its event is emitted, once per replay. Budget memory for
  one whole event on the server and client. Compression is optional.
- On [Vercel Functions](https://vercel.com/docs/functions/limitations#request-body-size),
  streamed responses are exempt from the size limit, but requests default to
  4.5 MB, and the transport posts the whole chat each turn.
  [Send only the new message](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence#sending-only-the-last-message)
  and load history on the server. Send large uploads as file references.
- Keep results larger than the model's context window out of its prompt.

### API

#### createResumableChat(config)

Returns a `ResumableChat`. The [Anthropic](#anthropic) adapter takes the same
config.

| Option | Default | Description |
| --- | --- | --- |
| `waitUntil` | required | Keeps persistence running after the response returns: `after` from `next/server`, or `waitUntil` from `@vercel/functions` or `cloudflare:workers`. `null` on long-running servers. |
| `basin` | required | |
| `accessToken` | | Required without `s2`. |
| `s2` | | An `S2` client to use instead. You own its lifecycle. |
| `endpoints` | | Used without `s2`, for example with S2 Lite. |
| `compression` | | `"gzip"`, `"zstd"` or `"none"`. Used without `s2`. |
| `mode` | `"single-use"` | `"single-use"`: a new stream for each generation. `"shared"`: one stream reused by every generation; replay returns the one in progress. `"session"`: one stream that keeps every generation; replay follows them all. |
| `leaseDurationMs` | `60000` | Duration (in milliseconds) a generation may remain idle before readers reap it or claims take it over. Live writers heartbeat every `leaseDurationMs / 3` while idle. |
| `batchSize` | `10` | Chunks per append. |
| `lingerDuration` | `50` | Longest wait before a batch is appended, in milliseconds. |
| `onError` | `"An error occurred."` | Maps an upstream error to the message the client sees. |
| `onPersistError` | `console.error` | Called when persisting a generation fails. |

#### ResumableChat

| Method | Description |
| --- | --- |
| `makeResumable(name, source, options?)` | Writes `source` to the stream and returns the response, or `409` if the stream is in use. `source` is an async iterable or `ReadableStream`, or a function that returns one; the function runs after the claim, with a signal that aborts on stop or takeover. |
| `replay(name, options?)` | Streams the stored chunks as SSE. `204` without a generation in progress, unless `live` is set. |
| `stop(name)` | Ends the generation in progress. `false` if there is none. |
| `close()` | Closes the `S2` client the chat created. Does nothing for your own `s2`. |

| `makeResumable` option | Default | Description |
| --- | --- | --- |
| `delivery` | `"response"` | `"response"` streams the chunks on this response. `"replay"` returns `202`, and the client reads them from `replay`. |
| `requestId` | | ID of the request, such as the last user message's. A retry with the same ID rejoins the generation in progress instead of getting `409`. |

| `replay` option | Description |
| --- | --- |
| `fromSeqNum` | `"session"` only. Resume cursor from an SSE `id:` (`"<incarnation>:<seqNum>"`) or a non-negative integer sequence number. |
| `live` | `"session"` only. Keeps the response open for later generations, for other tabs. |

#### readStoredChunks(stream, fromSeqNum?)

Yields `{ chunk, nextSeqNum }` for the chunks stored in `stream` now, without
waiting for new ones, with split chunks reassembled. You own `stream`.

## Anthropic

`@s2-dev/resumable-stream/anthropic` stores the raw events of
`client.messages.stream()` in S2 and replays them as SSE in Anthropic's wire
format. For chats, use `mode: "session"` and a replay route.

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
    fromSeqNum: url.searchParams.get("from") ?? undefined,
    live: url.searchParams.get("live") === "1",
  });
}
```

In the browser, `subscribe` follows the replay. It tracks the cursor and
reconnects with `?from=<cursor>` when the body drops:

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
  // Anthropic events, plus the adapter's `error` envelope.
}
```

The loop ends when a reconnect gets `204`, when `signal` aborts, or, with
reconnects off, when the body ends.

See the
[demo](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples/anthropic-resumable-chat),
a Bun server with a plain JavaScript client.

### API

#### createResumableChat(config)

Takes the same config and returns the same methods as the
[AI SDK adapter](#createresumablechatconfig), for Anthropic events.

#### subscribe(options)

Returns an async iterable of events.

| Option | Default | Description |
| --- | --- | --- |
| `url` | required | The replay URL. A string gets `?from=<cursor>` on reconnect; a function receives the cursor. |
| `signal` | | Ends the subscription. |
| `fetch` | `fetch` | |
| `headers` | | Headers for every request, or a function that returns them. |
| `credentials` | `"same-origin"` | |
| `reconnectBackoffMs` | `[0, 250, 500, 1000, 2000, 5000]` | Waits between reconnects, in milliseconds; the last repeats, and any event resets them. `[]` turns reconnects off. |

## TanStack AI

TanStack AI 1.x has resumable streams built in: the server records each run
through a durability adapter, and its stock clients reconnect on their own.
`s2Stream` is that adapter for S2: use it wherever TanStack takes one, in place
of `memoryStream`. `cancelRun` is the server side of its `cancelUrl`.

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
  s2: new S2({ accessToken: process.env.S2_ACCESS_TOKEN! }),
  basin: process.env.S2_BASIN!,
};

// POST /api/chat: runs the model and records the run. A reconnect replays
// the run instead, without calling the model again.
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

// GET /api/chat: joins a run, for example after a reload.
export function GET(request: Request) {
  return resumeServerSentEventsResponse({
    adapter: s2Stream(request, durability),
  });
}

// POST /api/chat/cancel: stops the run, on whichever server runs it.
export async function cancel(request: Request) {
  const { runId } = await request.json();
  await cancelRun(runId, durability);
  return new Response(null, { status: 204 });
}
```

On the client, use TanStack's own connection. It sends the run ID, reconnects
with `Last-Event-ID`, and calls `cancelUrl` on `stop()`. Its persistence
rejoins a run in progress after a reload, through the `GET` route.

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

See [`examples/tanstack-ai-chat`](https://github.com/s2-streamstore/s2-sdk-typescript/tree/main/examples/tanstack-ai-chat)
for a complete app.

### API

#### s2Stream(source, options?)

Returns TanStack's `StreamDurability`. Pass it as `durability.adapter` where a
run is produced, and as `adapter` where one is joined. It works with all of
TanStack's response helpers: SSE, NDJSON and JSON.

`source` is the `Request`, which carries the run ID (`X-Run-Id` or `?runId`)
and where to resume (`Last-Event-ID` or `?offset`). Where there is no request,
as in a server function, pass `{ runId, offset? }`. Without an offset, the call
produces the run.

| Option | Default | Description |
| --- | --- | --- |
| `s2` | one client from the environment | The `S2` client to use. You own its lifecycle. |
| `basin` | `S2_BASIN` | |
| `streamPrefix` | `"tanstack-ai/runs/"` | Each run's stream is this prefix plus its run ID. |
| `abortController` | | Where a run is produced: aborted with `RUN_CANCEL_REASON` when `cancelRun` stops the run. Pass the same one to `chat()` and the response helper. |
| `leaseDurationMs` | `30000` | How long a run may go without a record before a reader ends it. |
| `firstChunkDeadlineMs` | `1000` | How long a join waits for a run to appear. |

#### cancelRun(runId, options?)

Stops a run from any server. Takes `s2Stream`'s `s2`, `basin` and
`streamPrefix`. Resolves to `true` if it recorded the cancel while the run was
going, and `false` if the run had already ended. A run whose last chunk was
already on its way can still finish. A cancel that arrives before its run
starts ends the run in advance, so the model never runs.

### How it works

- Each run is one S2 stream. Its offsets are S2 sequence numbers.
- The producer claims the run with a fencing token, so a second producer
  fails. After a lost reply it reads back what S2 stored, so nothing is lost
  or written twice.
- `cancelRun` records a cancel request. The producer sees it within about a
  second and aborts with `RUN_CANCEL_REASON`, and TanStack ends the run with
  its `RUN_ERROR`, as its own cancel does on one server.
- The producer heartbeats while the model is quiet. If it dies, the first read
  that finds nothing new for `leaseDurationMs`, by S2's timestamps, ends the run once:
  with a `RUN_ERROR`, or just the close if the run had finished. Short JSON
  polls do this too. Keep server clocks within a third of `leaseDurationMs` of S2's.
- Reads ride out S2 outages. A run whose records expired fails with "Unknown
  or expired".
- Each batch of chunks takes one S2 append, or a few at 1 MiB and over. Use
  the Express storage class for the lowest latency.

## Production notes

- **Auth:** check that the caller owns the chat or run before a replay, stop
  or cancel.
- **Retention:** chat streams keep one generation in `"single-use"`, the last
  two in `"shared"`, and all of them in `"session"`. Basin retention bounds
  what is stored.
- **Compression:** set `compression: "gzip"` or `"zstd"`, or pass a configured
  `s2` client, to compress large payloads on the wire.
- **Shutdown:** call `close()` to release the S2 connections the package
  opened.

## License

MIT
