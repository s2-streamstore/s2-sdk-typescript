---
"@s2-dev/resumable-stream": patch
---

Return HTTP 200 response headers immediately from `chat.replay()` in `single-use` and `shared` modes when a generation is active, instead of blocking before sending headers until the first data chunk arrives.
