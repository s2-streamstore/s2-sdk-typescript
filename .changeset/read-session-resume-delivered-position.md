---
"@s2-dev/streamstore": patch
---

Track `ReadSession` resume position and observed tail per delivered record instead of eagerly advancing them when batches are buffered in the background. `nextReadPosition()` now always reflects the next undelivered record, and reconnects on both `fetch` and `s2s` transports resume strictly after the last delivered record without skipping or duplicating buffered data.
