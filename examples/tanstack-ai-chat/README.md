# TanStack AI Chat With S2

A TanStack Start chat on TanStack AI's built-in resumable streams, with
`s2Stream` from `@s2-dev/resumable-stream/tanstack-ai` as the durability
adapter.

- `POST /api/chat` runs the model and records the run in S2. A reconnect
  replays the run instead of calling the model again.
- `GET /api/chat` joins a run, for example after a reload.
- `POST /api/chat/cancel` ends a run from any server, which stops the model.

The client uses TanStack's stock `fetchServerSentEvents` connection and
`localStoragePersistence`, so a dropped connection resumes on its own and a
reload restores the chat and any reply still streaming.

## Run

With S2 Lite, started with `s2 lite --port 8080`, create a basin that makes
each run's stream on its first append, then start the app:

```bash
export S2_ACCOUNT_ENDPOINT=http://localhost:8080
export S2_BASIN_ENDPOINT=http://localhost:8080
export S2_ACCESS_TOKEN=ignored
export S2_BASIN=my-basin
s2 create-basin "$S2_BASIN" --create-stream-on-append

bun run example:tanstack-ai-chat
```

Without `OPENAI_API_KEY`, a slow local echo stands in for the model, so you can
try a reconnect, a reload or Stop without a provider.

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_MODEL=gpt-4o-mini

bun run example:tanstack-ai-chat
```

Open [http://127.0.0.1:3458](http://127.0.0.1:3458). While a reply streams,
turn the network off in the browser's dev tools and back on, reload the page,
or press Stop.

## Layout

- [`src/server/chat.ts`](src/server/chat.ts): the three handlers.
- [`src/routes/api.chat.ts`](src/routes/api.chat.ts) and
  [`src/routes/api.chat.cancel.ts`](src/routes/api.chat.cancel.ts): the routes.
- [`src/routes/index.tsx`](src/routes/index.tsx): `useChat` with the stock
  connection.
