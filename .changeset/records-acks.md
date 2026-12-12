---
"@s2-dev/streamstore": minor
---

Appends now fail with `ProtocolError` when the server's acknowledgement does not fit the batch that was sent: a missing position, the wrong number of records, a start that differs from `matchSeqNum`, or a position behind the previous acknowledgement on a session. Before, only the record count and the end sequence number were checked, and a missing `tail` was filled in from `end`.

New exports: `isCommandRecord`, `MIN_RECORD_BYTES`, `MAX_RECORD_BYTES` and `MAX_FENCING_TOKEN_BYTES`.
