---
type: added
---

A pool's `readOnly` accepts a non-empty list of connector ids as well as a boolean. The pool is then writable except on the listed connectors, where reads run and every write outside the pool's `writes` is listed with `callable: false`, left out of native tool lists and refused with `read_only_endpoint` before validation or dispatch. `describeConfig()` and the operator contract report the list as `readOnlyConnectors` on each pool, and endpoint facts mark a listed connector `readOnly: true`. See [writable and read-only endpoints](./documentation/auth.md#writable-and-read-only-endpoints). Endpoint facts also mark a connector that is read-only itself, so existing deployments gain `readOnly: true` on those entries.
