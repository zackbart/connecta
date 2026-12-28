---
type: changed
---

An unscoped search on an isolate that holds no catalogs now ranks from a small search record stored beside each catalog, and reads schemas only for the tools it returns. On a test deployment with 35 connectors and 7 MB of catalogs, that first search takes about a third of the CPU and wall time it did. Results, ranking, classification and redaction do not change. Records are written after the first search that reads a catalog whole, so the first search after an upgrade or a catalog change is as slow as before. Nothing needs migrating: an earlier version ignores the records, and they expire after 48 hours.
