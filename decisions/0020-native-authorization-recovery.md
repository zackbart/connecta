---
status: accepted
date: 2026-11-02
issues: [1219]
amends: [0015-native-tools-and-agent-identity.md]
supersedes: []
---

# Native authorization recovery

Supersedes decision 0015's exclusion of `authorize_connector` from native pools.

A failed catalog removes all of a connector's native tools. Without code an
agent cannot reach an auth error, so an error-only handoff leaves no recovery
path (#1219).

Always list the existing `authorize_connector` on native pools, including those
with code. Its description names the request's granted connectors independently
of catalog health. Endpoint instructions explain recovery for hosts such as Eve
that retrieve instructions separately. Reuse the existing typed handoff and
scope enforcement. This change left the then-six-tool meta surface intact. [ADR 0022](./0022-read-program-route.md) records the later read-program route.

An always-present tool survives a host's cached list (300-second healthy-list hint); adding it
only on catalog failure would strand a host holding an earlier healthy list.
Putting handoffs in `skills` would turn discovery into authorization, violating
INV-10. Listing unavailable connectors through `skills` without handoffs could
remain pure, but would add a status schema and catalog lookup before the same
explicit authorization call. The granted roster avoids that extra discovery
state and works even from a cached healthy list. A typed tool result alone cannot help when no callable tool survives;
the existing authorization result already supplies that type. No new discovery
API or catalog probe is needed. The roster names granted connectors, not auth
state; calling the explicit tool establishes the recovery available for one.

Listing remains side-effect free, connectors without a usable catalog remain omitted whole, and
arguments cannot grant connectors or change credential ownership. [#1322](https://github.com/zackbart/connecta/pull/1322) added a last-complete-catalog fallback for eligible transient failures. A degraded listing has a 60-second hint. See [Native tool surface](../documentation/meta-tools.md#native-tool-surface). After operator
repair the host must refresh its list before calling newly available tools. Codex
and Claude Code kept their first list in real-agent runs, so without code the
conversation could not finish until the host reconnected. A program on a pool with
code could call the repaired tools by address without one.
Existing native call and program error handoffs are unchanged.
