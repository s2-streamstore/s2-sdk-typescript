---
"@s2-dev/streamstore": patch
---

Pass `{ signal }` to `submit()` on an append session or producer to cancel a pending submission before acceptance. Pass `{ signal }` to `ticket.ack()` to stop waiting without interrupting the append. You can await the same ticket again.
