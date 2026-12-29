## Initial setup

Get an API key from s2.dev (it's free to get started).

```bash
export S2_ACCESS_TOKEN="MY_TOKEN"
```

Create a basin.

```bash
export S2_BASIN="example-$(xxd -l 4 -p /dev/random)"
echo $S2_BASIN
```

This can be done with the S2 CLI:

```bash
s2 create-basin "${S2_BASIN}" --create-stream-on-append
```

## Running examples

With `S2_BASIN` and `S2_ACCESS_TOKEN` set, try running an example:

```bash
npx tsx producer.ts
```

Some examples require additional variables

### Stream benchmark

Benchmark producer append latency, live end-to-end latency, and catch-up replay throughput using monotonic timing callbacks (`bun run bench` uses Bun's native XXH3; Node.js falls back to SHA-256):

```bash
bun run bench "${S2_BASIN}" -b 8192 -t 1 --warmup 2s -d 10s -w 1s
```

### Storage classes

List locations, their available storage classes, and their defaults:

```bash
bun run list-locations.ts
```

Set `S2_STORAGE_CLASS` to a class available in your location when running
`create-basin.ts`. Leave it unset to use the location's default.

### TanStack AI

A TanStack Start chat on TanStack AI's built-in resumable streams, with `s2Stream` as the durability adapter: one S2 stream per run, resumed after a drop or a reload, and cancellable from any server. Uses a local echo by default. Set `OPENAI_API_KEY` to use a real model.

```bash
bun run example:tanstack-ai-chat

# Optional real model mode:
export OPENAI_API_KEY="sk-..."
bun run example:tanstack-ai-chat
```

Open [http://127.0.0.1:3458](http://127.0.0.1:3458). See [tanstack-ai-chat/README.md](tanstack-ai-chat/README.md) for the route layout.

### AI SDK examples

These require model provider API keys.

#### Agent session

An example agent session involving inference and tool use, where all results are stored on a per-session stream in real time.

The stream can be followed (by a dashboard or CLI, where the stream is consumed live), or audited later.

```bash
export OPENAI_API_KEY="sk-proj-XXXXX"
npx tsx ai-sdk-agent-session.ts
```

#### Chat persistence

A multi-turn chatbot where the full conversation is persisted on an S2 stream. On restart, the conversation history is replayed from the stream so the model retains full context.

```bash
export OPENAI_API_KEY="sk-proj-XXXXX"
npx tsx ai-sdk-chat-persistence.ts
```

#### Resumable chat

A browser chat demo with two S2 layers: one transcript stream for completed messages, and one token stream for the currently streaming assistant response. Refreshing mid-generation resumes the active turn, and refreshing after completion reloads prior chat history.

```bash
export OPENAI_API_KEY="sk-proj-XXXXX"
bun run ai-sdk-resumable-chat/server.ts
```

#### Dinner party

A multi-agent conversation where N guests (each an LLM with a distinct persona) sit around a table and discuss a topic. Each guest has their own S2 stream for working memory, and they communicate through a shared bus stream. The conversation is fully resumable.

```bash
export OPENAI_API_KEY="sk-proj-XXXXX"
npx tsx ai-sdk-dinner-party.ts "What is the meaning of life?"
```
