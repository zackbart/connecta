# Architecture

Contributor reference. It does not ship in the npm package; operator contracts
live in [documentation/](./documentation/README.md). Read
[PRINCIPLES.md](./PRINCIPLES.md) first and [AGENTS.md](./AGENTS.md) for
repository policy. This file holds what the code cannot say on its own: the
models the modules share, why they are shaped that way, and the edges that bite.
Source and tests state everything else.

Connecta is one Web-standard `fetch(request) => Promise<Response>` handler, a
long-lived registry behind it, and a strict rule about what may be imported.

## Map

| Subsystem                          | Where                                                                                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Promise API, construction          | `src/index.ts`, `src/config.ts`, `src/config-schema.ts`, `src/config-defaults.ts`, `src/describe-config.ts`                                                              |
| Routes and their order             | `src/server.ts`, `src/routes/` (`shared.ts` holds the auth gate, `agent-path.ts` the agent namespace)                                                                    |
| Meta and native tool surfaces      | `src/meta-tools.ts`, `src/native-tools.ts`, `src/skills.ts`, `src/agent-routes.ts`                                                                                       |
| Stored results                     | `src/result-seal.ts`, `src/result-access.ts` (who may still read one), `src/result-download.ts`, `src/download-tool.ts`, `src/routes/download.ts`                        |
| Programs                           | `src/execute.ts`, `src/guest-functions.ts`, `src/guest-runtime.ts`, `src/program-*.ts`, `src/executors/` (QuickJS, Node only)                                            |
| Catalogs, discovery, calls         | `src/registry.ts`, `src/catalog-service.ts`, `src/catalog-cache.ts`, `src/discovery-health.ts`, `src/invocation.ts`, `src/catalog.ts`                                    |
| Admission                          | `src/executor-admission.ts`, `src/auth-admission.ts`, `src/call-admission.ts`, `src/call-admission-context.ts`                                                           |
| Connectors and providers           | `src/connectors/` (`remoteMcp()`, `api()`), `src/provider.ts`, `src/http/` (provider kit), `src/providers/<name>/`, `src/providers/_shared/`                             |
| Write outcomes and request ledgers | `src/write-outcome.ts`, `src/provider-call.ts`, `src/call-classification.ts`, `src/program-writes.ts`                                                                    |
| Redaction and records              | `src/sent-secrets.ts`, `src/redaction-identity.ts`, `src/operator-record.ts`                                                                                             |
| Inbound auth, downstream OAuth     | `src/auth/`, `src/membership.ts`, `src/forwarded-credential.ts`, `src/guarded-transport.ts`                                                                              |
| Storage                            | `src/storage/` (`sql.ts`, `sql-native.ts`, `keys.ts`), `src/d1.ts`, `src/sqlite.ts`, `src/credentials.ts` (vault), `src/storage-digest.ts`                               |
| Effect runtime                     | `src/runtime/` (`run.ts`, `settlement.ts`, `call.ts`, `request-reads.ts`, `registry.ts`)                                                                                 |
| Optional modules                   | `src/ui.ts` and `src/operator-ui/` (`/ui`), `src/activity.ts` (`/activity`), `/credentials`, `/auth/*`, `src/google.ts`, `src/google-account.ts`, `src/github-skills.ts` |
| Node leaves                        | `src/node.ts` (`listen()`), `src/http/node-transport.ts`, `src/sqlite.ts`, `src/deadbolt.ts`, `src/executors/quickjs*`                                                   |
| Token verification                 | `packages/edge-auth/` (separately published)                                                                                                                             |
| Deployment shapes                  | `templates/node/` (copied by `connecta init`), `examples/worker/`                                                                                                        |

## The two lifetimes

Almost every bug here is a lifetime mistake.

**Per isolate, built once.** `createConnecta(config)` builds the `Registry`:
connector set, address resolution, observed output schemas, connector health,
per-connector call limiters, the isolate-level catalog reuse described under
storage, and the OAuth refresh coordinator. On Workers it is a lazy module-scope
singleton, which is why both deployment shapes construct it outside the request
handler. Nothing in it holds a request's client, signal, transport or secret.

**Per request, and no longer (INV-7).** The MCP server, its transport,
downstream MCP clients, abort signals, connector scopes and the sent-secret set
belong to the request that made them. A client retained across requests on
Workers is a cross-request capability leak; a promise awaited after the
response is work the runtime may already have torn down. A fresh `McpServer`
per request is what makes the deployment stateless: no sessions, no server
push, scope resolved rather than remembered. Deferred work has one channel,
`ctx.waitUntil`, threaded through `fetch(request, env, ctx)`; activity writes,
deferred catalog refresh and OAuth refresh settlement use it.

**The one handoff.** OAuth renewal is call-owned until its first durable
coordinator write (a claim or recovery CAS) is submitted. Closing the call
before that refuses with no CAS, token request or state change. Submission
transfers the work synchronously to the storage coordinator, which finishes
under its own deadlines through `waitUntil` so a spent refresh token is never
stranded; the closed caller's wait still ends at once, and it never consumes
the result or resends its resource request. Authorization-code exchange
transfers no such ownership. A shared remote MCP connection binds renewal to
the challenged call, not the connection's longer life.

## Request path

`src/server.ts` composes routes, and route order is the contract: a mutation
route below the wildcard `OPTIONS` inherits CORS preflight, and admission moved
after auth makes the cheapest attack the most expensive request. Read the table
top to bottom; `test/server-route-contracts.test.ts` pins order and refusal
bodies because a reorder reads like a harmless refactor.

An admitted `/mcp` or `/agent/<pool>` request (`src/routes/mcp.ts`):

1. **Admit** a request permit before auth, held until the response body ends,
   the caller leaves or the lifetime ends, not until the handler returns. No
   body is read before auth and endpoint admission. A header-named
   `subscriptions/listen` takes no permit until a bounded body read classifies
   it, so the header alone bypasses nothing.
2. **Authorize** under the separate authentication bound (below). Credential
   recognition picks one verifier; a refusal never falls back to another
   identity.
3. **Admit to the endpoint**: maintainers and pool members on `/mcp`, agent
   members on `/agent/<pool>`; a refusal is a private 404 naming no pool.
4. **Derive the registry view** with one `registry.scoped(...)`: connector ids,
   exact grants, subject and principal keys. Every view, maintainers' too, is
   narrowed by connector `members`.
5. **Serve** a fresh `McpServer` for the meta surface or a native pool.

`src/meta-tools.ts` and `src/execute.ts` are two front doors onto the same
`CatalogService` and `InvocationService`. A program's `connecta.call` and a
top-level `call_tool` reach `InvocationService.invoke` with the same admission,
credential resolution and one `writeRefusal` decision; a sandbox path that
quietly diverges is how generated code would mint a capability
(`test/execute.test.ts` asserts parity).

The Cloudflare Access `/agent/*` bypass matches after resolving dot segments
(including `%2e` forms), case-insensitively, with unreserved escapes decoded,
a leading `//` collapsed and `%2f` as data. The Worker sees the raw path except
that dot segments arrive resolved. So Access bypasses paths Connecta must not
treat as a pool: the agent namespace is reserved with bounded decoding and case
and slash folding, but a pool matches only the exact `/agent/<pool>`, and agent
routes ignore `ctx.access`, which a bypassed request still carries.
`test/agent-endpoints.test.ts` replays the observed rows. `/download/*` needs
the same bypass and reserves its namespace the same way.

`download_result` (INV-3) is registered by the MCP route itself, not built with
the meta-tool handlers `src/execute.ts` shares, so a program has nothing to
call. A fetch carries no credential, so it rebuilds the issuing caller's view
from the identity the link recorded, through the same `endpointScope` and
`resultAccessAllowed` the MCP route and paging use. The stream errors instead
of closing whenever a byte is missing, and deletes the link before its last
piece, which is what makes a retry safe and a second complete delivery
impossible. Partial reads stay possible, up to the start limit. Leases in the
link's record bound its transfers at once, and expire with the transfer, so an
isolate that dies holds a slot no longer than that. A fetch checks the whole
stored text against the credentials its access check loaded, never chunk by
chunk, and refuses instead of redacting: the length is already promised.

## Admission, in three places

- **Requests** (`src/executor-admission.ts`): one deployment-wide FIFO pool,
  plus a smaller code pool a program takes a second permit from, so one request
  cannot trade ordinary capacity for unbounded sandboxes. An executor with
  `acquire()` owns its pool and `admission.code` is ignored with a warning. The
  queue is global FIFO: a capacity boundary, not tenant fairness. Invalid
  bounds throw, because a pool that quietly became unbounded is worse than a
  deployment that will not boot. If workerd ends a request without running its
  timer, the next request reclaims only the expired permit's scalar record; it
  never touches the old request's signal or stream.
- **Authentication** (`src/auth-admission.ts`): a fixed bound of 16 active
  authorizations across every adapter invocation, with a short FIFO wait.
  Abort alone never releases a slot, because the adapter's I/O may still be
  running. Past its hard deadline, unfinished work moves to a separate
  allowance of 16 abandoned operations; a full allowance refuses everything.
  A charge ends on settlement, or when a `FinalizationRegistry` proves the
  token held only by the adapter's closures unreachable. The registry holds
  the record, never the token, and the lifetime entry is a `WeakRef` because
  workerd keeps a `Request` and its WeakMap entries alive past its invocation.
- **Connector calls** (`src/call-admission.ts`): a connector's policy over its
  own `callTool` attempts, concurrency or a rolling window. Exactly one rule
  is accepted: several cannot be faked as sequential leases, and consuming a
  rolling token before a later rule refuses would charge a call that never
  reached the provider. Auxiliary requests inside a call charge the same
  permit through `chargeConnectorCall(ctx)`, so `maxConcurrency: 1` can look
  something up without queueing behind itself.

## Storage

A deployment has one SQL key-value store: D1 on Workers, `node:sqlite` on Node,
`memoryStorage()` for tests and defaults, all over `src/storage/sql-native.ts`.
Workers KV and the JSON file store are gone: KV cannot compare-and-set and the
file store rewrote itself on every write. `compareAndSet` is the primitive
everything that must claim a key exactly once relies on, with no
read-then-write fallback: agent-token slot swaps, OAuth handoffs and grant
writes, single-use connect links, the result stash, the cursor signing key.
Relative TTLs are computed by the database clock inside the statement, so
isolate clock skew cannot expire a live holder. Every key is built in
`src/storage/keys.ts`; core hands subsystems namespaced views (`conn:<id>:`,
`principal:<key>:`, `results:`, `subject:<key>:`). Keys may not contain NUL
because Node 22's `node:sqlite` truncates TEXT at NUL.

**Catalog cache** (`src/catalog-cache.ts`, behind the SDK `ResponseCacheStore`).
Only complete, intake-redacted listings are stored (INV-8). A manifest is
published by CAS only after every chunk is written, and readers verify chunks
and fingerprint before accepting it. Invalidation rotates a generation rather
than deleting, so old chunks expire unreachable. Acceptance always rereads the
OAuth grant and generation fresh; everything that addresses an entry may reuse
an earlier read, everything that authorizes may not. A listing refused for
auth or permission writes a fence that retires the catalog for every reader.
Discovery alone may list a catalog up to 24 hours past expiry (marked stale,
granting nothing); calls may fall back five minutes, and only after a transient
first-page failure. `refresh_catalog` lists one connector past the cache
without storing, then rotates its generation only after a complete listing, so
a failed listing retires nothing but what a refusal fences. One CAS-claimed record per connector under
`catalog-refresh:v1:` holds every caller and isolate to one refresh per minute.

Every configured URL, header value, client secret, credential digest and token
response enters a stored key only through HMAC under the vault's
`storageDigestKey()`. Without a vault the key is process-random: partitions
stay exact, but no isolate reuses another's catalogs, verdicts or health
records. A warm isolate also keeps validated catalogs as deeply frozen JSON
under a 16 MiB budget, keyed by owner and content so one owner's connectors
that list the same tools share one, and per-slot revision hints so a warm read
takes manifest and chunks in one statement. Both hold no request context and
are accepted only through the same fences as a cold read. An unscoped
search reads every visible connector's stored credential beside its first peeks:
one that registered after a catalog was scanned would have it scanned again.

**Search records.** Beside each manifest, at `<entry>:search`, is what ranking
reads of that catalog: names, titles, descriptions, annotations and input field
text, with each tool's span and schema digest in the stored text. An unscoped
search ranks from it any catalog its isolate does not already hold, then reads
schemas only for the rows it returns, when asked for them. It
grants nothing: the manifest, grant, generation and refusal checks run as for a
catalog read, and run again before a schema is taken. The record is sealed under
the vault's `storageDigestKey()` for one key, package version and catalog
fingerprint; without that key there are no records. It names, by HMAC, the
credentials its text was found clean of, newest kept first. A request holding any
other scans that text itself first. The text is scanned whole: only the index
cuts it.
A missing, altered or older record, one whose text holds a credential, private
arguments, or a returned row that no longer matches or now holds a credential:
each reads the catalogs it concerns whole instead. Those reads come from storage
and have limits of their own, not what is left of the search's budget, so a
connector with a stored catalog keeps its place however long others took: a
second for the returned rows' schemas, a first read's limit for a whole catalog,
two rounds of both at most. A connector is asked again only when storage no
longer has its catalog, and only within the budget. A record is only written
after a response, by a search that read or published that catalog whole. One
over 1 MiB is not written, which takes roughly 1,000 to 1,500 tools in one
catalog; that catalog is always read whole.

What a record leaves out goes unchecked until something returns it. A full read
refuses a catalog when a credential appears in any name its schemas hold. A
search ranking from its record does so only for a tool name or an indexed
top-level field name; for the rest (nested names, enum values, output schema
names, top-level names past the indexed text) it refuses only when it returns
that tool's schemas. Until then it lists the catalog, that tool included, with
nothing of the name in the answer or the ranking.

**Result stash.** Its bounds are the deployment's, not an isolate's: every
charge is a row in one ledger record booked by CAS before any chunk is
written. Pruning proves a deadline passed by writing an expiry probe and
reading it back absent; caller time only nominates. A write that timed out
keeps its reservation because it may still commit. Chunks carry absolute
expiry from booking, so a late commit cannot start a fresh TTL.

**Vault** (`src/credentials.ts`): AES-GCM bound to connector id and owner.
Credentials are read through the owning connector's `ctx.credential` only, are
never rendered or recorded, and fail at use; it is read per call, so
replacement needs no restart.

## Across requests on workerd

Work shared across requests meets only through a `Settlement`
(`src/runtime/settlement.ts`) that one request settles, never through a fiber
that outlives its request or a Deferred another request awaits. Both rules
below have caused production bugs (#1106).

- **No request resumes another request's fiber.** A Deferred resumes waiters
  synchronously in the completing call, re-entering the waiter's async
  context; workerd refuses that from another request. A Settlement records its
  outcome synchronously and wakes each waiter through a promise the waiter's
  own request created, a turn later, so whatever a waiter acts on it rechecks.
  Effect's `Semaphore` is not used across requests for the same reason.
- **Never read another request's signal.** Reading `aborted`/`reason` or
  calling `abort()` on another request's signal throws. Code running from
  another request's completion (a queue handing out a permit, `close()`) must
  not look at a waiter's signal; a waiter leaves the queue from its own
  listener.
- **No wait may lose its timer.** workerd cancels a request as hung when its
  only pending work waits on another request with no timer or I/O of its own.
- **Catalog I/O belongs to its request.** Independent requests may read the
  same stored entry but never await another's listing, client or sent-secret
  set.

**Request read memo** (`src/runtime/request-reads.ts`). A request may memoize
storage reads only where staleness within the request is safe, because the
memo cannot see another isolate or expiry. Memoized: the negotiation verdict,
locating generation reads, revision-hinted chunks, credential reads that only
label a view. Always fresh: every OAuth grant read, CAS loops, refresh claims,
the generation fence before serving or publishing, and the credential a call
sends. Writes through built-in stores drop the key from every open memo; custom
stores are never memoized. `test/request-reads.node.test.ts` holds the contract
and the per-shape D1 and downstream request `BUDGETS`
(`D1_BUDGET_REPORT=1` prints measurements).

## A write leaves once (INV-9)

`src/write-outcome.ts` decides every write's outcome; transports only record
evidence in the request ledger (`src/provider-call.ts`). The model:

- A dispatched write is **unknown** unless refusal provenance proves it was not
  applied: the ledger proves it never left, or the downstream served an HTTP
  refusal (a 4xx other than 408; for `remoteMcp()`, with a JSON-RPC error body
  outside 401, 403 and 429). Error codes alone prove nothing; `isError` on a
  write arrived after the handler ran, so it is unknown.
- **No transport rejection proves a write unsent.** One `fetch` can hide
  several attempts (Node replays after 421 and HTTP/2 `REFUSED_STREAM`; an
  installed `RetryAgent` retries more). On Node, remote MCP writes go through
  the owned sender `listen()` installs, which bypasses the global dispatcher;
  without it Node refuses the write before dispatch.
- **A 401 after a write is unknown** because a server may act before rejecting
  the credential, unless the transport declares reviewed
  `authBeforeExecution` evidence (only Stripe, reviewed in its `drift.json`).
- **One send per logical call.** `remoteMcp()` tags `tools/call` params with a
  dispatch record; the transport refuses a second message and the tracked
  fetch a second request (an SDK resend after 401, a redirect). Losing the
  record yields unknown, never a fresh attempt.
- **Evidence holds only for its whole logical call.** A verdict stands only
  when exactly one boundary was entered and invoked by identity; a custom
  connector that composes calls never inherits an inner verdict.

Pinned by `test/remote-mcp-write-once.test.ts`, `test/api-oauth.test.ts`,
`test/google-workspace-delegation.node.test.ts`, `test/program-writes.test.ts` and
each provider's `INV-9` tests.

## Errors and records

A failure has two audiences. The agent that made a call may read the
downstream's own answer to it, after redaction. Logs, status, activity and
operator records get payload-free classified records (`src/operator-record.ts`)
and never downstream text, which can echo a request or plant instructions.

Each upstream request owns a memory-only sent-secret set that every connector
context links into: credential reads, static headers, confidential OAuth client
values, bearer tokens (rotated ones included) and `writeOnly` arguments. One
checker, `checked()` in `src/sent-secrets.ts`, applies the whole redaction
lattice to every output-bound string; its matching steps run nowhere else. It
builds one text projection of a value so a form split across adjacent leaves is
found, replaces only the leaves a match touches, and rechecks until nothing
changes, all charged to the call's work budget; content the budget cannot check
is withheld. It reads every field once from its descriptor, never invokes an
accessor, and returns verified plain data or a checked copy. A deeply frozen
value found clean is not walked again under the same set. Met among other
fields, a clean list is read only at its two ends: a match its own walk missed
crosses an end, so whole items longer than the widest registered form cover it,
and a finding there walks everything. Private arguments, escaped or JSON text at
an end, and a form past a matcher's capacity always take the full walk. The
exact limits and out-of-scope encodings are an operator contract in
[auth.md](./documentation/auth.md#output-redaction-limits).
`test/sent-secrets.test.ts` and `test/provider-privacy-journey.node.test.ts`
pin it.

## Import purity

Nothing reachable from `src/index.ts` may import a `node:` builtin, so one core
runs unchanged on workerd and Node. Node leaves, the QuickJS pool, optional
peers (`@clerk/backend`) and optional implementations (UI, vault, activity)
sit behind explicit subpaths. One convenience `node:crypto` import in a shared
helper breaks the Worker build in someone else's repository, not this one.
`test/purity.node.test.ts` walks the graph (and the QuickJS child's, which
excludes server orchestration, Effect and the MCP SDK);
`test/package-surface.node.test.ts` and `scripts/check-package.mjs` guard the
tarball.

## Effect inside

The bugs here are lifetime bugs, and Effect makes a lifetime a value: a Scope
that closes on every exit, an interrupt that reaches whatever a fiber waits on.
No API a deployment touches names an Effect type.

- **Shell and core.** Each converted module keeps its exported class or
  function exactly (members, error classes, private member names, which
  TypeScript ships). The core is an Effect program behind it: in a `static`
  block for a published class, otherwise unexported or in `src/runtime/`.
  Errors keep their classes because callers check `instanceof`, `name` and
  `message`. The build prunes unreachable declarations and
  `check:declarations` fails if what remains names Effect.
- **One runner.** Server-side entry goes through `src/runtime/run.ts`;
  the operator UI has its own at `src/operator-ui/app/run.ts`. `runEdge`
  rethrows the original failure, turns interruption into the caller's
  `signal.reason`, and runs on a microtask scheduler (Effect's default yields
  through `setImmediate`, which fake timers freeze and Workers lacks). The
  price: a fiber never yields to I/O, so CPU-heavy loops stay out of Effect.
  `detach` is the only fire-and-forget and uses `waitUntil`.
  `withDeadlineEffect` aborts the operation's own signal with the labelled
  error before interrupting, so signal-honoring work sees the caller's reason.
- **Never** run Effect at module scope (a Worker may not start work there), or
  log through `Effect.log` (only the configured `Logger` honors
  `logger: "silent"`). There is no per-Connecta runtime: configuration resolves
  to plain values once, so `/health` keeps answering after `close()`.
- **Stays plain:** everything a deployment writes against (`Connector`,
  `api()`, providers, storage adapters, the vault), pure synchronous code,
  both MCP SDK edges, the Node and browser leaves, and `@zackbart/edge-auth`.
  Invocation composes a registered native program only when the connector's
  current method is the registered one; a replaced method is called through
  its Promise.

## Configuration

`ConnectaConfig` is one schema (`src/config.ts`): the same value yields the
type a deployment writes, the unknown-key walk run before any value is read,
every default, and one policy: a bad value throws with its path at
construction (INV-11). The walk copies plain data from descriptors without
invoking getters; connectors, modules, executors, storage and handlers are
opaque and never entered. Configuration is trusted operator code: the walk
refuses mistakes by path and never echoes a value, but is not a sandbox.
`describeConfig()` is an allowlist serializer that never spreads a config
object, and every URL it emits passes `src/described.ts`
(`test/describe-config.test.ts` plants a secret in each position). Static
tools are published, so refused, at construction; their descriptions and the
setting sources are built on first read. A provider schema is rendered to
catalog JSON Schema once per process, and each connector gets its own copy.

## Providers

A maintained provider is one `defineProvider()` (`src/provider.ts`); REST
providers declare `api.ts` (vendor operations over `src/http/vendor.ts`) and
`tools.ts` (builders from `src/http/tools.ts`), composed by
`src/http/provider.ts`. `test/provider-standard.node.test.ts` and
`test/provider-conventions.test.ts` hold every folder to the standard, and
`providers:generate` refuses drift and guide violations. The
[add-provider skill](./.claude/skills/add-provider/SKILL.md) is the workflow.

**Value safety.** The bar: no REST response returns a credential or stored
secret unless a reviewed named tool exists to return it, assuming an honest
server. Field-by-field redaction over a whole vendor API does not converge, so
each vendor ships one reviewed table through one mechanism
(`src/providers/_shared/rest/value-safety.ts`): `scripts/value-safety.mjs`
flags candidates from the pinned spec over-inclusively, each gets a reviewed
`refuse`/`redact`/`safe` verdict, and every success body is redacted by the
reviewed paths and then a key-name heuristic. `RestVendor.valueSafety` is
required, and `test/fixtures/value-safety.ts` fails on any unreviewed
candidate or path the pinned schema cannot return.

**Classification (INV-1).** Only `readOnlyHint === true` with
`destructiveHint !== true` is a source read. A deployment override to `read`
cannot change a declared write, because a host may resend a read; it must say
`read-repeatable`.

**Route names.** Agent text names a route in the wording of the surface that
serves it, chosen when the text is built (`src/agent-routes.ts`); nothing
rewrites replies afterwards, so paging and offsets measure final text. The
provider standard's S7 check refuses a spelled-out meta-tool name in provider
code.

**Guest functions.** `GUEST_FUNCTIONS` in `src/guest-functions.ts` is the one
list; each entry's `budget` class decides how `src/execute.ts` counts it, and
`test/execute.test.ts` refuses a class other than `hostCall` that reaches a
connector. To add one, add the entry, the
member in `GuestApi` (`src/guest-types.ts`), the binding in `src/execute.ts`
and cases in `test/guest-contract-cases.ts`; typecheck and the package-surface
declaration test fail until they agree.

## Operator UI browser app

`src/operator-ui/app/` is Effect UI (`@effect/ui`, `@effect/ui-kit`, pinned to
one pkg.pr.new snapshot and bundled into `/ui/assets`, so deployments never
install it). Two rules shape it. `OperatorApi` is the only code that reaches
`Transport`: it attaches the current session's credentials and drops a
response once the identity generation that asked has changed, rechecking in the
same synchronous call that hands the request to `fetch`. It can only fence
changes the browser has observed; under Access the server's own authorization
binds a request to its viewer. And no secret (a bearer token, a credential
being entered, an issued agent token) enters an Effect UI model, message,
Command argument or props: they travel as uncontrolled inputs and one-shot
handles. Status messages never reach the page because they can quote a
downstream body; the page picks fixed copy by classified `problem`. Browser
specs and their snapshot procedure are in
[test/browser/README.md](./test/browser/README.md).

## The edge-auth package

`packages/edge-auth/` publishes `@zackbart/edge-auth`: JWT verification over
WebCrypto with no dependencies and no Effect, its README its contract. Core
pins the exact version, never `workspace:`, because `npm publish` ships the
manifest as written; `linkWorkspacePackages` links the local copy for
development, and the package-surface test, `check:edge-auth-package`,
`check:package` and publish fail when pin and version differ. Core keeps its
own JWKS cache (one read per adapter at a time, charged to the starter's
`AuthenticationWork`) and never uses edge-auth's.

## Invariant evidence

Test titles cite `INV-n`; `git grep -n "INV-9" test src/providers` finds the
evidence for an invariant. Outcome journeys (`pnpm run eval:outcomes`) inspect
independent vendor state and physical write ledgers; see
[eval/README.md](./eval/README.md).

## Sharp edges

- **The root registry is shared; identity views are partitioned.** Putting a
  downstream client or credential on the wrong side of the principal, pool or
  auth partition is the highest-severity mistake available here
  (`test/identity-scope.test.ts`, `test/identity-write-journey.node.test.ts`).
- **Call state lives in services** (`src/runtime/call.ts`). The public
  `ConnectorContext` is a view; a spread carries no caller or admission
  authority. Every published Promise view races its owner through
  `settleOnClose`, so an opaque storage or crypto wait cannot keep a closed
  caller pending. The caller's cancellation signal is kept apart from the lease
  signal so teardown never looks like cancellation
  (`test/call-services.test.ts`, `test/derived-context.test.ts`).
- **Plain `ctx.fetch` is not origin-confined, by design.** It carries no grant
  (only `ctx.oauth.fetch` does, to `apiOrigins`); a handler is deployment code
  that owns its destinations and may follow a URL its API returned, and no
  agent program reaches it (`test/api-oauth.test.ts`).
- **A catalog served from cache does not prove credential health.** A revoked
  credential can still expose cached tools until a miss; calls and credential
  Tests reach the downstream.
- **Status reads never start authorization**, and discovery never starts
  recovery.
- **`close()` is idempotent and ordered**: admission pools, connector
  limiters, then the executor (`test/node.node.test.ts`).
- **Structural mistakes throw at construction**, including executors without a
  lifecycle brand; custom sandboxes opt in with `customExecutor` and own
  cleanup (`test/config.test.ts`, `test/registry.test.ts`).
- **The QuickJS child's IPC events arrive in the spawning request's context**,
  so host calls dispatch inside the running program's captured context.

## Evaluation notes

- A paired Worker evaluation of the host surfaces
  ([notes](https://github.com/zackbart/connecta/blob/5312f848427e23608927c65f33b267cd09536a4e/eval/baselines/notes-surface-decision-w5-1.md))
  is why native pools keep `execute_code` by default and the meta surface stays
  the default.
- Claude Code passes an MCP result through while its text totals at most
  50,000 characters; past that it substitutes a spill-file pointer and a
  2,000-character preview, and past twice `MAX_MCP_OUTPUT_TOKENS` it returns an
  empty error. Result previews and notices are laid out so the handle survives
  that cut.
- `test/skills-extension.test.ts` validates Skills extension results against a
  vendored ext-skills schema (`test/fixtures/ext-skills/`). The official
  conformance runner is an optional manual check: run
  `pnpm exec tsx scripts/skills-conformance.ts` after `build:operator-ui` and
  point the runner, installed outside the checkout with
  `--ignore-scripts`, at `http://127.0.0.1:39743/mcp`.
- `scripts/build-clerk-sdk.mjs` verifies the upstream Clerk version and source
  hash and regenerates the adapter; `check:clerk-sdk` checks freshness.
  Updating the SDK needs the real-SDK auth tests on Node and Workers. The
  build replaces the SDK's remote key loader with a call to the per-request
  `signingKey` and its PEM loader with a refusal, so the SDK's process-wide key
  map is dropped; `src/auth/clerk-signing-keys.ts` answers from each
  `clerkAuth` instance's own key set; the "Clerk signing keys" cases in
  `test/clerk.test.ts` drive the bundled SDK against a fake key endpoint.
