---
type: fixed
---

A download refused because other downloads are using the memory now answers with `Retry-After` and no longer uses up one of its link's five starts. A client that disconnects before the response starts is recorded as `cancelled`, not `unavailable`.
