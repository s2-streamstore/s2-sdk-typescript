---
"@s2-dev/streamstore": patch
---

Reject unrecognized keys, non-config built-in objects, invalid field types, and `null` for `createStreamOnAppend`/`createStreamOnRead` on create/ensure across stream and basin management configs (`streams.create`/`ensure`/`reconfigure`, `basins.create`/`ensure`/`reconfigure`) with `ValidationError`, validate decoded config responses while omitting unknown server fields so `getConfig()` output round-trips cleanly, and enforce compile-time exhaustiveness between OpenAPI and SDK config codecs.
