---
"@s2-dev/streamstore": patch
---

Add `withAccessToken()` on `S2`, `S2Basin`, and `S2Stream`, plus an optional `accessToken` option on `s2.basin()` and `basin.stream()`, to derive handles with a different access token while sharing the parent client's connection pool and `close()` lifecycle.
