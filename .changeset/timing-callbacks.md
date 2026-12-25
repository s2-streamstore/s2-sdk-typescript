---
"@s2-dev/streamstore": patch
---

Add opt-in monotonic timing callbacks (`TimingConfig` with `onAppend` and `onRead`, configurable on `S2`, `S2Basin`, and `S2Stream` via `timing` options or `.withTiming()`), avoiding timing clock reads when unset or suppressed via `null`.

`onRead.meteredBytes` counts the original body and header bytes even when reading binary data as strings.
