# Resumable Chat with S2 + AI SDK

This text chat uses Bun, a vanilla JavaScript client and AI SDK 6. Refresh the page during a response to replay the active turn from S2. The [Next.js and AI SDK 7 guide](../../packages/resumable-stream/README.md#ai-sdk) shows the equivalent setup with React and `useChat`.

## How it works

Two S2 streams per chat:

1. A **transcript stream** holds user messages and completed assistant text. `@s2-dev/streamstore-patterns` splits large JSON messages across records and reassembles them on load.
2. A **shared stream** holds the in-flight `UIMessageChunk`s for the current assistant turn, including events over 1 MiB. `chat.makeResumable(...)` writes chunks to S2 and streams the response by reading those records.

Request flow:

1. **Browser** loads `GET /api/chat/history?id=...` on startup and renders the completed transcript.
2. **Browser** sends a new user message via `POST /api/chat`.
3. **Server** calls `chat.makeResumable` to claim the shared stream. The winning request loads history, stores the new user message and starts `streamText()`.
4. **Server** returns a streaming response read from S2 records. The browser renders chunks live.
5. When the assistant finishes, the server appends the completed assistant message to the transcript stream.
6. **Refresh mid-generation?** The browser calls `GET /api/chat/stream?id=...`, and the server replays the active generation from S2 until it ends.

## Run with s2-lite (local)

```bash
# terminal 1: start s2-lite (https://s2.dev/docs/cli)
s2 lite

# terminal 2
export S2_ACCOUNT_ENDPOINT="http://localhost:80"
export S2_BASIN_ENDPOINT="http://localhost:80"
export S2_ACCESS_TOKEN="ignored"

s2 create-basin my-basin --create-stream-on-append

export S2_BASIN="my-basin"
export OPENAI_API_KEY="..."
bun run --tsconfig-override examples/tsconfig.json examples/ai-sdk-resumable-chat/server.ts
```

Open [http://localhost:3457](http://localhost:3457), send a message, hit browser refresh mid-generation. The browser rebuilds the current response from the beginning and follows new text as it arrives.

## Run with S2 Cloud

```bash
export S2_ACCESS_TOKEN="..."
export S2_BASIN="my-basin"   # createStreamOnAppend must be enabled
export OPENAI_API_KEY="..."
bun run --tsconfig-override examples/tsconfig.json examples/ai-sdk-resumable-chat/server.ts
```

## Verify a 10 MiB tool result without a model key

From the repository root, set the S2 credentials and endpoints for a test account or S2 Lite. The test creates and deletes a temporary basin. It uses synthetic AI SDK events and the real `DefaultChatTransport` and UI message reader.

```bash
bun run test packages/resumable-stream/src/tests/aisdk.e2e.test.ts -t "10 MiB"
```

The test disconnects after receiving one 10 MiB tool output, reconnects, checks the reconstructed tool result and subsequent Unicode text, then starts another turn. The browser demo sends only the latest user message so the previous response stays out of the next POST. If you deploy on Vercel, check the [request body limits](https://vercel.com/docs/functions/limitations#request-body-size) for large user uploads.
