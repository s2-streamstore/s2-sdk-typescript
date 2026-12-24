---
"@s2-dev/streamstore": patch
---

Sessions now use `fetch` instead of HTTP/2 by default on Bun before 1.5.0, where a bug in Bun freezes them. Since 0.34.0, a read session there stopped for 20 seconds after about every 10 MiB, and a long append session could stall for 5 seconds and then store some appends twice. Append sessions send one batch at a time over `fetch`, so they are slower: upgrade to Bun 1.5.0 or newer to keep using HTTP/2.
