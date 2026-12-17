---
"@s2-dev/resumable-stream": patch
---

Combine the fence claim and older-generation trim in `claimSharedGeneration` into a single atomic append so a failed trim cannot leave the stream fenced without an active writer, and eliminate an extra round-trip per shared-mode turn.
