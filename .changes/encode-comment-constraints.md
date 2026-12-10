---
type: changed
---

`ConnectorCallError`'s options type requires `retryable: false` whenever `writeOutcome` is `"unknown"`, so TypeScript callers can no longer mark a write with an unknown outcome as retryable.
