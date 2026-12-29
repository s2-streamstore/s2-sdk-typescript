---
"@s2-dev/resumable-stream": patch
---

Run `tailStringRecords`'s reconnect incarnation check even when record 0 was initially unreadable, tag unverified session cursors as `0:<seqNum>` (compatible with already-loaded subscribers, which receive `204` instead of replaying or splicing on reconnect), and emit a terminal `s2-expired` SSE event for Anthropic live tails so subscribers fail closed instead of splicing across recreated streams while preserving verified-incarnation D2 restarts (SPEC A5/I5/D2/D4).
