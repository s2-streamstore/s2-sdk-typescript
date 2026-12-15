---
"@s2-dev/streamstore": patch
---

Export `isCommandRecord`, `MIN_RECORD_BYTES`, and `MAX_FENCING_TOKEN_BYTES`. Allow `meteredBytes` to measure an append batch. Keep server error details out of debug logs and response excerpts out of JSON parse errors. Redact access tokens when printing or serializing the settings returned by `S2Environment.parse()`.
