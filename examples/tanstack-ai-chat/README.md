# TanStack AI chat on S2

A TanStack Start chat whose replies survive a dropped connection, a reload,
and a Stop from any server. It runs on TanStack AI's built-in resumable
streams, with `s2Stream` from `@s2-dev/resumable-stream/tanstack-ai` as the
durability adapter.

## Run

With S2 Lite, started with `s2 lite --port 8080`:

```bash
export S2_ACCOUNT_ENDPOINT=http://localhost:8080
export S2_BASIN_ENDPOINT=http://localhost:8080
export S2_ACCESS_TOKEN=ignored
export S2_BASIN=my-basin
s2 create-basin "$S2_BASIN" --create-stream-on-append

bun run example:tanstack-ai-chat
```

Open [http://127.0.0.1:3458](http://127.0.0.1:3458). Without
`OPENAI_API_KEY`, a slow local echo stands in for the model. To use a model:

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_MODEL=gpt-4o-mini

bun run example:tanstack-ai-chat
```

## Try it

While a reply streams:

- Turn the network off in the browser's dev tools, then on again. The reply
  resumes where it stopped.
- Reload the page. The chat and the reply in progress come back.
- Press Stop. The model stops, on whichever server runs it.

## Files

| File | What it does |
| --- | --- |
| [`src/server/chat.ts`](src/server/chat.ts) | The handlers. `POST /api/chat` runs the model and records the run; a reconnect replays it instead. `GET /api/chat` joins a run. `POST /api/chat/cancel` stops one. |
| [`src/routes/api.chat.ts`](src/routes/api.chat.ts), [`src/routes/api.chat.cancel.ts`](src/routes/api.chat.cancel.ts) | The routes. |
| [`src/routes/index.tsx`](src/routes/index.tsx) | `useChat` with TanStack's stock `fetchServerSentEvents` and `localStoragePersistence`. |
