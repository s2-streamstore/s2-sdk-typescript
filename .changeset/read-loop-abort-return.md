---
"@s2-dev/streamstore": patch
---

Leaving a `for await` loop over a read session with `break` or `return` right after aborting its `signal` ends it quietly again. Since 0.34.0 it threw `AbortedError`. A loop that keeps reading after the abort still throws.
