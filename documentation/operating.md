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
Where `download_result` is listed, it [saves a stored result](./downloads.md)
to a file instead of paging it into context.

Meta endpoints expose seven top-level tools, plus `execute_read_code` on an
effectively writable endpoint unless `execute.readRoute` is disabled.
[The tool table](./meta-tools.md#the-meta-tools) has exact arguments and
envelopes, and [routing between the call surfaces](./meta-tools.md#routing-between-the-call-surfaces)
the full decision rules. Follow the endpoint's instructions and `skills` guide
for deployment context.

- One known read with usable arguments and a small result: `call_tool`.
- Discover, chain, combine or reduce reads: `execute_read_code` when listed,
  otherwise `execute_code`.
- A program that writes: `execute_code` on a writable endpoint.
- One known write on a writable endpoint: `call_destructive_tool`.
- Connector instructions: `skills` with the returned guide name.
- An authentication handoff no error has given you: `authorize_connector`.
- A connector whose tools you have a specific reason to believe just changed:
  `refresh_catalog`, never as a routine step ([catalog refresh](./meta-tools.md#catalog-refresh)).

Tool descriptions say whether the endpoint is writable; the client controls
approval. Writes refused by endpoint, pool or connector policy are
`callable: false` in search and describe, absent from native lists, and fail
with `read_only_endpoint`: tell the user about the restriction. Honor the
assigned endpoint and identity; never change pool, identity or `readOnly` to
work around a refusal ([refused writes](./meta-tools.md#refused-writes)).

## Discover before guessing

Search with two to four distinctive action and object terms per operation,
naming the connector when obvious. Read `catalogErrors`, `absence`,
classification and required inputs before choosing a result; an empty search
may mean a failed catalog or a service outside the caller's grants. Connectors
in `staleListings` and entries with `stale: true` do have tools listed, from an
older catalog: carry on, since calls check the live one.

Keep discovery, calls and reduction in one program when the schemas suffice,
and return the answer rather than catalog matches. Use the exact returned
`address`. A TypeScript signature guides your JavaScript; do not paste types
into code. If a schema is truncated or exact constraints matter, describe the
address with `format: "json"`. Read a returned `guide` through `skills` or
`connecta.skill` before relying on provider conventions. An `observed` output
schema is evidence from earlier reads, not a contract; handle missing fields.
[Discovery context](./meta-tools.md#discovery-context) and
[guest search](./code-mode.md#connectasearch) define these results.

## Call, combine, and reduce

A program is one JavaScript `async` arrow expression with the `connecta` guest
API and captured console output, and no imports, filesystem, network or
credentials. Downstream calls return an envelope; read its `data`. For an
illustrative `tracker` connector with a `list_issues` read returning
`data.nodes`:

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

Discover the real connector's schemas and pagination before adapting it, and
keep loops and parallel work bounded
([parallel calls](./code-mode.md#parallel-calls),
[results and projection](./code-mode.md#results-and-projection),
[cancellation and limits](./code-mode.md#cancellation-and-limits)).

## Large results and resources

MCP request bodies are limited to 4 MiB by default; see
[request admission and body limits](#request-admission-and-body-limits). On
Node, a pre-auth `503` means shutdown or an upload over
[`maxInFlightBodyBytes`](./deploying.md#start-on-node); check whether the
process was draining before adjusting the budget.

Direct calls may return a preview and a result handle. Page it through
`connecta.result` in a program with the returned offset and byte limits, or
reduce the data in the original program. Handles are short-lived and bound to
the admitted caller, endpoint or pool and current grants; never invent one or
pass it between identities ([paging](./meta-tools.md#paging-with-connectaresult)).
Inside a program a read up to 1 MiB arrives whole, and a run holds up to 4 MiB
of such reads in memory; larger reads and large write outputs page through the
stash ([`L6`](./code-mode.md#cancellation-and-limits)).

For resources, use the resource inventory and `connecta.read`, never an
arbitrary URL ([resource reads](./code-mode.md#connectaread),
[skills](./meta-tools.md#connector-guides-and-skills)).

## Recover without replaying a write

Read typed failures and their `nextAction`. An auth error with a link carries
it in `nextAction.url`: give that link to the user unchanged and stop, with no
further call. Discovery and status never begin consent on their own. Follow
[authorization](./meta-tools.md#authorization-recovery),
[routing](./meta-tools.md#routing-recovery) and
[argument recovery](./meta-tools.md#argument-recovery) for the specific failure.

A dispatched write is never automatically replayed. An ambiguous timeout may
mean the provider applied it: inspect state, or ask for the missing decision,
before any fresh call ([retry semantics](./code-mode.md#retry-semantics),
[writes](./code-mode.md#writes)).

## Read failure records

Failure logs and connector status report checked facts without downstream
error text. A record can include `httpStatus` (100–599), and status messages
can say `with HTTP <status>`. The status is kept when a write's 401 had no
mapped authorization verdict, when a Google write reports an unknown outcome,
and when a response exceeds the connector's byte ceiling; it is absent when no
answer was recorded. The status alone never proves whether a write
took effect or permits replaying it: a `crm` write logged with
`httpStatus: 503` can still have an unknown outcome, so inspect the target
before repeating it.

## Request admission and body limits

Deployment code sets these under `admission` in `createConnecta`. Each is a
whole number; one outside its bounds refuses construction, naming its path.
`describeConfig()` reports each resolved request value and its source under
`limits.requests`, and the program pool under `executor.admission`, which reads
`"executor"` when the executor manages its own pool.

- `admission.requests.concurrency` (16): MCP requests served at once,
  deployment-wide.
- `admission.requests.maxQueueSize` (32): requests waiting, first in first out
  across callers; 0 refuses at once when full.
- `admission.requests.queueTimeoutMs` (5,000): longest wait for a permit.
- `admission.requests.retryAfterMs` (1,000): retry hint on a capacity refusal.
- `admission.requests.maxDurationMs` (300,000, at most 2,147,483,647): request
  lifetime from permit to the end of response delivery. Set it above the
  longest request served, streaming responses included.
- `admission.requests.maxBodyBytes` (4,194,304): MCP request body at `/mcp`
  and `/agent/<pool>`.
- `admission.code.concurrency` (2), `maxQueueSize` (8), `queueTimeoutMs`
  (5,000), `retryAfterMs` (1,000): the program pool. A running or queued
  program also holds its request permit. An executor that implements
  `acquire()` owns its own pool: `admission.code` is then ignored with a
  warning.

A request takes its permit before authentication and holds it until its
response body completes, the caller leaves, or `maxDurationMs` ends. The
exception is a request whose `Mcp-Method` header names `subscriptions/listen`:
it takes no permit until its body is read after authentication, and a body
confirming a modern listen never takes one and is answered HTTP 404 with
JSON-RPC `-32601`.

The body bound applies after authentication and endpoint admission: a body at
the cap proceeds, and past it Connecta stops reading and answers 413. A
`subscriptions/listen` request is classified from at most 64 KiB of its body,
or the cap when smaller. Node's `listen()` buffers each body before
authentication under its own `maxBodyBytes` (also 4 MiB) and answers a plain
413, not a JSON-RPC body; to accept larger bodies on Node, raise both. A smaller platform or proxy limit still wins.

Connecta's refusals are JSON-RPC error bodies with `Cache-Control: no-store`:

| Refusal                             | HTTP | Code     |
| ----------------------------------- | ---- | -------- |
| Request capacity exhausted          | 503  | `-33001` |
| Server shutting down                | 503  | `-33002` |
| Request lifetime exceeded           | 504  | `-33003` |
| Pool missing or refused             | 404  | `-33004` |
| Origin or admitted access forbidden | 403  | `-33005` |
| Request or listen body too large    | 413  | `-33006` |

Authentication has its own fixed capacity
([authentication capacity](./auth.md#authentication-capacity-and-ingress-limiting)).
On Workers, keep the `enable_request_signal` compatibility flag so a
disconnecting client releases its permit; otherwise the permit frees at its
deadline.

## Sample payload-free timing on Workers

Set `timingTraceSampleRate` (0 through 1, default 0) in `createConnecta`:

```ts
const app = createConnecta({
  // ...the deployment's connectors, storage, auth and executor
  timingTraceSampleRate: 0.1,
});
```

Use 1 only for a short diagnostic window, then return it to 0. Sampling is
independent of a caller's `diagnostics` argument. The configured
logger receives `connecta.timing` with one structured object when the MCP
response body closes (`logger: "silent"` suppresses it); consume or close
streaming responses to finish a trace. The Alchemy example enables Workers
Logs; to override, set `observability` on `Cloudflare.Worker` in
`alchemy.run.ts`, such as `observability: { enabled: true, logs: { enabled: true } }`,
or `observability.logs.enabled` in a Wrangler-managed config. Cloudflare's own
sampling may drop records.

A record holds totals only: elapsed time, an isolate-first-request flag (the
first MCP request reaching tracing in the isolate, sampled or not, so an
unsampled request can take it; not module boot) and operation families,
each with `count`, `durationMs`, `bytes`, `statements`, `items` and `absent`.
No keys, tool names, identities, arguments, results, credentials or error text
enter it, and sampling changes no caching, fences or authorization.

- `catalog.*`: accepted catalogs, cache lookups and hits, validation reuse,
  decodes, chunks and stores. A declined store counts under
  `catalog.store.refused.<reason>`: `zero_ttl`, `partial`, `expired`,
  `fenced` or `ended`; a positive `discovery.catalogZeroTtlSeconds` lets a
  `tools/list` answer with `ttlMs: 0` be reused. Lookups without hits are not
  proof of live relisting.
- `connector.mcp`, `connector.api`, `connector.custom`: invocation time by
  connector kind.
- `memo.hit`, `memo.miss`, `memo.fresh`: the request-read memo.
- `d1.read`, `d1.write`, `d1.batch`: physical D1 trips and statements for all
  work carrying the request context, admission and credentials included.

On production Workers `performance.now()` advances only across I/O, so
durations are I/O-spanning observations, not CPU time, and concurrent spans
overlap. Compare counts, sizes and cache outcomes; for CPU use
[`$workers.cpuTimeMs`](https://developers.cloudflare.com/workers/observability/query-builder/)
or [CPU profiling](https://developers.cloudflare.com/workers/runtime-apis/performance/).

To read records for a Worker `assistant` over a ten-minute window, using your
deployment's profile and replacing the millisecond timestamps with your
window:

```sh
cf --profile assistant o11y telemetry query \
  --query-id 00000000-0000-4000-8000-000000000001 \
  --view events --limit 100 \
  --timeframe-from 1793700000000 --timeframe-to 1793700600000 \
  --parameters-order-by-value count --parameters-order-by-order desc \
  --parameters-calculations '[{"operator":"count","alias":"count"}]' \
  --parameters-filters '[{"key":"$workers.scriptName","operation":"eq","type":"string","value":"assistant"}]'
```

Select the `connecta.timing` messages. `--dry-run` validates the request
without querying.
