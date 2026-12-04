---
type: fixed
---

A JSON-RPC response keeps the `id` its request supplied when that id matches a sent credential or private argument, so clients can still correlate the reply; `id` fields inside results and errors are still redacted.
