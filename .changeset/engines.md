---
"@s2-dev/streamstore": minor
---

**Breaking:** declare Node.js 20 and Bun 1.4.0 as the oldest supported versions in `engines`. Installing on an older Node.js now warns, and fails when the package manager enforces engines (`engine-strict`). Bun does not check `engines`, so the SDK still installs on an older Bun, where `fetch` can resend a request after a dropped connection and store an append twice.
