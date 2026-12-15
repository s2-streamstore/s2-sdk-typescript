---
"@s2-dev/streamstore": minor
---

**Breaking:** Handle new server variants with `{ unknown: "original_tag" }` when reading metrics, retention policies, network settings, and token scopes. Update exhaustive checks to handle this case. Sending an unknown variant throws `ValidationError` before the request. New string values pass through unchanged.
