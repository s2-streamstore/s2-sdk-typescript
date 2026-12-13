---
"@s2-dev/streamstore": patch
---

Retry HTTP/2 `RST_STREAM` and `GOAWAY` failures on S2S read and append sessions and classify unprocessed streams as side-effect-free:

- Prevent `S2SReadSession` from silently ending as a clean EOF on peer `RST_STREAM` or premature stream close; surface retryable errors so `RetryReadSession` resumes from the last delivered position.
- Classify `ERR_HTTP2_STREAM_ERROR`, `ERR_HTTP2_SESSION_ERROR`, and `ERR_HTTP2_GOAWAY_SESSION` as retryable SDK connection errors, with `hasNoSideEffects() === true` for `NGHTTP2_REFUSED_STREAM` and streams above a peer `GOAWAY` `lastStreamID`.
