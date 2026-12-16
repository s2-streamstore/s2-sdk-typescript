---
"@s2-dev/streamstore": patch
---

Honor the connection timeout through TLS for compressed requests on Node.js. Appends can safely retry failed handshakes.

Reject empty and dot-segment network policy IDs, prevent deriving handles from closed streams, and include the basin and stream in producer setup errors.
