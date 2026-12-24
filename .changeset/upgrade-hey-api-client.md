---
"@s2-dev/streamstore": patch
---

Regenerate the OpenAPI client with `@hey-api/openapi-ts@0.99.0`, patching CVE-2026-48819 (`GHSA-hhx9-57xq-r5rw`) in the generated `buildClientParams` helper and updating the internal client wrapper to preserve direct error propagation.
