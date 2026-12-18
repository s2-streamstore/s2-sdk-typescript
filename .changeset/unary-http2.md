---
"@s2-dev/streamstore": patch
---

On Node.js and Bun 1.3.11+, send unary calls to HTTPS endpoints over the client's HTTP/2 connections, shared with sessions, instead of opening an HTTP/1.1 connection per concurrent request through fetch. The SDK uses fetch when a server does not offer HTTP/2 or `globalThis.fetch` has been replaced. Add a client-level `forceTransport` option (`"fetch"` or `"s2s"`) that applies to unary calls and sessions.
