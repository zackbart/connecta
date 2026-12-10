# Connecta principles

The goals describe the direction. The invariants describe the contracts tests
must defend. The [0.35.0 rework #703](https://github.com/zackbart/connecta/issues/703) is
completed. [Open issues](https://github.com/zackbart/connecta/issues?q=is%3Aissue+is%3Aopen)
describe planned work; a goal is not a claim that it has shipped.

## Goals

1. **One endpoint, code first.** Integrations sit behind one MCP endpoint.
   Agents work through `execute_code`; direct calls cover single known
   operations and writes.
2. **Track the MCP spec.** Target revision 2026-07-28 and its official
   extensions. [Coverage](./spec/coverage.json) records what exists and what
   does not. Older-protocol shims live only while a supported host needs them.
3. **Classify, don't approve.** Connecta knows which tools read and which
   write, and tells the host truthfully. Approval belongs to the host. Deployment code decides which tools a caller may write through.
4. **Configuration is code.** Deployment source defines connectors, skill
   sources, maintainers, agents, and pools with their members. The operator UI shows configuration and
   manages auth material, never capability.
5. **One core, two runtimes.** A Web-API core runs on Node and Cloudflare
   Workers, with one storage shape per platform: one D1 database on Workers,
   one SQLite file on Node.
   Effect stays inside; the published edge speaks Promises.
6. **Agent-maintained.** Rules that matter are tests. Docs state contracts
   and point at code. Everything else is a decision record a PR may supersede
   with an argument. History gets a vote, not a veto.

## Non-goals

Revisable by decision record: one deployment serves one tenant; nothing
installs connectors at runtime. Inbound human auth is Clerk or Cloudflare
Access. Access is Workers-only; Node uses Clerk. Machine clients use `cta_` tokens or
explicitly bound Vercel OIDC workloads on agent endpoints.
Static bearer secrets are retired.

## Invariants

Defend these contracts through stateful outcome journeys and focused native
fault probes. The [contributor behavioral evidence map](./documentation/architecture.md#behavioral-evidence-contributor)
links the executable checks.

- **INV-1: Fail-closed classification.** A runtime-discovered tool is a read exactly when
  `readOnlyHint === true` and `destructiveHint !== true`; otherwise it is a write.
  Deployment code may override a tool to read, read-repeatable, write, or hidden. Hidden tools
  cannot be discovered or called. For remote MCP, source classification uses
  only server annotations; deployment overrides never relax replay safety.
  A tool whose source explicitly declares a write (`readOnlyHint: false`,
  `destructiveHint: true`, or contradictory hints) stays a write under a read
  override and is never served read-annotated, because a host may resend a
  read-annotated call. Where the source is silent, the override is the only
  evidence, so it serves as a read and asserts that the call is safe to repeat.
  Read-repeatable is the explicit opt-in: the deployment has checked the tool and
  accepts that hosts may repeat it, so it serves as a read even over a declared
  write, and a host's resend can reach the vendor twice. Connecta still sends it once.
  Effective or source write forbids Connecta's own replay and makes an ambiguous
  dispatched failure non-retryable. Missing or contradictory hints fail closed.
- **INV-2: Writes respect the endpoint.** Each endpoint scope is writable or read-only. With authentication, plain `/mcp`
  serves a maintainer all connectors their memberships allow and another person
  their assigned pool; agents use `/agent/<pool>`. See [Pools](./documentation/auth.md#pools)
  for open deployments. A `readOnly` endpoint lists tools classified as writes
  in search and describe as not callable, omits them from a native pool's tool
  list, and refuses their calls before validation or dispatch. A read-only pool
  can grant exact write addresses through [`writes`](./documentation/auth.md#writable-and-read-only-endpoints).
  It presents as writable, runs its granted writes on the ordinary write routes,
  and still refuses every other write before validation or dispatch. A read-only
  connector refuses its own writes even when the pool grants them. A writable endpoint sends writes only through
  `call_destructive_tool`, programs, and on a native pool the write's own
  tool, annotated destructive and run on the `call_destructive_tool` route;
  a native name is bound to its classification, so a name a host holds for a
  read cannot run a write, however often it is resent. On a writable endpoint, `execute_code` carries a write annotation when listed.
  Writable meta endpoints, including pools with exact write grants, list the
  read-only [`execute_read_code`](./documentation/meta-tools.md#read-programs)
  by default. A deployment can disable it with `execute.readRoute: false`. Native
  pools never list it and can omit `execute_code` as well. Below the sandbox,
  the read program refuses effective or source writes before dispatch, except
  for the explicit `read-repeatable` override in INV-1. A host may resend that
  program and reach the vendor again. Connecta does not replay a dispatched
  source write. Approval belongs to the host.
- **INV-3: Generated code mints nothing.** No connectors, grants, downstream
  subject choice, client-dereferenceable URIs, or credentials. Enforcement
  lives below the sandbox.
- **INV-4: No request widens its own scope.** Identity, maintainers, pool
  membership, pool tools, and pool owners come from admitted auth and
  deployment code, never arguments.
- **INV-5: Credentials stay home.** Encrypt stored downstream credentials,
  partition them by the connector that holds them and by owner, and render
  them nowhere. A connector sharing another's OAuth grant reads it in that
  connector's partition, never its own. A configured vault must seal downstream OAuth state. Without a vault, the
  durable OAuth grant body, including tokens, is plaintext. The separate pending
  flow record is minimized and its PKCE verifier is plaintext. See
  [OAuth state at rest](./documentation/auth.md#downstream-oauth-state-at-rest).
- **INV-6: Payload-free records.** Activity, logs, and status carry no
  arguments, results, code, or raw downstream error text. A failure reaches
  them only as typed facts the sink itself checks.
- **INV-7: Nothing request-bound outlives its request.** Close request-owned transports, streams, signals, and waits with their request.
  Request state that must span requests lives in storage with a TTL.
  An OAuth refresh whose durable claim has been submitted belongs to its bounded
  coordinator, which can finish the rotation after the caller leaves. The closed
  caller cannot resume or dispatch. See [the two lifetimes](./documentation/architecture.md#the-two-lifetimes).
- **INV-8: Partial catalog is failure.** Never cache, persist, or serve a
  partial downstream catalog.
- **INV-9: One attempt per write.** Never automatically replay a dispatched
  write, including after an ambiguous timeout.
- **INV-10: Reads have no side effects.** Status, list, and discovery never
  start authorization or mutate auth or capability state. Bounded catalog
  caching does not grant anything. A status probe or catalog read that sends
  a credential bound to a secret source reads that external store, which is
  a read, not a mutation; shape checks never reach the store.
- **INV-11: Wrong config fails at construction.** Structural mistakes
  throw before the deployment can serve a request.
- **INV-12: Root purity.** Nothing reachable from `src/index.ts` imports
  `node:*`, `effect/testing`, or an optional-module implementation.
- **INV-13: Effect stays inside.** No published declaration names an Effect
  type; optional peers stay optional.

## Decisions

History lives in [decisions/](./decisions/) as short records. A record
explains; it does not bind. A PR supersedes one by linking it and making the
case. [0001](./decisions/0001-ethos-verdict-table.md) freezes the old table.
