---
"@s2-dev/streamstore": patch
---

Reduce append and request overhead. `AppendInput.create()` no longer copies records built by `AppendRecord` factories a second time; `append()` and `submit()` still snapshot the batch they are passed. Request timeout errors are created only when an attempt times out, and the protobuf codec is imported once.
