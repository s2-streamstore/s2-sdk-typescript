---
"@s2-dev/streamstore": patch
---

HTTP/2 connections carry fewer requests each and close when unused.

- A connection carries up to 50 requests at once, down from 100, or fewer when the server allows fewer.
- A connection that has carried no request for 90 seconds is closed.
- A read session that gets `hot_server` no longer sends its retry on the same connection.
