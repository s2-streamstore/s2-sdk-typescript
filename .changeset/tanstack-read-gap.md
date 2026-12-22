---
"@s2-dev/resumable-stream": patch
---

TanStack AI: reading a run whose earlier records were removed by retention or a trim now fails as an unknown or expired run, instead of replaying only the records that are left.
