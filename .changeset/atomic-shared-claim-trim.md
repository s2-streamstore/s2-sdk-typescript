---
"@s2-dev/resumable-stream": patch
---

In `shared` chats, a claim and the trim of older generations are one atomic append, so a failed trim can't leave the stream fenced without a writer, and each turn saves a round trip.
