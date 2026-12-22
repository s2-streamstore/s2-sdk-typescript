---
"@s2-dev/streamstore-patterns": patch
---

Fix three stream bugs in the serialization pattern. Writing a message larger than one record to a `SerializingAppendSession` (`write()` or `pipeTo`) no longer fails with a batch size error. Cancelling a `DeserializingReadSession`, or leaving a `for await` over it early, now closes the read session instead of throwing. A `DeserializingReadSession` now reads only as fast as it is consumed.
