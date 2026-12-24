---
"@s2-dev/streamstore-patterns": patch
---

Leaving a `DeserializingReadSession` loop early no longer throws when the read session has failed or been aborted in the meantime. Reading still reports the failure.
