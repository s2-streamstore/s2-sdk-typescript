---
"@s2-dev/streamstore": patch
---

Add client ergonomics improvements:

- Add `S2Endpoints.single(endpoint)` to configure one direct endpoint for both account and basin requests (sending `s2-basin`, useful for single-host deployments such as `s2-lite`).
- Report a clearer `ValidationError` when an endpoint includes a path (explaining to pass the origin only because the SDK adds `/v1`), without echoing the input.
- Implement `Disposable` (`[Symbol.dispose]()`) on `S2`, delegating to `close()` so short-lived clients can use `using`.
