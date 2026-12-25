---
"@s2-dev/streamstore": patch
---

Keep packing a `Producer`'s partial batch while a single-flight transport (`fetch`) has an earlier batch pending, rather than sealing small batches on `lingerMillis` while blocked, and dispatch the expired partial batch as soon as earlier batches are acknowledged.
