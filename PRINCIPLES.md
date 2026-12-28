# Connecta principles

The goals describe the direction; a goal is not a claim that it has shipped.
The invariants are the contracts tests must defend.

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
   and point at code. Everything else is a choice a PR may supersede with
   an argument. History gets a vote, not a veto.

## Non-goals

Revisable by a PR that makes the case: one deployment serves one tenant; nothing
installs connectors at runtime. Inbound human auth is Clerk or Cloudflare
Access. Access is Workers-only; Node uses Clerk. Machine clients use `cta_` tokens or
explicitly bound Vercel OIDC workloads on agent endpoints; there are no static
bearer secrets.

## Invariants

Defend these contracts through stateful outcome journeys and focused native
fault probes. The [invariant evidence](./ARCHITECTURE.md#invariant-evidence)
links the executable checks.

- **INV-1: Fail-closed classification.** A runtime-discovered tool is a read
  exactly when `readOnlyHint === true` and `destructiveHint !== true`; missing
  or contradictory hints make it a write, and a deployment override never
  relaxes replay safety beyond the explicit `read-repeatable` opt-in. See
  [classification overrides](./documentation/integrating.md#another-remote-mcp-server).
- **INV-2: Writes respect the endpoint.** Before validation or dispatch, a
  read-only endpoint refuses writes outside its exact `writes` grants, as does
  a pool on the connectors its `readOnly` lists, a read-only connector refuses
  all its writes, and a read program refuses
  effective or source writes except an explicit `read-repeatable` override; a writable endpoint runs writes only on
  write-annotated routes. See
  [writable and read-only endpoints](./documentation/auth.md#writable-and-read-only-endpoints)
  and [read programs](./documentation/meta-tools.md#read-programs).
- **INV-3: Generated code mints nothing.** No connectors, grants, downstream
  subject choice, client-dereferenceable URIs, or credentials. Enforcement
  lives below the sandbox. The one URI for a stored result comes from a host
  tool that deployment code enables and only an admitted caller can call; no
  program can create, extend or choose one.
- **INV-4: No request widens its own scope.** Identity, maintainers, pool
  membership, pool tools, and pool owners come from admitted auth and
  deployment code, never arguments.
- **INV-5: Credentials stay home.** Stored downstream credentials are
  partitioned by the connector that holds them and by owner, sealed by a
  configured vault, and rendered nowhere. See [OAuth state at rest](./documentation/auth.md#downstream-oauth-state-at-rest).
- **INV-6: Payload-free records.** Activity, logs, and status carry no
  arguments, results, code, or raw downstream error text. A failure reaches
  them only as typed facts the sink itself checks.
- **INV-7: Nothing request-bound outlives its request.** Close request-owned
  transports, streams, signals and waits with their request; state that spans
  requests lives in storage with a TTL. A submitted OAuth refresh is the one
  handover; see [the two lifetimes](./ARCHITECTURE.md#the-two-lifetimes).
- **INV-8: Partial catalog is failure.** Never cache, persist, or serve a
  partial downstream catalog.
- **INV-9: One attempt per write.** Never automatically replay a dispatched
  write, including after an ambiguous timeout.
- **INV-10: Reads have no side effects.** Status, list, and discovery never
  start authorization or mutate auth or capability state. Bounded catalog
  caching does not grant anything. Reading a credential from a secret source
  is a read.
- **INV-11: Wrong config fails at construction.** Structural mistakes
  throw before the deployment can serve a request.
- **INV-12: Root purity.** Nothing reachable from `src/index.ts` imports
  `node:*`, `effect/testing`, or an optional-module implementation.
- **INV-13: Effect stays inside.** No published declaration names an Effect
  type; optional peers stay optional.
