---
"@s2-dev/streamstore": minor
---

Deletes succeed when the resource is already gone, and listing checks each page.

- **Breaking:** `basins.delete()`, `streams.delete()`, `accessTokens.revoke()` and `networkPolicies.delete()` now resolve when the server reports that the resource does not exist, instead of failing with a `404` `ServerError`.
- `list()` and `listAll()` fail with `ProtocolError` on an empty page that reports more pages. `listAll()` also fails when a page does not move past the previous one, instead of looping.
- `listAll()` accepts `startAfter` on every resource.
