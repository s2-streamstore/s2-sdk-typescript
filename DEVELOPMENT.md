# Development

Internal notes for maintainers.

## Development setup

Install the pre-commit hook to automatically format staged files before each commit:

```sh
ln -sf "$(pwd)/scripts/pre-commit" .git/hooks/pre-commit
```

This runs `biome check --write` on staged files. If biome finds issues it cannot fix, the commit will be blocked.

## Benchmarking a stream

Set `S2_ACCESS_TOKEN` and choose an existing basin. For local
`s2 lite --port 8080`, use a dummy token and set both `S2_ACCOUNT_ENDPOINT`
and `S2_BASIN_ENDPOINT` to `http://127.0.0.1:8080`.

```sh
bun run bench my-basin -b 8192 -t 1 --warmup 2s -d 10s -w 1s
bun run bench --help
```

`bun run bench` runs directly against workspace TypeScript source (via
`examples/tsconfig.json`). You can also run the script under Node.js (using
`npx tsx examples/bench.ts ...` after building `@s2-dev/streamstore`).

Like `s2 bench`, this creates a temporary stream, verifies a live read and
a catch-up read against a rolling hash, then deletes the stream. Throughput
includes warmup and drain. Latencies count each record submitted after warmup
and are meaningful below saturation (like `s2 bench`, submission-based timing
does not include pre-submit schedule lag under overload). Total starts at
producer submission and wire starts at the winning send. Both end at ack
validation or live read delivery. TypeScript submission includes capacity
wait, which the Rust CLI excludes by reserving first.

## Maintaining documentation snippets

- Run `bun run snippets` whenever you touch `README.md` or the snippet source files under `examples/`.
- `bun run check:snippets` (also part of `bun run check`) type-checks every example so regressions are caught in CI.
- Snippet blocks in markdown are delimited by `<!-- snippet:start NAME -->` / `<!-- snippet:end NAME -->`; never edit the generated code directly – update the matching file in `examples/` instead.
- To keep snippets small, add region markers to example files: `snippet-region REGION start` / `snippet-region REGION end`.
