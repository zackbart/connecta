---
type: changed
---

An isolate keeps validated catalogs up to 16 MiB, measured by the memory they hold. The old 8 MiB limit was measured inconsistently, and a deployment listing around 1,000 tools passed it and parsed every catalog again on each search.
