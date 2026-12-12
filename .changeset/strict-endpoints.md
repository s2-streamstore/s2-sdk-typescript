---
"@s2-dev/streamstore": minor
---

**Breaking:** custom endpoints are now strict. `account` and `basin` must be given together and use the same scheme. An endpoint with a path, query string, fragment, user info, port `0`, or an invalid host fails with `ValidationError` when the client is constructed. The `s2-basin` header is sent only when the basin endpoint has no `{basin}.` prefix.

`S2.fromEnv()` creates a client from `S2_ACCESS_TOKEN`, `S2_ACCOUNT_ENDPOINT` and `S2_BASIN_ENDPOINT`.

`EncryptionKey.from()` no longer rejects keys longer than 32 bytes; the server checks the length, since it depends on the stream's cipher.
