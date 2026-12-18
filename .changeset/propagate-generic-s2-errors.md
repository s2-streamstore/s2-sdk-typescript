---
"@s2-dev/resumable-stream": minor
---

Fix: `resumableStream` and `resumeStream` now reject on S2 errors (such as authentication, missing basin, network, and 5xx errors) instead of logging them and returning `null`, so a route no longer answers an outage with HTTP 204. `null` from these methods now means only an expected stream state (already completed, or stream not found), matching `hasExistingStream`, `resumeExistingStream`, and the chat adapters. `createNewResumableStream` still returns `null` on S2 errors, because the AI SDK does not await `consumeSseStream`; it now reports them to `onPersistError` (default `console.error`).
