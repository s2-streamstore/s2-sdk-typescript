---
"@s2-dev/streamstore": patch
---

Fix `TS2320` declaration conflicts on `AcksStream`, `ReadSession`, `ReadBatchSession`, and internal stream types when `ReadableStream` already declares async iteration (TypeScript 6/7 DOM types, TypeScript 5 with `dom.asynciterable`, or `@types/node` without `dom`), so published `.d.ts` files typecheck cleanly with `skipLibCheck: false` across TypeScript 5.0–7.0. Also declare `values()` on `ReadSession` and `ReadBatchSession` when omitted from DOM libs and implement `[Symbol.asyncDispose]()` on fallback stream iterators.
