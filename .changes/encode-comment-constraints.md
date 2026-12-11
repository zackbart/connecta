---
type: changed
breaking: true
---

`ConnectorCallError`'s options type requires `retryable: false` whenever `writeOutcome` is `"unknown"`, so TypeScript callers can no longer mark a write with an unknown outcome as retryable. A call that passes `writeOutcome: "unknown"` without `retryable: false`, or with `retryable: true`, stops compiling; pass `{ retryable: false, writeOutcome: "unknown" }`.
