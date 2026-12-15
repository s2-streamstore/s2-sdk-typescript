---
"@s2-dev/streamstore": minor
---

**Breaking:** Deleting a missing basin, stream, or network policy and revoking a missing access token now succeed when the service reports that exact resource as missing. Other errors still propagate.

All four `listAll` methods accept `startAfter`. Lists reject empty pages that claim more results. Iteration rejects a repeated or decreasing cursor before yielding the page. This also applies to the exported `paginate` helper.

Management requests send `s2-attempt` on each try. Stream and basin reconfiguration accept `deleteOnEmpty.minAgeSecs: null` to restore the default.

Use the exported `StreamReconfiguration` type for changes to a stream or a basin’s default stream configuration.
