---
"@s2-dev/streamstore": patch
---

Fix TypeScript 7 declaration conflicts (`TS2320`) on `AcksStream`, `ReadSession`, `ReadBatchSession`, and internal stream types so the published `.d.ts` files typecheck with `skipLibCheck: false` across TypeScript 5.0, 5.9, and 7.0.
