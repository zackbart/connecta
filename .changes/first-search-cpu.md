---
type: changed
---

The first unscoped search on an isolate that holds no catalogs uses about a third of the CPU it did when its connectors hold credentials. Every stored catalog was scanned for credentials five times before it could be listed; its text is now scanned about once, and connectors that list the same tools for one owner share that scan. Searches that spent long enough scanning to report stored catalogs as `not_asked` or `timeout` now list them. What is redacted does not change.
