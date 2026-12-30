---
"@s2-dev/streamstore": minor
---

Add gateway ergonomics options to `@s2-dev/streamstore`:

- `userAgentSuffix` on `S2ClientOptions` and `.withUserAgentSuffix(suffix | null)` on `S2`, `S2Basin`, and `S2Stream` to append a validated printable ASCII suffix to the default `User-Agent` header across `fetch`, compressed Node HTTP/1.1, and `s2s` HTTP/2 transports.
- `ServerError.requestId` parsed from trimmed non-empty `x-request-id` response headers and preserved across all `ServerError` subclasses (`SeqNumMismatchError`, `FencingTokenMismatchError`, `ReadUnwrittenError`), error context attachment, fallback responses, `s2s` HTTP/2 errors, and SSE terminal errors.
- `onResponse` on `S2ClientOptions` and `.withOnResponse(callback | null)` on `S2`, `S2Basin`, and `S2Stream` (`ResponseEvent`, `ResponseCallback`) to observe HTTP response metadata synchronously once headers arrive across unary calls, retries, and sessions.
- `maxResponseBytes` on `S2ClientOptions` (up to `MAX_RESPONSE_BYTES` = 8 MiB) with `ResponseTooLargeError` (`extends ProtocolError`, `name === "ProtocolError"`) to bound buffered unary responses and session opening error bodies without capping streaming read sessions.
- Validate `options.forceTransport` on `basin.stream()` (and `new S2Basin()`) against `"fetch" | "s2s"`, throwing `ValidationError` on invalid values.
