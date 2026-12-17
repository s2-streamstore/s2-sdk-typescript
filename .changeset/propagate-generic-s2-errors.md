---
"@s2-dev/resumable-stream": major
---

**Breaking:** Propagate S2 errors (such as authentication, missing basin, network, and 5xx errors) from `createNewResumableStream`, `resumableStream`, and `resumeStream` instead of logging them and returning `null`. `null` is now reserved for expected stream-state outcomes (already exists, already completed, or stream not found), matching `hasExistingStream`, `resumeExistingStream`, and the chat adapters. The AI SDK does not await `consumeSseStream`, so catch errors from `createNewResumableStream` there to avoid an unhandled rejection.
