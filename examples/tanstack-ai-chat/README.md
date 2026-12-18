# TanStack AI Chat With S2

A TanStack Start chat on TanStack AI's built-in resumable streams, with
`s2Stream` from `@s2-dev/resumable-stream/tanstack-ai` as the durability
adapter.

- `POST /api/chat` runs the model, records the run in S2 and lists it on its
  thread. A reconnect replays the run instead of calling the model again.
- `GET /api/chat` joins a run.
- `GET /api/chat/thread` follows the whole thread live (`s2Thread`).
- `POST /api/chat/cancel` ends a run from any server, which stops the model.

The page uses `threadConnection` with `useChat({ live: true })`. Opening the
chat's URL in any tab or browser rebuilds the conversation from S2 and follows
it live: a prompt sent in one tab streams its reply in all of them.

## Run

With S2 Lite:

```bash
export S2_ACCOUNT_ENDPOINT=http://localhost:8080
export S2_BASIN_ENDPOINT=http://localhost:8080
export S2_ACCESS_TOKEN=ignored
export S2_BASIN=my-basin

bun run example:tanstack-ai-chat
```

Without `OPENAI_API_KEY`, a slow local echo stands in for the model, so you can
try a reconnect, a reload or Stop without a provider.

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_MODEL=gpt-4o-mini

bun run example:tanstack-ai-chat
```

Open [http://127.0.0.1:3458](http://127.0.0.1:3458), then open the same URL in
a second tab. While a reply streams, turn the network off in the browser's dev
tools and back on, reload a tab, or press Stop.

## Layout

- [`src/server/chat.ts`](src/server/chat.ts): the handlers.
- [`src/routes/api.chat.ts`](src/routes/api.chat.ts),
  [`src/routes/api.chat.thread.ts`](src/routes/api.chat.thread.ts) and
  [`src/routes/api.chat.cancel.ts`](src/routes/api.chat.cancel.ts): the routes.
- [`src/routes/index.tsx`](src/routes/index.tsx): `useChat` with
  `threadConnection`.
