# Compatibility tests

These tests check that the SDK works where users run it, not only where its
unit tests run. CI runs all of them against a local s2-lite.

## What runs

- **Runtimes.** The full test suite runs on Node 20, 22, 24 and 26 and on Bun (latest, and
  the unsupported 1.3.10 with a list of expected failures).
  The session e2e suites run over both `fetch` and `s2s` themselves and create
  their own basin under `S2_LITE`. The e2e tests that leave the transport to
  the SDK run a second time over `fetch` (`S2_TEST_TRANSPORT=fetch`). Unit
  tests also run on macOS and Windows.
- **Packed package.** `bun run test:compat` packs `@s2-dev/streamstore`,
  installs the tarball into each project under `fixtures/`, and runs it. Most
  fixtures run `smoke.mjs`: append and read text and bytes, an append session
  a read session that is canceled while tailing, and a server error. It runs
  over each transport the runtime has, and once more with the choice of
  transport left to the SDK.

| Fixture | What it shows |
|---|---|
| `node-esm`, `node-cjs` | `import` and `require` of the built package on Node |
| `bun` | The package on Bun |
| `types` | The published types compile under TypeScript 5.0, 5.9 and 7.0: the ESM and CommonJS declarations with `node16` resolution, `bundler` resolution without `@types/node`, and `node10` |
| `bundler-esbuild`, `bundler-vite`, `bundler-webpack` | A browser bundle builds with default settings |
| `browser` | The smoke test in Chromium, Firefox and WebKit |
| `workers` | The smoke test in workerd (Cloudflare Workers), without and with `nodejs_compat` |
| `nextjs` | The smoke test in a Next.js Node.js route and an Edge route (Vercel Edge) |

- **Network faults.** `packages/streamstore/src/tests/faults.e2e.test.ts` puts a
  proxy between the SDK and s2-lite that resets, stalls and cuts connections
  and sends HTTP/2 GOAWAY, while a writer and a reader run. It then checks what
  is stored against what was acked, and that the reader saw exactly the stored
  records in order. `S2_FAULT_SEED` fixes which faults are injected and how
  the writer batches, but not their timing, so a failure may need several runs
  with its seed to repeat. Pull requests use a fixed seed; pushes to `main`
  use a new one each run.

## Running locally

```sh
docker run -d -p 8080:80 ghcr.io/s2-streamstore/s2:latest lite
export S2_ACCESS_TOKEN=test S2_ACCOUNT_ENDPOINT=http://localhost:8080 S2_BASIN_ENDPOINT=http://localhost:8080

bun run test:compat                       # every fixture
bun run test:compat node-cjs browser      # some fixtures
S2_LITE=1 bun run test
```

The `browser` fixture needs `bunx playwright@1.56.1 install chromium firefox webkit`.

## Known failures

Each known failure names the output it must produce. The run fails when a
known failure starts passing, so its entry gets removed, and when it fails in
any other way. Fixture installs are never allowed to fail. The entries are in
`KNOWN_FAILURES` in `run.mjs`, `knownFailures` in `fixtures/nextjs/run.mjs`,
`KNOWN_FAILURES` in `fixtures/types/check.mjs`, and `bun-1.3.10-failures.json`
for the Bun 1.3.10 CI job, where the two fault-test entries may also pass because
they depend on timing.

- **esbuild for a browser:** the build fails because it cannot resolve
  `node:http2`. Vite and webpack only warn.
- **Next.js Edge route:** every request fails. The SDK calls
  `fetch(request, { redirect: "manual" })` since 0.33.1, and the Edge runtime
  that `next start` and `next dev` run locally then sends a `GET` without the
  request's headers and body. Not checked on Vercel.
- **Next.js Node.js route, `fetch` transport:** canceling a read session that
  is tailing does not finish within 30 seconds. `s2s`, which the SDK chooses
  there, passes, and so does the same test over `fetch` on plain Node. Not
  diagnosed.
- **TypeScript 7:** with `skipLibCheck` off, the declarations fail with
  `TS2320`: `ReadSession`, `AcksStream` and `TransportReadSession` extend both
  `ReadableStream` and `AsyncIterable`, which TypeScript 7's DOM types make
  incompatible. TypeScript 5.9 passes.
- **TypeScript 5.0 without `@types/node`:** the declarations use
  `AsyncDisposable`, which needs the `esnext.disposable` lib added in
  TypeScript 5.2. This combination is not checked.
- **Bun below 1.4.0:** unsupported; `engines` declares Bun 1.4.0 or newer.
  The Bun 1.3.10 job stays to show what breaks there; several unit tests are
  known failures. Two fail because Bun before 1.4.0 has no
  `WritableStreamDefaultController.signal`: aborting the `writable` of an
  append session or a producer waits for the blocked write instead of ending
  at once. Two (`h2-pool.test.ts`: unanswered keep-alive pings, and the ping
  on a reused connection) fail because Bun's
  `ClientHttp2Session.destroy(error)` closes open streams with
  `rstCode = 0` without emitting `"error"` on them, which also affects `s2s`
  users on Bun 1.3.11 to 1.3.14 (a blackholed read session ends as clean EOF
  instead of retrying). Two (`s2sHttp2ResetGoaway.test.ts`: GOAWAY
  `lastStreamID`) fail because Bun's `ClientHttp2Session` `"goaway"` event
  reports the client's highest stream ID instead of the peer GOAWAY frame's
  `lastStreamID`.
- **Bun below 1.3.14, duplicate appends and repeated reads:** `fetch`
  silently resends requests sent on a reused keep-alive connection when the
  socket drops before the response finishes, even for `POST` (duplicating
  appends under `appendRetryPolicy: "noSideEffects"`) and mid-stream SSE `GET`s
  (replaying records or splicing the retried response into the open
  `ReadableStream`). Fixed in Bun 1.3.14.

## Not covered

- Deno. The SDK dropped Deno support in #409.
- The other packages in this repository (`resumable-stream`, `patterns`) are
  not packed and installed.
- Fixture dependencies are pinned in each `package.json` but have no lockfile.

- Real Safari. WebKit on Linux stands in for it; Safari needs a macOS runner,
  and s2-lite is only built for Linux in CI.
- E2E tests on macOS and Windows, for the same reason.
- Deployed Cloudflare Workers or Vercel; both runtimes run locally.
