---
"@s2-dev/streamstore": minor
---

Use `S2.fromEnv()` to create a client from `S2_ACCESS_TOKEN` and optional endpoint settings.

**Breaking:** Invalid client settings now throw `ValidationError` at construction. Set both endpoints together with the same scheme and no path. A trailing slash keeps `/v1`. Only a basin endpoint can start with `{basin}.`, and only direct endpoints receive the `s2-basin` header.
