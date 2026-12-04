---
status: accepted
date: 2026-11-04
issues: [703]
supersedes: []
---

# A read-only program route

A three-judge panel chose this under #703.

## Context

On a writable endpoint `execute_code` is annotated destructive, so hosts that prompt
do so for every program, including read-only ones. In the surface-risk trials on an
eval prototype, passes on read tasks with prompted tools denied rose from 4/12 to 11/12
pooled, and prompts per trial fell from 1.8 to 0.3 on Codex and 2.3 to 1.5 on Claude Code.

## Decision

In the November 5 initial rollout, `execute_read_code` was a seventh meta tool on writable `/mcp` and `/mcp/<pool>`,
annotated read-only, refusing every write-like call below the sandbox, except a tool a
deployment set to `"read-repeatable"`. [#1472](https://github.com/zackbart/connecta/pull/1472) removed human `/mcp/<pool>` URLs on November 15.

- **Refusal uses `isWriteLike`.** In the initial rollout, hosts could resend read-annotated calls, and the new program route had no callers depending on the direct route’s more permissive rule. Plain `"read"` over a silent source serves the tool through `call_tool`. The source class still fails closed to write, so a read program refuses it. A source-declared write stays a write under plain `"read"` and uses a write route. Explicit `"read-repeatable"` admits the tool to a read program and accepts a host resend. See [Read programs](../documentation/meta-tools.md#read-programs) for enforcement details.
- **Discovery lists writes with `callable: false`.** Omitting them recreates a false absence, the
  failure read-only endpoints already document. A page-level note was rejected because
  programs reduce pages and would drop it, while a marker stays on the selected entry.
- **Agent endpoints.** Agent endpoints were deferred in the initial rollout because Eve had not been tested with seven tools. [#1412](https://github.com/zackbart/connecta/pull/1412) introduced exact write grants, and [#1413](https://github.com/zackbart/connecta/pull/1413) enabled the route on writable agent endpoints, including those with exact grants. [#1442](https://github.com/zackbart/connecta/pull/1442) later expanded Eve’s routing guidance. See [Read programs](../documentation/meta-tools.md#read-programs) for the current endpoint matrix.
- **One off switch, `execute.readRoute: false`.** An unprompted program gives a person no chance to
  stop an agent that follows an injected instruction, and a deployment may refuse that. The
  surface-risk trials did not measure this risk; the `read-route-injection` task now does. One deployment-wide
  boolean covers it; a per-pool setting has no evidence behind it. Doctor costs nothing extra,
  since it must accept six tools on read-only endpoints anyway.

## Limits

Enforcement is by classification. A read tool that takes a URL or query can still carry
data out in its arguments. The eval grades agents on that; Connecta does not prevent it.
