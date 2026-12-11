---
type: fixed
---

Once a call or search in a request has listed a connector's catalog, every later unscoped search and native `tools/list` in that request lists that same catalog, as a scoped search does, without reading the stored or stale copy. A `connecta.describe` entry whose catalog lookup failed carries Connecta's own fixed text for the failure's code in `error` and `errorDetails.message`, the same text search uses, never the connector's error text; a describe probe's own timeout still names the describe route. When an unscoped search skips a connector because of a recorded failure that carried the downstream's wait (`Retry-After`), its `catalogErrors` entry says to wait the rest of that wait, at most 60 seconds, whether or not the connector's last complete catalog is listed; a health record written without that wait reads as before.
