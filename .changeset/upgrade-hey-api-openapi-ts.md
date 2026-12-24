---
"@s2-dev/streamstore": minor
---

**Breaking:** Remove the internal `@hey-api/openapi-ts` `Client` type from the package root exports and make `.client` private on `S2AccessTokens`, `S2Metrics`, and `S2NetworkPolicies` (matching `S2Basins`, `S2Streams`, `S2Locations`, `S2Basin`, `S2Stream`, and `S2`). Resource helper constructors are now marked `@internal`; obtain them from `S2` and `S2Basin`.

Regenerate the internal OpenAPI client with `@hey-api/openapi-ts@0.99.0`, patching CVE-2026-48819 (`GHSA-hhx9-57xq-r5rw`) in `generated/core/params.gen.ts`.
