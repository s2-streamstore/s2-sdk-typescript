---
"@s2-dev/streamstore": minor
"@s2-dev/resumable-stream": minor
---

**Breaking:** Create a producer with `await stream.producer(options)` and import `Producer` as a type. The producer owns its append session. Its batcher, reader, writer, pump, and underlying session are private. Use `producer.readable` and `producer.writable` for Web Streams.

Rename `lingerDurationMillis` to `lingerMillis` on producers and batchers. Append sessions now use only `maxUnackedBytes` for backpressure. Remove `maxInflightBatches` and choose a byte limit if the 5 MiB default is unsuitable.

Upgrade both packages together. `@s2-dev/resumable-stream` requires `@s2-dev/streamstore` 0.36.0 or later. Its own `lingerDuration` option is unchanged.
