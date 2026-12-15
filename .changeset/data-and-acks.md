---
"@s2-dev/streamstore": minor
"@s2-dev/resumable-stream": patch
---

Check append acknowledgements against the batch and the previous acknowledgement. Inconsistent positions fail the call or session with `ProtocolError` and leave the last valid acknowledgement intact.

Fix requests in Next.js Edge routes and allow fetch read sessions to be cancelled in Next.js.

**Breaking:** Record, position, and read timestamps now use integer milliseconds. Replace `new Date()` with `Date.now()` for these inputs and remove `.getTime()` from these outputs. Use a `Date` for token expiry and a `Date` or integer Unix seconds for metrics. Invalid numbers now raise `ValidationError` instead of being rounded or clamped. Omit read count and byte limits for an unbounded read.
