---
"@s2-dev/streamstore-patterns": patch
---

Overlapping `SerializingAppendSession.submit()` calls no longer interleave their chunks, which made readers drop messages.
