---
"@s2-dev/streamstore": minor
---

**Breaking:** Remove the internal `@hey-api/openapi-ts` `Client` type from the package root exports and public TypeScript declarations, make `.client` private on `S2AccessTokens`, `S2Metrics`, and `S2NetworkPolicies` (matching `S2Basins`, `S2Streams`, `S2Locations`, `S2Basin`, `S2Stream`, and `S2`), and make the constructors of `S2AccessTokens`, `S2Basins`, `S2Locations`, `S2Metrics`, `S2NetworkPolicies`, `S2Streams`, and `S2Stream` private (obtain instances from `S2` and `S2Basin`).

Regenerate the internal OpenAPI client with `@hey-api/openapi-ts@0.99.0`, updating `generated/core/params.gen.ts` for CVE-2026-48819 (`GHSA-hhx9-57xq-r5rw`; `@s2-dev/streamstore` never calls `buildClientParams`, so earlier releases were not affected). Pre-request `TypeError`s on unary calls (such as invalid headers or a foreign `AbortSignal`) now fail fast as non-retryable `ProtocolError` instead of retrying as `ConnectionLostError`.
