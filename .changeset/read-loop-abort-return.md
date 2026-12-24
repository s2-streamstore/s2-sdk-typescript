---
"@s2-dev/streamstore": patch
---

Closing a read session that has already failed or been aborted now succeeds, whether by leaving its `for await` loop with `break` or `return`, or by calling `cancel()` on the session or its reader. Since 0.34.0 this threw `AbortedError` after an abort, which could replace the caller's own error in a `finally` block. Reading still reports the failure.

In browsers without native stream iteration, calling `next()` or `return()` on a session iterator that has already finished no longer throws.
