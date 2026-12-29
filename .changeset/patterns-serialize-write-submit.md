---
"@s2-dev/streamstore-patterns": patch
---

Serialize `SerializingAppendSession` stream writes against `submit()` to prevent frame interleaving, while preserving synchronous `submit()` payload snapshotting and ordering.
