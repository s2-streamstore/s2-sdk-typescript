---
"@s2-dev/resumable-stream": patch
---

Treat `stream_deletion_pending` (HTTP 409) as a missing stream on read probes (`hasExistingStream`, `resumeExistingStream`, `resumeStream`, `chat.replay`, `readStoredChunks`) instead of throwing while explicit or retention-triggered stream deletion completes.
