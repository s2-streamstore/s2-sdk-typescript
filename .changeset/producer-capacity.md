---
"@s2-dev/streamstore": minor
---

Open a producer with `await stream.producer(options)`. Producers now count partial batches toward `maxUnackedBytes` and admit waiting records in order. The default for producers and append sessions increases from 3 MiB to 5 MiB. Append sessions still accept `maxInflightBytes` as an alias.

**Breaking:** Producers require room for at least two maximum-sized batches. For a 1 MiB limit, set `maxBatchBytes` to 512 KiB or less. Each producer needs its own append session. Invalid fencing tokens now fail when the batcher is created.
