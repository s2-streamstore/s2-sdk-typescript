---
"@s2-dev/resumable-stream": patch
---

Close the owned `S2` client created by `createResumableStream` once persistence finishes even when the returned lazy `ReadableStream` is discarded, opening a reader-scoped client lazily only if the returned stream is consumed.
