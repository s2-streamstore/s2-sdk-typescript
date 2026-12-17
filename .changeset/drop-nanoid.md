---
"@s2-dev/streamstore-patterns": patch
---

Drop the `nanoid` dependency. `SerializingAppendSession` now generates its writer ID with `crypto.getRandomValues`, keeping the same 12-character length and entropy.
