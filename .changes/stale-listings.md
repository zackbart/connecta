---
type: changed
breaking: true
---

`search_tools` and `connecta.search` name the connectors an unscoped search did not ask, but listed from their last complete catalog, once in a new optional top-level `staleListings: { message, connectors }`. They no longer add a `catalogErrors` entry with `code: "not_asked"` and `stale: true` each, so a program that stops on `catalogErrors.length` no longer stops for a routine expired catalog, and 25 such connectors cost under 1 KB instead of about 8 KB. `ageMs` and `retryAfterMs` are not reported for them. Code that read those entries reads `staleListings.connectors` instead; a tool's connector id is the part of its `address` before the first dot. A connector that was asked and did not answer, or was skipped after a failure, keeps its `catalogErrors` entry with `stale: true`, and one with no tools to list keeps a full `not_asked` entry, without `stale` when its saved catalog is empty. Native `tools/list` is unchanged. See [stale listings](documentation/meta-tools.md#stale-listings).
