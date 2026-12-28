---
type: changed
---

The first unscoped search on an isolate that holds no catalogs uses between a third and a half of the CPU it did when its connectors hold credentials. Each stored catalog was scanned for credentials five times or more before it could be listed; its text is now scanned about once however many connectors a search covers, and connectors that list the same tools for one owner share that scan. Searches whose scanning ran past the discovery budget, and so reported stored catalogs as `not_asked` or `timeout`, or listed them from `staleListings`, now list them. The vault credentials and OAuth grants a search reads at the same moment take one storage read instead of one each. A tool that lists `icons` or `execution` keeps the output schema learned from its calls after its catalog is read back from storage. What is redacted does not change.
