---
"@s2-dev/resumable-stream": patch
---

Defer opening the live S2 read session until first pull in `resumeStream`, `resumeExistingStream`, and `resumableStream` rejoin (SPEC R10), so discarding an unread stream leaks no open session or handle (a generation that expires between probe and first pull fails with `StreamExpiredError` on first pull). Fix first-pull error classification in `openGenerationSession` so non-missing S2 errors propagate instead of turning into `StreamExpiredError`, and add a best-effort `FinalizationRegistry` backstop for idle streams abandoned between pulls without `cancel()`.
