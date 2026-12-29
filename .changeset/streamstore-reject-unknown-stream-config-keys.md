---
"@s2-dev/streamstore": patch
---

Reject unrecognized keys in `streamConfig` (including nested `deleteOnEmpty` and `timestamping` objects) eagerly with `ValidationError` during handle construction instead of silently dropping them when encoding the `s2-stream-config` header, and omit unknown server fields when decoding `StreamConfig` responses so `getConfig()` output continues to round-trip safely.
