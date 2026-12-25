---
"@s2-dev/streamstore": patch
---

Add opt-in monotonic timing callbacks (`TimingConfig` with `onAppend` and `onRead`, configurable on `S2`, `S2Basin`, and `S2Stream` via `timing` options or `.withTiming()`) implementing SDK rules A10 and R11, avoiding timing clock reads and event allocations when unset or suppressed via `null`.
