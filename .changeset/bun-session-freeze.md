---
"@s2-dev/streamstore": patch
---

Fix HTTP/2 freezes on Bun before 1.5.0. Since 0.34.0, a read session there stopped for 20 seconds after about every 10 MiB, and a long append session could stall for 5 seconds and then store some appends twice. Unary calls could also time out when a response was larger than a configured `http2.initialStreamWindowSize`. On those Bun versions, each session now uses its own connection.
