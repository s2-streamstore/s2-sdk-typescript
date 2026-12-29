---
"@s2-dev/streamstore": patch
---

Switch string-only unary and `fetch` session appends to `application/protobuf` when JSON escaping would expand the serialized request body past S2's 2 MiB HTTP body limit, avoiding non-retryable 413 failures on escape-heavy batches.
