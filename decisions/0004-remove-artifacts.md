---
status: accepted
date: 2026-10-08
issues: [709]
supersedes: []
amends: [0001-ethos-verdict-table.md]
---

# Remove built-in artifacts in 0.29

The owner decided to remove built-in artifacts in 0.29.0. Connecta stays focused
on aggregating MCP servers and HTTP APIs; publishing belongs in dedicated
services. This supersedes the artifacts guidance in [0001](./0001-ethos-verdict-table.md).

The removal includes the `connecta/artifacts` subpath, configuration options,
operator pages, agent tools and guide, scheduled refresh, and related evals.
Existing artifact data in KV, D1, SQLite, or R2 is left untouched and ignored.
There is no migration or cleanup job. The 0.29 upgrade removed the artifacts import and both configuration keys, `artifacts` and `artifactOrigin`. Either leftover key failed construction. Dedicated bindings or storage could be dropped separately. See the [0.29 upgrade notes](https://github.com/zackbart/connecta/blob/v0.63.0/CHANGELOG.md#0290--2026-10-08).

INV-1 through INV-13 remain general contracts and retain non-artifact tests.
No invariant is retired or renumbered. See [#709](https://github.com/zackbart/connecta/issues/709).
