---
"@s2-dev/streamstore": patch
---

Report Bun's `ConnectionRefused` fetch error as `ConnectError` so a refused connection can be retried under `noSideEffects`.
