# Operating an endpoint

Use this guide as an agent connected to an existing Connecta endpoint. Setup
and credentials are the deployment operator's responsibility; use
[Deploying Connecta](./deploying.md) if you are that operator.
[All agent routes](./README.md) are in the index.

## Choose the call path

A [native pool](./meta-tools.md#native-tool-surface) lists individual operations.
Use your host's tool search, call a known operation directly, and follow its
repair or authorization handoff. Use `execute_code` for combined work when
listed; without code, page results through the listed `read_result` tool.

Meta endpoints expose six top-level tools. An effectively writable meta endpoint also lists `execute_read_code` unless `execute.readRoute` is disabled. Read [the tool table](./meta-tools.md#the-meta-tools)
for exact arguments and result envelopes. Follow the endpoint's supplied
instructions and `skills` usage guide for deployment-specific context.

| Work                                                     | Use                                                              |
| -------------------------------------------------------- | ---------------------------------------------------------------- |
| One known read, with usable arguments and a small result | `call_tool`                                                      |
| Discover, chain, combine or reduce reads                 | `execute_read_code` when listed, otherwise `execute_code`        |
| A program that writes                                    | `execute_code` on a writable endpoint within the caller's grants |
| One known write on a writable endpoint                   | `call_destructive_tool`                                          |
| Obtain connector instructions                            | `skills` with the returned guide name                            |
| Start an authentication handoff no error has given you   | `authorize_connector`, using the returned recovery action        |

Whether the endpoint is read-only or writable is part of its tool
descriptions. On a writable endpoint, programs and `call_destructive_tool` may
write within the caller's grants, and `execute_code` is annotated as a write;
the client controls approval. Search and describe mark visible writes that endpoint, pool, or connector policy refuses as `callable: false`. The native tool list excludes those writes. Calls to refused writes fail with `read_only_endpoint`. Tell the user about the restriction. A pool configured with exact `writes` grants can run the granted writes on a writable route, subject to connector policy. Honor the assigned endpoint and identity; do not change pool, identity, or `readOnly` to work around a refusal. See [refused writes](./meta-tools.md#refused-writes).
[Routing between the call surfaces](./meta-tools.md#routing-between-the-call-surfaces)
owns the full decision rules.

## Discover before guessing

Use two to four distinctive action/object terms for each operation, and name
the connector when it is obvious. Read `catalogErrors`, `absence`, classification,
and required inputs before selecting a result. An empty search may mean a
failed catalog or a service outside the caller's grants.

For normal reads, use `execute_read_code` when listed, otherwise `execute_code`. Keep discovery, calls, and reduction in one program when the
schemas suffice; return the answer rather than catalog matches. Use top-level
`search_tools` for catalog inspection or to find one known write on a writable
endpoint, then dispatch it with `call_destructive_tool`. An unfamiliar read
result may return a bounded sample for inspection before the next program.

Use the exact returned `address`, including punctuation. A TypeScript signature
is guidance for writing JavaScript; do not paste types into executable code.
If a schema is truncated or exact constraints matter, describe the address with
`format: "json"`. Read a returned `guide` through `skills` or
`connecta.skill` before relying on provider-specific conventions.
[Discovery context](./meta-tools.md#discovery-context) and
[guest search](./code-mode.md#connectasearch) define these results.

## Call, combine, and reduce

A program is one JavaScript `async` arrow expression. It has the `connecta`
guest API and captured console output, with no portable imports, filesystem,
network access, or credentials. Downstream calls return an envelope; read its
`data` rather than treating the envelope as the provider's result.

This illustrative tracker has a `list_issues` read accepting `state` and
returning `data.nodes`. Discover its address, call it, and group the identifiers
in one program:

```js
async () => {
  const page = await connecta.search({
    connector: "tracker",
    query: "list issues",
    safety: "readOnly",
  });
  if (page.catalogErrors.length || page.absence) {
    return { gap: page.catalogErrors, absence: page.absence };
  }
  const tool = page.tools.find(t => t.name === "list_issues");
  if (!tool) return { gap: "list_issues unavailable" };
  const { data, format } = await connecta.call(tool.address, {
    state: "started",
  });
  if (format !== "json" || !Array.isArray(data?.nodes)) {
    return { gap: "Expected a JSON issues collection" };
  }
  const byOwner = Object.create(null);
  for (const issue of data.nodes) {
    const owner = issue.assignee?.name ?? "unassigned";
    (byOwner[owner] ??= []).push(issue.identifier);
  }
  return byOwner;
}
```

`tracker.list_issues` is illustrative, not a built-in address. Discover the real
connector's schemas and pagination before adapting this program. Keep loops and
parallel work bounded. [Parallel calls](./code-mode.md#parallel-calls),
[results and projection](./code-mode.md#results-and-projection), and
[cancellation and limits](./code-mode.md#cancellation-and-limits) own those rules.

Discovery may label an output schema `observed`. It records field names and
broad types from successful reads in bounded runtime memory, with no scalar
values. Treat it as evidence, not a provider contract; handle missing fields.

## Large results and resources

MCP request bodies default to a 4 MiB limit on every endpoint. Deployment code
can set `admission.requests.maxBodyBytes`; `describeConfig()` reports its value
and source. An oversized body returns 413 before tool dispatch; see
[request admission and body limits](#request-admission-and-body-limits). Node returns pre-auth `503` either during shutdown or when an upload would exceed [`maxInFlightBodyBytes`](./deploying.md#start-on-node). Check whether the process was draining before adjusting the budget.

Direct calls may return a preview and a result handle. Page the handle through
`connecta.result` in a program using the returned offset and byte limits, or
reduce the data in the original program. Handles are short-lived and bound to
the admitted caller, endpoint/pool, and current grants. Never invent one or pass
it between identities. [Paging](./meta-tools.md#paging-with-connectaresult)
owns the envelope and expiry rules. Inside a program, a read up to 1 MiB arrives
whole. A run passes up to 4 MiB of such reads at once from its own memory, with no
result storage; operation history, when on, still records a row per page. Past that
bound, a read pages through the stash, as does a write's output too large to arrive
inline. Each process or isolate holds up to 4 MiB for every run its executor admits
at once ([`L6`](./code-mode.md#cancellation-and-limits)).

For resources, use the exposed resource inventory and `connecta.read`; do not
fetch an arbitrary URL. [Resource reads](./code-mode.md#connectaread) describe
which URIs may be read. Connector guides and native skills are described in
[skills](./meta-tools.md#connector-guides-and-skills).

## Recover without replaying a write

Read typed failures and their `nextAction`. An auth error that carries a link
says so in `nextAction.url`: give that link to the user unchanged and stop, with
no further call. Authorization recovery can point
to consent, operator credential setup, or deployment configuration. Discovery
and status do not begin consent on their own. Follow
[authorization recovery](./meta-tools.md#authorization-recovery),
[routing recovery](./meta-tools.md#routing-recovery), and
[argument recovery](./meta-tools.md#argument-recovery) for the specific failure.

A dispatched write is never automatically replayed. An ambiguous timeout may
mean the provider applied it; inspect state to check whether it took effect, or
ask for the missing decision, before any fresh call. [Retry semantics](./code-mode.md#retry-semantics) and
[writes](./code-mode.md#writes) describe program outcomes and write accounting.

## Read failure records

Failure logs and connector status report checked facts without downstream
error text. A failure record can include `httpStatus`, an integer from 100
through 599; status messages can include `with HTTP <status>`. Recorded status
is retained when a write's 401 had no mapped authorization verdict, when a Google write reports
an unknown outcome, and when a response exceeds the connector's byte ceiling.
If no answer was recorded, the field is absent. The status alone does not
prove whether a write took effect or permit replaying it.

For example, a `crm` write answered HTTP 503 can log `httpStatus: 503` while
its outcome stays unknown. Inspect the target before repeating the call.

## Request admission and body limits

Deployment code sets these under `admission` in `createConnecta`. Each value is
a whole number; one outside its bounds refuses construction with its
configuration path. `describeConfig()` reports each resolved request value
and its source under `limits.requests`, and the program pool under
`executor.admission`, which reads `"executor"` when the executor owns its pool.

| Setting                             | Default   | Bounds                                                                               |
| ----------------------------------- | --------- | ------------------------------------------------------------------------------------ |
| `admission.requests.concurrency`    | 16        | MCP requests served at once, deployment-wide                                         |
| `admission.requests.maxQueueSize`   | 32        | Requests waiting, first in first out across all callers; 0 refuses at once when full |
| `admission.requests.queueTimeoutMs` | 5,000     | Longest wait for a permit                                                            |
| `admission.requests.retryAfterMs`   | 1,000     | Retry hint on a capacity refusal                                                     |
| `admission.requests.maxDurationMs`  | 300,000   | Request lifetime from permit to the end of response delivery, at most 2,147,483,647  |
| `admission.requests.maxBodyBytes`   | 4,194,304 | MCP request body at `/mcp` and `/agent/<pool>`                                       |
| `admission.code.concurrency`        | 2         | Programs running at once; each also holds its request permit                         |
| `admission.code.maxQueueSize`       | 8         | Programs waiting                                                                     |
| `admission.code.queueTimeoutMs`     | 5,000     | Longest wait for a program slot                                                      |
| `admission.code.retryAfterMs`       | 1,000     | Retry hint on a program capacity refusal                                             |

An executor that implements `acquire()` owns its
own pool: `admission.code` is then ignored and construction logs a warning.

A request takes its permit before authentication and holds it until its
response body completes, the caller leaves, or `maxDurationMs` ends. The one
exception is a request whose `Mcp-Method` header names `subscriptions/listen`:
it takes no permit until its body is read after authentication, and a body that
confirms a modern listen never takes one and is answered HTTP 404 with JSON-RPC
`-32601`. Set `maxDurationMs` above the longest request the deployment serves, streaming responses
included. A queued program also holds its request permit while it waits.

The body bound applies after authentication and endpoint admission: a body
exactly at the cap proceeds, and past it Connecta stops reading and answers 413.
A `subscriptions/listen` request is classified from at most 64 KiB of its body,
or the body cap when smaller. Node's `listen()` buffers each body before
authentication with its own `maxBodyBytes` (also 4 MiB) and answers a plain 413;
to accept larger bodies on Node, raise both. A smaller platform or proxy limit
still wins.

Connecta's own refusals are JSON-RPC error bodies with `Cache-Control: no-store`:

| Refusal                             | HTTP | Code     |
| ----------------------------------- | ---- | -------- |
| Request capacity exhausted          | 503  | `-33001` |
| Server shutting down                | 503  | `-33002` |
| Request lifetime exceeded           | 504  | `-33003` |
| Pool missing or refused             | 404  | `-33004` |
| Origin or admitted access forbidden | 403  | `-33005` |
| Request or listen body too large    | 413  | `-33006` |

Authentication has its own fixed capacity, separate from these settings; see
[authentication capacity](./auth.md#authentication-capacity-and-ingress-limiting).
On Workers, keep the `enable_request_signal` compatibility flag so a client
that disconnects releases its permit; a request the runtime ends without
notice frees its permit at its deadline.

## Sample payload-free timing on Workers

Set `timingTraceSampleRate` in deployment code passed to `createConnecta`:

```ts
const app = createConnecta({
  // ...the deployment's connectors, storage, auth and executor
  timingTraceSampleRate: 0.1, // sample 10% of MCP requests; default 0 (off)
});
```

The rate must be a finite number from 0 through 1. Set 1 for a short diagnostic
window, then return it to 0. Sampling is independent of the caller's `diagnostics` argument. The Alchemy example enables Workers Logs by default. For production overrides, set `observability` on `Cloudflare.Worker` in `alchemy.run.ts`, for example `observability: { enabled: true, logs: { enabled: true } }`. In a separately Wrangler-managed deployment, set `observability.logs.enabled` in its deployment config. Cloudflare's own sampling may reduce captured records further. The configured logger receives
`connecta.timing` and one structured object when the MCP response body closes;
`logger: "silent"` suppresses these records too. Consume or close streaming
responses to finish their trace. An isolate-first-request flag means the first
MCP request that reaches tracing in that isolate, including unsampled requests;
it does not measure module boot.

Each version-1 record contains elapsed request time, the first-request flag,
weak-reference availability and aggregate operation families. Each family has
`count`, `durationMs`, `bytes`, `statements`, `items` and `absent` totals.
`catalog.accepted` counts complete accepted catalogs, serialized bytes and tools. Invocation
`catalog`, `admission`, `connector` and `result` durations reuse the existing
`diagnostics` segments. `catalog.cache.lookup` counts cache probes; `catalog.cache.hit` counts accepted
unexpired entries. Lookups without hits can include misses, expiry, invalid
entries or interrupted reads; they are not proof of live relisting.
`catalog.validated.hit`/`miss` report immutable validation reuse.
`catalog.decode` counts JSON decodes and their UTF-8 input bytes;
`catalog.validate` and `catalog.intake` count those stages without timing them.
These three count-only families always have `durationMs: 0`.
`catalog.chunks` records accepted chunk bytes and counts.
`catalog.store` counts catalogs the request published to storage, with their
serialized bytes and chunk count in `items`. A store the cache declined counts
under one `catalog.store.refused.<reason>` family, across every catalog method:
`zero_ttl` (the listing resolved to zero TTL; a positive `discovery.catalogZeroTtlSeconds` can make a `tools/list` response with `ttlMs: 0` eligible for reuse), `partial` (not a complete single-page result), `expired` (its expiry passed before publication), `fenced` (the entry's address, generation or credential no longer matches the listing) and `ended` (the request, listing or cache scope ended first). A zero-TTL refusal with no hits is consistent with repeat listings. For the same complete, cacheable tool catalog, expect a store on publication and a hit on a later lookup before expiry if the cache key and fences still match. The record aggregates all catalog methods and connectors.
`connector.mcp`, `connector.api` and `connector.custom` split the invocation
`connector` duration by the called connector's kind (`remoteMcp()`, `api()` or a
custom connector without one); each invocation records exactly one of them.
These counters do not identify a connector, owner or private/public partition.
Concurrent spans can overlap; do not sum them as wall time.
`memo.hit`, `memo.miss` and `memo.fresh` describe the request-read memo
(`absent` counts null values, not cache failures). `d1.read`, `d1.write` and
`d1.batch` count physical native D1 trips and SQL statements, including
failed attempts. Batch count is one trip; statements is the batch length.
All native D1 work carrying the request context shares these totals, including
admission, credential and catalog work. Comparing them with `catalog` duration
(the diagnostics `catalogMs` segment) does not isolate catalog storage.
Returned D1 bytes measure serialized application results, not Cloudflare's wire
encoding. Memo bytes measure UTF-8 stored values. Result bytes use the existing
invocation measurement. No keys, tool names, owner identity, arguments, results,
credentials or error text enter the record. Records retain totals only.

On production Workers, `performance.now()` advances only across I/O. Durations
are I/O-spanning elapsed observations, not CPU attribution: zero is ambiguous,
and CPU work can appear in a later I/O interval. D1 durations are therefore not
pure storage latency. Use counts, sizes, cache outcomes and the isolate-first-request
flag to compare warm direct and one-call program requests with the same catalog.
For per-invocation CPU, use Workers' invocation telemetry field
[`$workers.cpuTimeMs`](https://developers.cloudflare.com/workers/observability/query-builder/).
Deeper attribution requires [CPU profiling](https://developers.cloudflare.com/workers/runtime-apis/performance/).

Only work carrying the MCP request's native context contributes D1 counters;
standalone operator/background or custom Promise adapter work is outside that
request trace. Sampling does not add reads, change TTLs, bypass generation or
credential fences, or start authorization.

For example, query a ten-minute window for a neutral Worker `assistant` (replace
the millisecond timestamps with the window you need):

```sh
cf --profile assistant o11y telemetry query \
  --query-id 00000000-0000-4000-8000-000000000001 \
  --view events --limit 100 \
  --timeframe-from 1793700000000 --timeframe-to 1793700600000 \
  --parameters-order-by-value count --parameters-order-by-order desc \
  --parameters-calculations '[{"operator":"count","alias":"count"}]' \
  --parameters-filters '[{"key":"$workers.scriptName","operation":"eq","type":"string","value":"assistant"}]'
```

Select `connecta.timing` messages in the returned events and inspect their
structured operation totals. Use the profile belonging to your deployment.
The example reads telemetry only; it changes no Worker settings. The [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/) is an alternative.

The example passes CLI dry-run validation; server acceptance has not been verified.
Use `--dry-run` to validate the request locally without querying telemetry.
