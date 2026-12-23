---
"@s2-dev/streamstore": patch
---

Closing a read session that has already been aborted does nothing again, whether by leaving its `for await` loop with `break` or `return`, or by calling `session.cancel()`. Since 0.34.0 it threw `AbortedError`, which could replace the caller's own error in a `finally` block. Reading after an abort still throws.
