---
"@s2-dev/streamstore": patch
---

Fix reads, retries and producer close, and recognize new error codes:

- HTTP/2 reads no longer end as if complete when the connection is lost after a `GOAWAY`.
- A unary call that times out over HTTP/2 retries on a new connection.
- A blocked event loop no longer times out an append whose acknowledgement has already arrived.
- An established connection lost with `EHOSTUNREACH` or `ENETUNREACH` is no longer reported as having no side effects.
- `Producer.close()` writes submissions that already had capacity instead of rejecting them.
- `knownCode()` recognizes `basin_export_conflict`, `basin_import_pending` and `export_not_found`.
