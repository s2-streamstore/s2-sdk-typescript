# Compatibility tests

These tests check that the SDK works where users run it, not only where its
unit tests run. CI runs all of them against a local s2-lite.

## What runs

- **Runtimes.** The full test suite runs on Node 20, 22 and 24 and on Bun, once
  with every e2e session forced over `fetch` and once over `s2s`
  (`S2_TEST_TRANSPORT`). Unit tests also run on macOS and Windows.
- **Packed package.** `bun run test:compat` packs `@s2-dev/streamstore`,
  installs the tarball into each project under `fixtures/`, and runs it. Most
  fixtures run `smoke.mjs`: append and read text and bytes, an append session
  and a read session, and a server error, over each transport the runtime has.

| Fixture | What it shows |
|---|---|
| `node-esm`, `node-cjs` | `import` and `require` of the built package on Node |
| `bun`, `deno` | The package on Bun and Deno |
| `types` | The published types compile under TypeScript 5.0 and 5.9, with `node16`, `bundler` and `node10` resolution |
| `bundler-esbuild`, `bundler-vite`, `bundler-webpack` | A browser bundle builds with default settings |
| `browser` | The smoke test in Chromium, Firefox and WebKit |
| `workers` | The smoke test in workerd (Cloudflare Workers) |
| `nextjs` | The smoke test in a Next.js Node.js route and an Edge route (Vercel Edge) |

- **Network faults.** `packages/streamstore/src/tests/faults.e2e.test.ts` puts a
  proxy between the SDK and s2-lite that resets, stalls and cuts connections
  and sends HTTP/2 GOAWAY, while a writer and a reader run. It then checks what
  is stored against what was acked and read. Each run uses a new seed; set
  `S2_FAULT_SEED` to repeat one.

## Running locally

```sh
docker run -d -p 8080:80 ghcr.io/s2-streamstore/s2:latest lite
export S2_ACCESS_TOKEN=test S2_ACCOUNT_ENDPOINT=http://localhost:8080 S2_BASIN_ENDPOINT=http://localhost:8080

bun run test:compat                       # every fixture
bun run test:compat node-cjs browser      # some fixtures
S2_LITE=1 S2_TEST_TRANSPORT=fetch bun run test
```

The `browser` fixture needs `bunx playwright@1.56.1 install chromium firefox webkit`,
and the `deno` fixture needs Deno on the `PATH`.

## Known failures

A fixture listed in `KNOWN_FAILURES` in `run.mjs` is expected to fail. The run
fails when such a fixture starts passing, so the entry gets removed.

- **Deno:** every request fails with `Failed to construct 'Request': Argument 2
  'client' must be a Deno.HttpClient`.
- **esbuild for a browser:** the build fails because it cannot resolve
  `node:http2`. Vite and webpack only warn.
- **Next.js Edge route:** every request fails. The SDK calls
  `fetch(request, { redirect: "manual" })` since 0.33.1, and the Edge runtime
  that `next start` and `next dev` run locally then sends a `GET` without the
  request's headers and body. The Node.js route passes. Not checked on Vercel.
- **Bun below 1.4.0:** five tests fail, so the Bun 1.3.10 CI job is allowed to
  fail. Two fail because Bun before 1.4.0 has no
  `WritableStreamDefaultController.signal`: aborting the `writable` of an
  append session or a producer waits for the blocked write instead of ending
  at once. The other three are not diagnosed: canceling an unacked `fetch`
  append, disposing a `fetch` read session while a reader holds it, and
  closing a connection whose keep-alive pings go unanswered.
- **Bun 1.3.10 and 1.3.11, duplicate records:** the fault test fails for
  `fetch` append sessions. With `appendRetryPolicy: "noSideEffects"` a batch
  is stored twice although the SDK saw no error and sent it once, so the
  runtime's `fetch` resent the `POST` after the connection failed. Bun 1.3.14
  and 1.4.0 pass.

## Not covered

- Real Safari. WebKit on Linux stands in for it; Safari needs a macOS runner,
  and s2-lite is only built for Linux in CI.
- E2E tests on macOS and Windows, for the same reason.
- Deployed Cloudflare Workers or Vercel; both runtimes run locally.
