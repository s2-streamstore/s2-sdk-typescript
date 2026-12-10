---
"@s2-dev/streamstore": minor
---

Responses can hold kinds and enum values added after this SDK version.

- **Breaking:** `RetentionPolicy`, `Metric`, `ResourceSet`, `PrivateNet`, `PrivateNetPolicy` and `PublicNetPolicy` have a new `{ unknown: string }` branch, which names a kind this SDK version does not know. Narrow with `in` before reading a branch, e.g. `"aws" in location.privateNet`. `PrivateNet.aws` is no longer optional.
- Enum values returned by the server (timestamping mode, metric unit and interval, token operations, stream cipher) are typed as the known values or any other string.
- Passing a `{ unknown }` value back to the SDK fails with `ValidationError` before a request is sent.
