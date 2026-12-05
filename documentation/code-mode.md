# Code mode — the guest API contract

The `execute_code` contract: capabilities, results, failures, retries, limits,
and activity. Specified in prose first, implemented second.

Two executors implement it: QuickJS in a Node child process and `workerExecutor()`
from `@zackbart/connecta/worker` around upstream `DynamicWorkerExecutor` on Workers.
Divergence is a bug unless explained in [Executor exceptions](#executor-exceptions);
a third executor is implementable from this document alone.
[`PRINCIPLES.md`](https://github.com/zackbart/connecta/blob/main/PRINCIPLES.md) states the invariants,
[`meta-tools.md`](./meta-tools.md) owns the top-level tool contract, and clause
identifiers (`A1`, `E3`, …) are stable and cited by [Verification](#verification).

## Task routes

For normal endpoint work, start with [Operating an endpoint](./operating.md).
Use this reference for exact guest behavior or executor implementation.
[Agent index](./README.md) routes other work.

| Task                                         | Sections                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wire a shipped or custom executor            | [Deploy-time capability](#deploy-time-capability), [executor requirements](#what-an-executor-must-implement), [exceptions](#executor-exceptions) |
| Write a portable program                     | [Program form](#the-program), [addresses](#addressing), [guest functions](#the-surface)                                                          |
| Discover and call tools                      | [Search](#connectasearch), [describe](#connectadescribe), [call](#connectacall), [parallel calls](#parallel-calls)                               |
| Page results, load skills or read resources  | [Result and skill](#connectaresult-and-connectaskill), [read](#connectaread), [projection](#results-and-projection)                              |
| Emit incremental output                      | [emit](#connectaemit), [emitted output](#emitted-output)                                                                                         |
| Handle errors, writes, or cancellation       | [Errors](#errors), [retries](#retry-semantics), [limits](#cancellation-and-limits), [writes](#writes), [activity](#activity)                     |
| Change the contract or check executor parity | [Verification](#verification), then the tests indexed by clause                                                                                  |

Clause IDs remain stable, including retired IDs. Check current behavior against
source and the verification table; do not reuse a retired clause to introduce
new behavior.

## Deploy-time capability

The `executor` passed to `createConnecta()` is required. The
[meta-tool surface](./meta-tools.md#the-meta-tools) is defined in the meta-tool
reference. Construction fails when the
executor is missing, and the removed deployment-level `surface` option is rejected rather than
ignored ([#273](https://github.com/zackbart/connecta/issues/273)), as are the
pause-only `execute.resumableWrites` and `execute.pausedRunTtlSeconds`
([#672](https://github.com/zackbart/connecta/issues/672)).

On Node, install the optional `quickjs-emscripten` peer and use the package's
QuickJS subpath:

```ts
import { createConnecta } from "@zackbart/connecta";
import { quickJsExecutor } from "@zackbart/connecta/quickjs";

createConnecta({ executor: quickJsExecutor(), readOnly: false /* connectors, auth, storage… */ });
```

`quickJsExecutor()` runs each program in a fresh QuickJS context inside a pooled Node child process. It recycles the child when required by timeout or teardown, and enforces CPU, wall-time, memory, stack, queue, result, log, and IPC bounds.
Keep `@zackbart/connecta/quickjs` external in server bundles so the child entry
stays on disk. The [Node template](../templates/node/README.md) has the full setup.

On Workers the Worker Loader is the sandbox; Dynamic Workers require the Paid plan:

```ts
import { workerExecutor } from "@zackbart/connecta/worker";

createConnecta({ executor: workerExecutor({ loader: env.LOADER }), readOnly: false /* … */ });
```

`workerExecutor` accepts `loader`, optional `timeout` (50 s by default, `L3`), and optional `admission`. It passes `loader` and `timeout` to the upstream executor. Its admission defaults
are two active runs, eight queued runs, a 40-second queue deadline (which leaves a
queued run time inside the response ceiling, `L3`) and a one-second `retryAfterMs` hint. `admission` replaces all
four: `{ concurrency, maxQueueSize, queueTimeoutMs, retryAfterMs? }`, where an
omitted `retryAfterMs` equals `queueTimeoutMs`. The pool belongs to the executor
instance, so a Worker that builds one per isolate bounds each isolate, not the
deployment or a caller: concurrent requests that land on one isolate share its
slots, and requests on other isolates do not count. Lease release disposes RPC
and loader handles independently of guest settlement. `bindings`, `modules`, or
`globalOutbound` violate `P2`.
The [Worker example](../examples/worker/README.md#code-mode) has the full setup.

Keep the Worker's optional peer. Unbranded executors throw, including bundled upstream copies.
Shipped executors carry a non-enumerable `Symbol.for("connecta.executor")` version/lifecycle brand.
Custom sandboxes import `customExecutor` from `@zackbart/connecta`, then configure
`executor: customExecutor(myExecutor, { lifecycle: "self-managed" })`. They own guest termination
and cleanup at budget exhaustion, cancellation, and deadlines; the wrapper only delegates methods.

## What an executor must implement

The Promise provider/result seam is declared in the installed `dist/types.d.ts`. Custom implementations
also need the lifecycle wrapper above; structural compatibility alone is insufficient.

```ts
interface Executor {
  readonly name?: string;                       // what /health and doctor report
  readonly deadlineMs?: number;                 // the run's wall-clock deadline (`L3`)
  execute(code: string, providers: ExecutorProvider[]): Promise<ExecuteResult>;
  close?(): void | Promise<void>;
  readonly maxReadBytes?: number;               // whole-read ceiling, default 1.5 MiB (`S11`)
}

interface ExecutorProvider {
  name: string;                                              // a global's name
  fns: Record<string, (...args: unknown[]) => Promise<unknown>>;
  prelude?: string;                       // host-authored guest code, not model input
}

interface ExecuteResult {
  result: unknown;      // the program's resolved value
  error?: string;       // set instead of result when the run failed
  failure?: { name: string; line?: number; call?: CallErrorDetails;
    timeout?: { elapsedMs: number; deadlineMs: number } };
  logs?: string[];      // captured console output, in call order
}
```

Connecta passes exactly one provider, named `connecta`. An executor must:

1. **Expose each provider as a guest global** whose properties are its `fns`,
   called with the program's arguments and awaited. Connecta supplies `search`,
   `describe`, `call`, `read`, `result`, `skill`, `budget`, and `emit`; the prelude also
   binds the guest's `skills` alias to `skill`. Connecta also supplies
   `unawaited`, which the built-in prelude calls at most once, after a
   program read a result field off an unawaited call, whether it then failed or finished. It spends no host call;
   the host admits one notice per run and ends the run with `budget_exceeded`
   on any further call, so a bridge that exposes it directly gains no
   uncounted round trips.
2. **Evaluate `prelude` after the provider globals exist and before the
   program.** It is trusted host code that installs the immutable namespace
   and waits for emission acknowledgements. Capture runner intrinsics first;
   privileged initialization must be single-use.
3. **Marshal values as JSON** both directions (`P3`), and reject a host call
   whose function is not an own property of `fns` — the guest can ask for
   inherited members too.
4. **Return, never throw, for a failed program.** Set `error` and leave
   `result` undefined. Rebuild a rejected host `InvocationFailure` as a guest
   Error with `code`, `retryable`, and `details`, and retain its identity in
   executor-owned state. If that same Error escapes the program, return its
   typed details in `failure.call`. A wrapped or copied Error is `program_error`.
   Construct outcomes through the host-owned RPC return or QuickJS host bridge,
   never by parsing guest stdout, prints, returned values, or thrown look-alikes.
   No secret held in the guest realm authenticates anything. Guest module
   specifiers must not resolve runner internals, including dynamic imports.
   For compilation failures, return `failure: { name, line? }`. For a sandbox
   timeout, add `failure.timeout: { elapsedMs, deadlineMs }`.
5. **Capture `console.log`, `console.warn`, and `console.error`** into `logs` in
   call order (`R5`), bounding what it retains.
6. **Bound the guest**: wall clock, memory, stack, and CPU (`L3`, `L5`), within
   `P2`/`X5`. Settle `execute()` on your own deadline; connecta stops waiting
   at `execute.watchdogMs` and reports the sandbox unresponsive (`L3`). Expose
   that deadline as `deadlineMs`, a positive whole number of milliseconds, below
   `execute.watchdogMs`, so connecta can end reads before it and state it in the
   tool description. Without it, reads end only just before `execute.watchdogMs`,
   so a slow one can leave a slower program no time to finish.
7. **Grant no ambient authority.** Never use `eval` or `node:vm`: sandboxing
   supplements connecta's boundary; every capability arrives through `fns`.

Optional `AdmittingExecutor.acquire()` returns a once-executed lease for bounded
admission (`L7`); otherwise connecta uses `withExecutorAdmission`. `close()` handles
shutdown. `/health` and `connecta doctor` report `name`, falling back to the
constructor name, which minifiers may rewrite. [Emission](#emitted-output) is
another provider function (`M8`).

## The program

**P1.** A program is one JavaScript `async` arrow expression, evaluated once;
its resolved value is the result. Before either executor sees it, `execute_code`
removes trailing semicolons (and retains comments) so parenthesized evaluation
works on both. `async () => 1; 2` is still more than one expression. The host
also recovers one JavaScript fence, even when prose surrounds it, `export default`
around an async arrow, or one named `async function` declaration with simple
parameters. The result remains one async arrow. Multiple fences, extra
statements, and bare statement bodies are outside host recovery. QuickJS may
wrap a bare body when driven directly; that is outside the portable contract.

**P2.** The only capabilities in the contract are `connecta.search`,
`connecta.describe`, `connecta.call`, `connecta.read`, `connecta.result`, `connecta.skill`, `connecta.budget`, `connecta.emit`, and `console.log` /
`console.warn` / `console.error`, captured and returned. Anything else a runtime
exposes is outside the portable contract and must not be used. QuickJS grants
none of it. A loader-only Dynamic Worker denies external egress and filesystem
access and keeps its environment maps empty, but exposes the globals and runtime
builtins in `X5`. Denied egress does not stop a read tool's own arguments from
carrying data. `execute_read_code` uses the same guest API and applies the [read-program refusal rules](./meta-tools.md#read-programs) before dispatch. An explicit `read-repeatable` override can admit a source write because the deployment accepts repeats.

**P3.** Values cross the host bridge as JSON: arguments must be
JSON-serializable and results arrive as plain JSON. A value outside JSON — a
cycle, a `BigInt`, a function, a class instance — never round-trips; it either
ends the run with an error or is converted lossily, executor's choice (`X9`).

**P4.** Nothing survives an execution: no module scope, cache, or scratch
storage carried to the next program, and no request-bound object outliving its
request. Within one execution, host calls share one downstream request scope.
`S9`'s output observation is host-owned catalog metadata, not guest memory — a
later program receives a labeled field/type schema through discovery, never a
prior value or object.

**P5.** Plain JavaScript only; TypeScript syntax is a syntax error. Portable
code does not import: QuickJS blocks imports, Dynamic Workers expose the `X5`
runtime modules, and neither exposes `require`.

**P6** pinned a run's clock and randomness so a paused program could replay;
it left with replay ([#672](https://github.com/zackbart/connecta/issues/672)).
`Date.now()` and `Math.random()` are the runtime's own again, and the id stays
retired. QuickJS still runs with `TZ=UTC`, so local time matches a Dynamic
Worker's (`X5`).

## Addressing

**A1.** A tool has one canonical address, `<connectorId>.<toolName>`, exactly as
discovery returns it. Call it with `connecta.call(address, args)`. Punctuation
is preserved; no JavaScript identifier conversion takes place.

**A2.** Connectors create no guest globals, so an id resembling a JavaScript
builtin, or one that would collide after sanitization, stays usable through its
canonical address. The tool description lists connector IDs within its byte budget, skipping grant-only entries and counting additional entries that do not fit. It may show titles, purposes, account labels and a fetch instruction for required guides. Use search or describe to discover the visible tools and their guides. See [discovery context](./meta-tools.md#discovery-context). Clauses A3–A5
belonged to shortcut dispatch and stay retired; nothing reuses those ids.

## The surface

Eight functions: `search`, `describe`, `call`, `read`, `result`, `skill`, `budget`, and `emit`,
plus `skills`, an undeclared alias bound to the same host function as `skill`.
All return awaitable values; emission also works without `await`. The namespace
has no inherited members. Unknown properties are undefined, and calling them
fails as a guest `TypeError`. The host also dispatches only own members of `fns`.

### connecta.search

```js
const page = await connecta.search({
  query: "pipeline run job logs",   // 2–4 distinctive action/object terms
  connector: "ci",                  // load one obvious connector, not every catalog
  safety: "readOnly",               // or "approvalRequired" / "all"
  limit: 8,                         // 1–100, default 8
  offset: 0,
  fullDescriptions: false,
  includeSchemas: "typescript",     // default; or "json" / "compact"
  includeSchemaKeys: true,          // default true in code mode
});
```

**S1.** Returns the same flat page as top-level `search_tools`:
`{ catalogErrors, tools, total, offset, limit, hasMore }`, plus `nextOffset`
when more remains and `matchMode: "partial"` when no tool matched every term.
Read `catalogErrors` and any `absence` before selecting a tool. `absence` is
present only for an explicit `connector` scope that names no configured
connector, or an unscoped query that names a recognized service no configured
connector serves. `catalogErrors` also reports unasked and stale catalogs. `stale: true` means returned rows come from the last complete catalog. `not_asked` without `stale` means this search did not obtain that connector's listing. Scope the next search with `connector` to ask it directly, respecting any provider wait in the recovery guidance. See [lexical discovery](./meta-tools.md#lexical-discovery). Catalog failures
carry recovery actions at the top of the page; an absent service returns no
lookalikes. Both paths use only the caller's endpoint/pool and grants. Ranking is
[lexical discovery](./meta-tools.md#lexical-discovery)'s, and rows expose
neither lexical scores nor per-result coverage. A non-browse search groups identical tool rows and lists alternative addresses in `alsoOn`. The exact address or a named account takes precedence as the primary row, with
`accountUnspecified: true` when
[no account of the product was matched](./meta-tools.md#lexical-discovery). An
empty or whitespace-only query browses; non-empty input with no ASCII lexical terms returns no tools plus
bounded no-match analysis in `queryAnalysis`; mixed input searches with its
ASCII terms. When a query names an account whose catalog did not answer, its error comes first and fallback rows of the same product carry `namedAccountUnavailable: { connector, code, retryAfterMs? }`. Search with `connector` set to that account before selecting a tool. Search offers no ready call on another account of that product. See the account example in [lexical discovery](./meta-tools.md#lexical-discovery).

The first page may also carry `readyCalls`: complete operation reads to pass
unchanged as `connecta.call(entry.address, entry.args)`
([fully determined operations](./meta-tools.md#discovery-context) only).

Each entry carries `address`, `name`, `classification`, and, when they apply,
`description` and the requested schemas (`signature` only in the TypeScript
format). Fields that do not apply are omitted, so test optional fields before
reading them. Rows carry no `annotations`; `connecta.describe` returns them.
`description` is the one-sentence
[summary](./meta-tools.md#lexical-discovery), with `descriptionTruncated: true`
when text was left out. Default summaries apply to reads and writes that no route in the scope can run; `fullDescriptions: true` returns the original text. See [lexical discovery](./meta-tools.md#lexical-discovery) for the separate full-write paging budget. The optional `connectors` map contains facts for primary rows, `alsoOn` addresses and ready calls, keyed by connector ID, with optional `title`, `account`, `guide` and `guideSummary` fields. A scoped miss can instead include `queryAnalysis.guide`. An output shape learned under `S9`
also carries `outputSchemaSource: "observed"`; provider declarations carry no
source marker.

Programs default to `includeSchemas: "typescript"`: each row carries one
`signature` string for its input and available output, labeled
`schemaFormat: "text"`, with `inputKeys`, `requiredInputKeys`, and `outputKeys`
for code to check. A signature is about half the bytes of the JSON rows.
Explicit `includeSchemas: "json"` returns `inputSchema` and available
`outputSchema` as JSON Schema values, labeled `schemaFormat: "json"`, and
`includeSchemas: "compact"` returns compact strings labeled `schemaFormat: "text"`.
Compact shapes omit property prose and put required fields first, under these
bounds:

| Bound                | Value                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Rendered shape       | 1,024 UTF-8 bytes each                                                                                                              |
| Work per shape       | 2,000 visits across schema nodes, property and required names, literal values, any constraint-free retry, and its key-only fallback |
| Each enum node       | 256 of those bytes                                                                                                                  |
| Resolved `$ref` text | reused within one walk                                                                                                              |

About three near-cap enum nodes therefore coexist while the final quarter stays
for surrounding syntax, and above 1,024 bytes the global fallback applies.
Exhausted work yields `unknown /* truncated */`; a capped enum preserves whole
values before `unknown` plus an exact omitted-value count; an empty enum renders
as `never` and small enums stay complete. Either cap sets `inputSchemaTruncated`
or `outputSchemaTruncated`, and a shape-wide cap stays structurally valid with
`unknown` types plus `/* truncated */`. Compound forms share those bounds:
`prefixItems` renders as a tuple with the declared `items` rest, an `unknown[]`
rest when open, or no rest when `items` is false; `dependentSchemas` and
`if`/`then`/`else` keep the base shape plus `/* conditional */` and set the
truncation flag; `$dynamicRef` resolves a same-named definition like `$ref`, and
an unresolved one becomes `unknown` with the flag. For omitted exact constraints
use `format: "json"` or JSON search.

`includeSchemas: "typescript"` spends those same bounds on a different
rendering: one `signature` string in place of `inputSchema` and
`outputSchema`, reading `(args: { runId: number }) => Promise<Run>` for the
`data` value `connecta.call` returns. It is documentation for the program's author —
the program itself is still JavaScript, and a type annotation copied into it
is a syntax error (`P5`). Truncation keeps compact's flags and
turns what compact would print as a name or raw JSON into a marked `unknown`;
an observed output opens with `/* observed, not declared */`. The dialect and
its degradation rules are specified once, under
[TypeScript signatures](./meta-tools.md#typescript-signatures), and the
signature is byte-identical to the one `search_tools` returns.

**S1a.** `connector` loads only the named catalog; omit it only when the
integration is ambiguous. `safety: "readOnly"` selects stored read verdicts;
`"approvalRequired"` selects stored write verdicts; omitted or `"all"` selects
both. Search and describe rows carry `classification`. These filters grant no
authority and change no call admission decision. On a read-only endpoint or connector,
and for a read-only pool's write its `writes` does not grant, search and describe
list the write with `classification: "write"` and `callable: false` (`W12`,
[refused writes](./meta-tools.md#refused-writes)); calling it is refused with
`read_only_endpoint`. Calling a name the scope's catalog lacks is `unknown_tool`,
whose message there says search lists refused writes with `callable: false`
([meta-tools](./meta-tools.md#argument-recovery)).

**S2.** A requested object schema carries `inputKeys`, `requiredInputKeys`
(declared properties only), and `outputKeys`: the names the rendered schema
shows, ready to check before building arguments. Select on inputs, truncation,
safety, and outputs rather than lexical rank, and use `outputKeys` instead of
guessed roots. A non-object schema — a union, an array, an unresolvable `$ref` —
carries no lists rather than empty ones, because absent means "read the schema"
where `[]` would claim the tool takes no fields. The lists come from the walk
that renders the compact schema, so a top-level `$ref` resolves and an `allOf`
composes. A zero-input object keeps `inputKeys: []` and `requiredInputKeys: []`;
an output object with no declared properties omits `outputKeys`; a truncated
schema omits the corresponding list. `search_tools` carries the same metadata
whenever schemas are requested, and `includeSchemaKeys: false` buys the bytes
back.

**S3.** Invalid discovery arguments and a row too large to return throw;
byte-limited pages shrink instead, so a program that needs the complete result
must follow `nextOffset` while `hasMore` is true. `invalid_args` covers a `limit` outside 1–100, an `offset` that is not a non-negative integer,
a supplied `query` that is not a string, and a `connector` over 512 UTF-8 bytes
— refused whole, since a clipped scope names a different connector. Omitted
`offset` starts at 0; omitted `query` browses. Guest search fits its serialized flat page within 256,000 UTF-8 bytes. Top-level `search_tools` uses 36,000 UTF-8 bytes to choose a compact page, keeping the first row whole even when it exceeds that budget if the complete MCP envelope fits within the separate 256,000-byte ceiling. A first row or fixed page metadata that cannot fit can produce `result_too_large`. See [search pagination](./meta-tools.md#lexical-discovery). Each error carries a correction
hint and the stable `code`, `retryable`, and `details` fields (`E1`).

### connecta.describe

```js
const one = await connecta.describe({ address: "ci.get_run" });
const many = await connecta.describe({
  addresses: ["ci.get_run", "ci.get_job_logs"],  // ≤ 100
  format: "json",                                // default; or "compact" / "typescript"
  fullDescriptions: false,
});
```

**S4.** Defaults to JSON Schema values with `schemaFormat: "json"`.
Explicit compact schemas and TypeScript signatures have `schemaFormat: "text"`.
Returns `{ tools }` in order, one entry per address; one bad address
never fails the whole call. An unknown address or failed catalog returns `error`
plus typed `errorDetails` (`code`, `message`, `retryable`). Misses carry a
route-aware `nextAction`, a close miss may add three canonical `suggestions`,
and catalog authorization failures carry recovery metadata as described in E1. Other catalog failures add only `retryAfterMs` when known. Each failed entry
clamps its caller-authored `address` to 512 UTF-8 bytes with an `…` marker, and
entry order correlates a clipped address with its request; successes keep
canonical addresses. More than 100 addresses is `invalid_args`, and the same
256,000-byte ceiling applies. `description` is the tool's full text. One call
returns at most 32 KiB of UTF-8 full description text in address order; an entry
that does not fit in what remains gets the search summary, with
`descriptionTruncated: true` when that summary leaves text out, and a later,
shorter entry may still fit. Summaries have their own allowance and spend none of
that budget: each is at most 160 UTF-16 code units, at most 480 UTF-8 bytes, so
100 addresses return at most 80,288 bytes of description text.
`fullDescriptions: true` lifts the budget, leaving the ceiling. Compact describe keeps property prose within a
separate 8,192-byte UTF-8 shape cap and shares search's 2,000-visit budget; a
capped shape sets `inputSchemaTruncated` or `outputSchemaTruncated`, and
`format: "json"` gives the exact schema. `format: "typescript"` returns a
`signature` instead of both schema fields, under the same 8,192-byte cap per
half with property prose as JSDoc. A success whose output shape came from
`S9` carries `outputSchemaSource: "observed"`, and a TypeScript signature also
says so inside its `Promise<…>`.

### connecta.call

The published `GuestApi` type describes the supplied global for editors.
The `execute_code` description declares a compact subset of it inline: argument
shapes that match what `GuestApi` accepts, result fields it returns, and no
others. `result` is declared with both forms: `{ all: true }` returning the
whole non-paged `Data`, and the paging options returning
`{ text, hasMore, nextOffset? }`. Authored emit blocks are the exact variants `M1` accepts;
forwarded blocks are the native variants from `result.content`. It also
states that search and describe return objects rather than arrays, that a row with
`guideRequired` needs its connector guide first (only when a visible connector has
a guide; advisory, since nothing blocks the call), and that a call result over 1 MiB returns a paged handle whose hint should be followed. A paged handle is readable through `connecta.result` when it carries a `resultId`. If the ID is absent, follow its guidance and read a write's target to verify the outcome. An oversized return includes `resultId` and `nextAction` only when retained (`R2`, `R4a`). Every public function except `budget` and `emit` spends a host call (`L4`); passing the limit ends the program with nothing returned, even under `Promise.allSettled` (`M7`). `GuestApi`'s `emit` takes no paged handle, which the
host refuses. Programs still use plain JavaScript.

```js
const { data: run, format } = await connecta.call("ci.get_run", { runId: 42 });
// Equivalent: connecta.call({ address: "ci.get_run", args: { runId: 42 }, timeoutMs: 30_000 })
```

**S5.** Takes a canonical address, optional arguments, and optional
`{ timeoutMs }`; the object form is `{ address, args?, timeoutMs? }`. A malformed
signature fails with `invalid_args` and both exact signatures, before discovery.
Normally returns `{ data, format: "json" | "text" }`. Oversized values may return
a `format: "paged"` handle for `connecta.result`, as described in `L6` below.
When the connector declares an `account`, the result also carries
`account: { product, label, address? }` beside `data`, set by Connecta and never by
the downstream, so a program calling several accounts of one product can report
which one each result came from. Pages read later with `connecta.result` and errors
thrown inside a program omit it.
MCP `toolResult` or
`structuredContent` is JSON; all-text content is JSON when it parses, otherwise
text. API string values are text, other API values are JSON. Check `format`
before treating `data` as an object. A downstream `isError` throws.

An inline MCP result containing image, audio, resource, or resource_link blocks
also exposes `content?: GuestNativeBlock[]`, even when `data` comes from
`structuredContent` or `toolResult`. `data` keeps its existing shape.
`connecta.emit(result)` forwards all native blocks; iterating `result.content`
and calling `connecta.emit(block)` forwards selected blocks. Both forward the
host-retained originals, so guest edits do not change native output. Results
over the 1 MiB inline cap return paging handles without native content; page
and reduce them as described in `L6`. If only the native presentation is too
large or its transfer fails, `data` stays intact and `contentResult` carries
its paging handle or an unavailable-paging notice for presentation that exceeds
bounded traversal limits or is cyclic. When a result ID exists,
`connecta.result(result.contentResult)` pages the original MCP envelope;
`emit(result)` refuses with `result_too_large`.

**S6.** Every call goes through the same catalog, fail-closed read-only
predicate, admission, credential containment, timeout classification, health
accounting, and activity recording as an ordinary meta-tool call. The predicate
and config decide whether a call runs or is refused (`E4`, `W12`); nothing a
program does decides it. The sandbox is an additional containment layer, not a
second implementation of the boundary, and nothing a program does widens what
it can reach.

### connecta.result and connecta.skill

**S11.** L6 governs whether `connecta.call` returns inline data or a paged handle. An explicit `connecta.result` page returns only its requested byte window. `{ all: true }` has the stored-byte ceiling below. R2 separately bounds the final return's serialized characters.

`await connecta.result(handleOrId, { all: true })` returns the whole stored value
as `{ data, format }`, for one host call however many transfer pages it takes
(`L6`). A handle's `valueFormat` decides the format. JSON that won't parse, as when redaction replaced a number, throws an ordinary guest `Error` without a host verdict and says to page instead.
A bare id parses as JSON when it can, and is text otherwise, so pass the handle when
the difference matters.
`all` takes no other option; `{ all: false }` is ordinary paging. Each transfer
page takes the same bindings, rechecks and deadline as an explicit page: a result
its run did not publish (`R4a`) fails with its usual code, and a slow page is a
catchable `timeout`.

The read ceiling is 1.5 MiB of the stored UTF-8. `quickJsExecutor()` scales it by
`cpuTimeMs / 250`, at most 2 MiB and at most a sixteenth of `memoryLimitBytes`:
parsing a value and using it costs CPU and heap in proportion to its size. The Dynamic Worker
uses 1.5 MiB; Miniflare read 16 MB without failing, but that says nothing about
production isolate limits. A custom executor may set `maxReadBytes` lower. The host reads the first page from storage and checks its total size. If it exceeds the ceiling, the call spends one host call and throws catchable `result_too_large` with the size and ceiling. The guest receives no page or transfer continuation. Page with `{ offset }` and keep only what you need from each page.

Reading whole leaves the stash in place: read it again, page it, or return the id.

`await connecta.result(handleOrId, { page?, offset?, maxBytes? })` reads a stashed direct-call
or program-call result bound to the admitted subject, principal, endpoint/pool, request origin,
connector, and tool. It returns
`{ resultId, offset, bytes, totalBytes, hasMore, nextOffset?, format: "text", text }`.
Offsets and sizes are UTF-8 bytes. Pages obey the original call's inline cap
and a 32 KiB bridge ceiling. `page` is zero-based and mutually exclusive with
`offset`; keep `maxBytes` fixed while incrementing pages. Nominal page windows
are at least four bytes wide and align both edges to UTF-8 boundaries.
Follow `nextOffset`, reassemble inside the program, and return a reduced value.
Before returning a page, the host rechecks its binding and current authentication, grants and pool membership. For retained call output, a retained or current served-write classification requires current write access to the address, including any exact grant. Catalog-only dependencies require current visibility (`R4`). Binding
mismatches, revoked access, and old entries without bindings are `not_found`, as
are unknown or expired ids; a storage failure is `unavailable`. IDs are random UUIDs.
The `get_result` meta-tool is removed.

`await connecta.skill(name)` resolves the same URI, compatibility name, or bare
connector id as top-level `skills`, within the admitted connector view; built-in
names stay reserved (see
[meta-tools](./meta-tools.md#connector-guides-and-skills)). It reads the
registry behind native `skills/get` and `resources/read`, including opted-in
downstream skills. It returns `{ name, format: "text", text }`, where a local
guide's `text` omits the frontmatter native readers receive; an unknown name is
`not_found`. It also
accepts the top-level tool's `{ name }` object, and `connecta.skills` is an
undeclared alias of `connecta.skill` with the same host-call accounting, because
models copy the `skills` tool's shape into programs. Any other argument is
`invalid_args`, with a message naming `connecta.skill("usage")`.

`await connecta.skill(name, { file })` returns one file the skill's manifest
lists, by its relative path, as `{ name, format: "text", text }`; the
top-level tool's `{ name, file }` object works too. A path the manifest does not
list, or one with `..`, a leading `/`, a backslash or an empty segment, is
`not_found`; a file that is not UTF-8 text is `unsupported_capability`. Source
skill names and the file rules are in
[deployment skill sources](./meta-tools.md#deployment-skill-sources).

### Parallel calls

**S7.** Use `Promise.all` for independent calls when any failure should fail the
program, or `Promise.allSettled` to retain every outcome in input order. Both
use the same per-call admission, host-call budget, deadlines, and activity path
as sequential calls. There is no separate batch size or result contract.

**S8.** A rejected promise retains the caught error's `code`, `retryable`, and
`details`. Project those fields before returning — an `Error` object is not a
JSON result contract.

**S9.** A successful call classified as a read whose provider declared no
`outputSchema` passively learns one from the unwrapped result. The observation
keeps field names and broad JSON types only — no arguments, scalar values, raw
results, code, credentials, or errors — and property names may be user-authored.
Objects stay open, every field stays optional, and discovery labels the shape
`outputSchemaSource: "observed"` so a model cannot mistake runtime evidence for
a provider contract. Later observations merge fields and types in a
process-local 256-entry LRU; a provider declaration always wins. Inference stops
at depth 6, 128 schema nodes, 48 properties per object, 32 inspected array
items, and 128 UTF-8 bytes per property name; `__proto__`, `constructor`, and
`prototype` names are discarded. A tool definition over 64 KiB or an observed
schema over 16 KiB is ignored. An entry expires after 24 hours and carries the
exact serialized tool definition, so a changed catalog entry, process restart,
or isolate eviction starts cold. A failed call or failed result-processing step
learns nothing, and any observation failure is discarded without changing a
successful call. No discovery read, timer, refresh, background job, or storage
adapter executes or persists work for this cache: the result-sampling refusal in
[#282](https://github.com/zackbart/connecta/issues/282) stands.

### connecta.read

```js
const resource = await connecta.read(
  "resource://docs/" + encodeURIComponent("docs://manual/start"),
);
return resource.contents.map(content => content.text);
```

**S10.** Reads a downstream resource through a configured connector that
implements `readResource`. The routing URI is exactly
`resource://<connectorId>/<encodeURIComponent(downstreamUri)>`, at most 8,192
UTF-8 bytes. The downstream URI must have a scheme and no control characters.
Encode it once, including any path, query and fragment. Bare URLs, malformed
encoding, routing userinfo, ports and extra routing query or fragment fields
fail with `invalid_args`. Remote MCP connectors first load the complete,
paginated resources and URI-template inventories through the same host-auth
partitioned catalog cache. The decoded URI must exactly match an advertised
resource or match an advertised URI template. An unmatched URI fails with a
fixed `not_found` message before any downstream read. Template matching keeps
the scheme and authority fixed and supports bounded RFC 6570 scalar and list
expansions, including prefix modifiers and safe multi-segment `{+path}` and
`{/p*}` paths. Variables cannot supply authority, backslashes, dot segments,
a scheme change, query delimiters, controls or Unicode format characters,
including through repeated percent encoding. Initial percent encoding and
UTF-8 decoding stay strict. Later decoding layers preserve literal percent
signs produced by `%25` while checking every remaining `%HH` escape. The
matcher scans forward to the
leftmost following literal without backtracking. Adjacent expressions and
literals that the preceding expression can contain are refused with
`resource_template_ambiguous`. Matching all templates is capped at 262144
combined template and URI characters per read, with
`resource_match_budget_exceeded` beyond that bound. Operator status retains
each typed refusal once, without URI or template text. Mixed exploded
composites remain unsupported.
Connecta passes an admitted decoded URI as an opaque MCP `resources/read`
argument to the configured endpoint. It never fetches that
URI or creates a connector from it.

Resources are protocol reads on read-only and writable endpoints alike. A read
requires the whole connector on the endpoint: plain `/mcp`, or a pool whose
`tools` list the connector id. A pool listing only exact `connector.tool`
addresses authorizes no resources. An absent, hidden or tool-restricted connector fails with `unknown_address`. An admitted connector without a resource reader fails with `unsupported_capability`. The URI and extra arguments cannot select a
different credential owner or downstream subject. Personal credentials come
from the admitted principal, just as they do for tool calls.

The return is the downstream JSON `{ contents }` result, with text or base64
blob entries and available metadata. It is not unwrapped or JSON-parsed. After credential redaction, text from a downstream skill resource gets an origin label naming the connector. Use [native skill resources](./meta-tools.md#native-skills-extension) when you need the bytes covered by the skill manifest.
Every read spends one shared host call and uses the connector's call admission
with `toolName: "resources/read"` and `args: { uri: downstreamUri }`. One deadline
covers admission and dispatch; cancellation ends the wait and releases its
permit. Reads share the execution's downstream request scope. They make one
attempt, bypass response caching, and never start authorization. A downstream
resource miss is `not_found`; a mid-call input request is
`input_required_unsupported`. Other failures use the existing typed error
contract, including credential recovery. Values and failures cross the same
credential redaction boundary as `call`. Diagnostics use the fixed operation
name `read`; resource URIs and bodies enter no activity or diagnostic record.
This function exposes no resource listing, template discovery, subscriptions
or upward proxy to programs. The native upward `resources/read` route serves [skill resources](./meta-tools.md#connector-guides-and-skills).

### connecta.emit

```js
const badge = await connecta.call("assets.get_badge_image", {});
connecta.emit(badge);
// Or: for (const block of badge.content ?? []) connecta.emit(block);
```

The rich-output channel, delivered after the JSON envelope on success. Its
clauses are [Emitted output](#emitted-output) (`M1`–`M10`).

### connecta.budget

```js
async () => {
  const contacts = [];
  let cursor;
  do {
    const { hostCallsLeft, msLeft } = await connecta.budget();
    if (hostCallsLeft < 1 || msLeft === 0) return { contacts, nextCursor: cursor };
    const { data } = await connecta.call("crm.list_contacts", { cursor });
    contacts.push(...data.contacts);
    cursor = data.page.hasMore ? data.page.nextCursor : undefined;
  } while (cursor);
  return { contacts };
};
```

Reports what this run has left, so a loop can return partial results itself
before the terminal budget stop (`L4`). Its clause is `L9`.

## Errors

**E1.** There are three error channels. Host rejections retain their typed classification whether caught or uncaught. Guest-side failures such as whole-result JSON parsing have no host verdict when caught and become `program_error` if uncaught. Host-call budget exhaustion ends the host run and blocks host
access (`L4`); Workers guest computation may continue briefly until teardown (`X3`).

| Channel                                                                   | Shape                                                              | Typed? |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------ |
| A caught Connecta host failure                                            | `Error` with `message`, `code`, `retryable`, `data`, and `details` | yes    |
| An uncaught **tool, resource or discovery** failure, as the model sees it | `{ error: { code, message, retryable, … } }` with `isError`        | yes    |
| Program or execution failure (`E5`, `E6`, a bridge bound in `L6`)         | `{ error: { code, message, retryable, details? } }`                | yes    |

Both executor bridges rebuild typed host rejections as guest Errors and retain
their identity in executor-owned state (`X11`). `message` stays human text, capped at 2,000
JSON-serialized characters including quotes and a `… [truncated]` marker when clipped,
and cut only between tokens.
`code` and `retryable` are the stable branch fields; `data` and `details` carry the same host
classification, which fits 3,700 serialized characters. Optional recovery metadata
that would exceed that bound is omitted whole, preserving `code`, `message`,
`retryable`, and `retryAfterMs`, because a clipped recovery address or argument
describes a different call. This covers `call`, `read`, `search`, `describe`, `result`, `skill`, `emit`, and
write and emitted-output budgets. Program-authored errors use `program_error`; code must never
parse error prose. An `unavailable` classification may add `details.host`, an
HTTP(S) origin of at most 253 UTF-8 bytes, and `details.code`, a validated
network errno, undici transport code, or `timeout` of at most 32 bytes; neither
enters activity.

On hosts without URL elicitation, `connecta.call` auth failures carry `recovery`,
`nextAction`, and the handoff in `error.data`, also exposed as `error.details`.
An OAuth handoff includes `authorizationUrl` and `instructions`; operator
credential recovery includes `operatorUrl`, declared credential fields, and
instructions. `connecta.search` catalog errors and `connecta.describe`
`errorDetails` carry the same fields. When an auth error includes a handoff, give
it to the user or operator. One program run reuses one handoff per connector,
including concurrent call and catalog errors. Errors never request a forced
restart. Use `authorize_connector` for an explicit connection or a fresh link.
URL-elicitation hosts retain their existing flow.

**E2.** The taxonomy: `retryable` is what connecta reports, `Y3` what a program
may do. A provider maps each downstream failure to the code that tells the
caller what to do next, and never invents a cause it was not told.
The table lists the codes a program commonly sees. Codes owned by one
mechanism are specified with it: `resource_template_ambiguous` and
`resource_match_budget_exceeded` with resource reads above; the
`executor_*` admission codes in `E5`; `destructive_tool_requires_approval` with
direct calls; and `input_required_invalid`, `input_required_limit`,
`downstream_oauth_required`, `oauth_revocation_failed`,
`provider_permission_denied`, and `auth_replay_refused` in
[meta-tools](./meta-tools.md). Each of those is non-retryable except
`executor_overloaded`.

| Code                         | Raised when                                                                                                                                                                                                                                                                                  | `retryable`                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `unknown_address`            | no visible connector owns the tool address or grants the resource reader                                                                                                                                                                                                                     | false                          |
| `unsupported_capability`     | an admitted connector has no resource reader                                                                                                                                                                                                                                                 | false                          |
| `unknown_tool`               | the connector has no such tool                                                                                                                                                                                                                                                               | false                          |
| `read_only_endpoint`         | a program on a read-only endpoint or connector attempted a write (`E4`)                                                                                                                                                                                                                      | false                          |
| `auth_required`              | the credential is missing, expired, or rejected                                                                                                                                                                                                                                              | false                          |
| `invalid_args`               | arguments or discovery bounds were rejected                                                                                                                                                                                                                                                  | false                          |
| `not_found`                  | the downstream answered and the resource is not there — the one code that says skip this id rather than stop, raised only where the provider tells absence from a permission gap                                                                                                             | false                          |
| `conflict`                   | the provider reported a conflict, such as a stale base version. For a known refusal, re-read and reapply the intended change using the current base. `current` may report up to 20 whole-number fields. With `writeOutcome: "unknown"`, reconcile the whole write before making a fresh call | false                          |
| `input_required_unsupported` | a downstream asked for input; a read gets `nextAction` for the equivalent direct call, a write is an unknown outcome (`writeOutcome: "unknown"`) to reconcile before any fresh call                                                                                                          | false                          |
| `rate_limited`               | the downstream reported a rate limit                                                                                                                                                                                                                                                         | true                           |
| `unavailable`                | the downstream is down or unreachable; optional sanitized `details.host` and `details.code` describe the transport failure without paths, queries, credentials, or provider prose                                                                                                            | true                           |
| `timeout`                    | a call or sandbox deadline expired; details may include `operation`, `stage`, `elapsedMs` and `deadlineMs` for elapsed timing, or `remainingMs` and `minimumMs` for dispatch-floor refusals; at `run deadline`, `write gate` or `dispatch gate`, it was not sent (`L3`)                      | per operation                  |
| `program_error`              | guest JavaScript failed; `details.name`, `line`, and a fixed repair hint describe it                                                                                                                                                                                                         | false                          |
| `cancelled`                  | the run ended while this call was in flight (`E5`)                                                                                                                                                                                                                                           | false                          |
| `connector_call_failed`      | anything else the connector threw                                                                                                                                                                                                                                                            | typed verdict, otherwise false |
| `catalog_lookup_failed`      | the connector's catalog could not be loaded                                                                                                                                                                                                                                                  | per cause                      |
| `result_processing_failed`   | Connecta could not process the result after a completed call; the downstream call may already have applied (`L3`)                                                                                                                                                                            | false                          |
| `result_too_large`           | a discovery response or a whole result read exceeded its byte bound                                                                                                                                                                                                                          | false                          |
| `result_not_retained`        | paging a result its run did not publish (`R4a`): rerun a read, never repeat a write                                                                                                                                                                                                          | false                          |
| `budget_exceeded`            | the run exhausted a host-call, write, or emitted-output budget                                                                                                                                                                                                                               | false                          |
| `write_outcome_unknown`      | a program write was sent and no answer proves whether it applied; `unknownWrites` says how each failed, and none is sent again (`W9`)                                                                                                                                                        | false                          |
| `executor_failed`            | the executor returned a malformed result or failed outside the guest program                                                                                                                                                                                                                 | false                          |

**E3.** `auth_required` carries the same recovery envelope as `call_tool`:
`connector`, `operation`, `recovery` (`oauth`, `operator_config`, or
`unavailable`), a `nextAction` carrying the handoff as
[authorization recovery](./meta-tools.md#authorization-recovery) describes, and a `retry`
sentence. A program cannot recover credentials — only an operator can — so stop
and let the failure reach the model. An auth error on a call that may have run without proof it is safe to replay, a write of unknown outcome or a read sent without a fresh classification, is marked `reconciliationRequired: true` before the program sees it, and its handoff says to re-read the target. If the final error has `writes.unknown > 0`, `writeOutcome: "unknown"` or `reconciliationRequired: true`, read the write's target and reconcile before any fresh write. If the error carries a handoff URL and instructions, give them to the operator. An unavailable handoff carries `nextAction: { action: "contact_operator" }` with its repair in `instructions`. When no handoff is attached, meta and native endpoints keep `nextAction: { tool: "authorize_connector", arguments: { connector } }`; give the URL and instructions it returns to the operator. Never replay a program with successful or unresolved writes. After recovery, an individual read may be retried when its guidance permits.

**E4.** Endpoint and connector write policy is described in W12. A policy refusal uses `read_only_endpoint` before validation and dispatch and carries no next action for that write. Generated code cannot change the endpoint or mint capabilities; approval belongs to the client.

**E5.** Failures of the _execution_, not of a call, never appear inside the
guest: admission rejection (`executor_overloaded`, retryable, with
`retryAfterMs`), cancellation (`executor_cancelled`), shutdown
(`executor_closed`), deadline expiry, an executor that never settles (`L3`),
and sandbox crashes end the run and reach
the model as an error result. One seam: a host call still in flight when the run
is cancelled fails with `cancelled`, catchable on the way out but never worth
acting on (`Y3`). When shutdown tears down a program that had already started,
accepted blocks are reported as discarded under `M4`; a failure before execution
started carries no discard fields. A returned `error` field is a failure even
when empty. An empty string reports `program_error` with
`Program Error: Execution failed without an error message.` A failed run's
`error.message` is at most 4,096 characters as a JSON string; a longer one is
cut before a token and ends `… [truncated]`.

**E6.** A guest `TypeError`, `ReferenceError`, syntax error, invented API, or
program-authored throw is `program_error`. `details.name` is a bounded engine
error name; `details.line` is the source line when the runtime supplies one,
otherwise null. `message` is `Program <name>: <engine message>`, naming the
error once even when an executor reports a prefixed message. Fixed hints repair
imports/require/filesystem access, shadowed `connecta`, invented globals such
as `callTool`, and a missing `await`. Detection is at runtime, never from
source: the Promise each `connecta.*` call except `emit` returns has
non-enumerable getters for result fields (`data`, `format`, `content`, `tools`,
`catalogErrors`, `total`, `text`, `resultId`, `hasMore`, `nextOffset`, `hostCallsLeft`, `writesLeft`, `msLeft`). Reading
one before `await`, as in `connecta.call(...).data` or
`const { tools } = connecta.search(...)`, returns undefined as before and sets
a per-run flag. The prelude reports the flag through the uncounted `unawaited`
host function before the program's outcome crosses. A failed program's hint is
`connecta.* returns a Promise; await it`; a program that still finished carries
the same words in `note` (`R1`). Awaiting, `then`, `Promise.all`, and
`Promise.allSettled` never read those fields. A `TypeError` whose message says a
value is not a function or not iterable, or reports a property read on undefined
or null in QuickJS (`cannot read property 'x' of undefined`, `cannot read
property of undefined`, including `'Symbol.iterator'` from iteration) or V8
(`Cannot read properties of undefined (reading 'x')`) wording, gets `If that
value came from connecta: search and describe return { tools }; call returns
{ data, format }.` when the program's text outside comments uses
`connecta.search`, `describe` or `call`. The hint is a conditional reminder, not
a diagnosis: the host does not work out which value was undefined, so a program
that reads its own data and fails gets the same words. A fixed pattern over the
message selects it, and nothing from the message or the program enters a
pattern or the hint. A syntax error in source that does not start
as a program says `Pass one expression: async () => { ...; return answer; }.`
Hints are fixed text; no program source, field name, or value enters them.

An unchanged uncaught host error retains its classification through Error
identity. A new error containing its message is a new program error. Copied
public `code`/`details`, printed text, and returned outcome-shaped objects carry
no authority. Host-call counts stay in host state. The guest JSON codec, Object
prototype, and Promise prototype are immutable. Promise race and species are
protected too. Host completion uses captured intrinsics so guest edits cannot
change bridge decoding or async return adoption. Worker guest modules contain
only the user callback and an import helper limited to runtime builtins.
Relative and other guest module imports cannot reach runner code. Trusted
wrappers and preludes remain outside the guest's lexical scope, and privileged
initialization is single-use. A separate private runner module captures and
freezes its references before the guest module evaluates, including the guest
namespace initializer. The entrypoint imports that runner before its guest
dependency. Before loading, the adapter parses the assembled guest export and
requires exactly one expression with no additional statements. Normalized
multi-statement bodies remain one async arrow expression.
Program diagnostic fields are bounded before transport, including escaped text;
a large custom error name cannot turn a failure into a truncated success.

**E7.** `retryable` for `unknown_address`, `unknown_tool`, and
`read_only_endpoint` is pinned false, never inferred from an
address containing `503`, `429`, or `temporar`. For unresolved tool addresses and missing tools, the first two carry
`nextAction: { function: "connecta.search", arguments: { query, connector?, includeSchemas: "compact" } }`
— scoped discovery keyed to the surface the caller has, since a program cannot
call `search_tools`. For resource routing see S10; when an admitted connector has no reader, the operator must configure one. The message, the derived `query`, and a failed describe
entry's `address` clamp caller-authored text to 512 UTF-8 bytes with an `…`
marker, because those values land in both the text content and
`structuredContent`, where an invented 50 KB address would produce a refusal far
past the deployment's result cap. A clipped address still identifies the mistake
by its position; a short one is exact and untagged.

**E8.** A remote MCP tool whose advertised schema rejects the call fails before
provider dispatch with `invalid_args`, carrying every bounded
`{ path, expected, received? }` finding, one corrected `example` when it can be
built, and the same scoped `function: "connecta.search"` recovery every other
in-program miss gets ([argument recovery](./meta-tools.md#argument-recovery)).
A declared property reports the constraint that failed, never the validator's
duplicate `additionalProperties` branch; a truly undeclared property reports
the accepted keys. Unsupported schemas pass through; unrecognized provider
prose remains `connector_call_failed`.

## Results and projection

**R1 (verdict: projection stays explicit).** A program's return reaches the model
unchanged except for `R2`'s size guard. Connecta does not summarize or select
fields. Program-authored projection saved bytes; host heuristics could drop
deliberately returned fields. Helpers need [#222](https://github.com/zackbart/connecta/issues/222)
evidence that programs fail to project.

A program that finished with nothing to read looks like nothing happened, and a
write inside it must not run again. When `result` is absent and nothing was
emitted, the response carries a fixed `note`. After a write:
`Program returned nothing. Its writes were already sent. Do not rerun it, even with a fix: read their targets in a new program.`
After reads only: `Program returned nothing, though its calls ran. Add a return.`
With no calls: `Program returned nothing and made no host calls. Add a return.`
A returned `null` is a return. An unawaited read (`E6`) puts its await hint in
`note` even beside a value, followed by the write sentences when a write was sent.

**R2.** The boundary is `execute.maxResultChars` serialized characters, shared
with emitted text: 24,000 (~6k tokens) by default, configurable from 4,000 to
1,000,000. Raise it when agents need large results whole and the model's
context can afford them, since every paging round trip costs a model step.
The response carries a return twice (text content and `structuredContent`),
and Connecta has no response-size limit of its own, so the client's limits
apply; `admission.requests.maxBodyBytes` bounds request bodies only. Claude Code,
for one, passes at most 50,000 characters of text and can reject a larger result
with no content (see [truncated direct-call results](./meta-tools.md#truncated-direct-call-results)),
so keep the cap below what every client of the deployment accepts. Redaction scans the whole envelope once, so its cost grows with the cap.
The cap does not change stash paging: pages still obey the stashed call's
`maxResultBytes` and the 32 KiB bridge ceiling.
A direct read over its cap may answer with a [preview](./meta-tools.md#previews-of-reads-over-the-cap)
whose `nextAction` is a program: it loops `connecta.result` over the retained
result, parses it, and ends in a line the agent edits to reduce it. Editing that
line and running it costs one host call per page, and a result it could not walk
within `maxHostCalls` gets no preview. See S11 and L6 for call transfers and explicit result pages.
If the host refuses the program, the rest of that result can't be read, and the
notice says to narrow the read or say what was not read.
When the stash retains an oversized return as compact JSON through the same result store as direct calls, the returned notice carries `truncated`, `resultId`,
`totalBytes`, `hint`, `nextOffset: 0`, and an executable `nextAction`. Within the
read ceiling (`S11`), that program reads the return whole with
`connecta.result(id, { all: true })` and marks where to reduce it; as written it
returns a prefix that fits, so running it unedited cannot overflow again. Past the
ceiling it pages. Both use a size of `floor((maxResultChars - 1024) / 6)` bytes, so
the output fits the next program's return even when every byte escapes to six
characters (3,829 bytes by default), at most the stashed call's `maxResultBytes`
and the 32 KiB bridge ceiling; direct-call notices page at the same size. It also
retains `totalChars` and a bounded `preview`.
The recovery action and hint precede the preview, so clients that spill results
after the first 2,000 characters retain the handle and the instruction.
If retention fails, R4a describes the preview fallback. Small returns pass through unchanged; Connecta does not select fields.

**R3.** Truncation is a _successful_ result. The program completed and its full
return can be paged without running it again when the response provides an ID and the seal publishes it (`R4a`). Prefer filtering or reducing reads
before returning them. If the run completed a write, the notice opens with
"This write already ran: do not call it again to see its result."
This warning uses host accounting for writes completed in this run. Paging an
earlier write result does not count as a new write.

**R4.** Program returns share direct-call stash envelopes, 15-minute expiry,
aggregate capacity charges, and credential redaction before persistence.
Their pages bind the admitted subject, principal, endpoint/pool, origin, and
all contributing tool calls, resource and skill reads, and catalog metadata.
Downstream skill and resource dependencies require a whole-connector grant.
Local guides and catalog dependencies require visibility of the contributing connector or tool, even
when the metadata describes a write on a read-only endpoint.
Caught call failures retain that connector visibility when catalog loading or
tool resolution fails. Recovery messages listing configured connectors or
local guides retain visibility of those contributors too.
Search guidance retains its referenced connectors even when no tool matches,
including connectors named by id or title and identities summarized as an
additional count. Scoped guides and summaries, absence rosters, and catalog
errors retain their contributing connectors as well.
Search counts, ranking, and term analysis retain every searched connector,
including matches outside the returned page or beyond the requested offset.
Each page rechecks its binding and current authentication, grants and pool membership. For retained call output, a retained or current served-write classification requires current write access to the address, including any exact grant. Catalog-only dependencies require current visibility. Reading a stash inside a program carries
its dependencies forward to any new return stash. The page cap is the smallest
of the deployment cap and contributing connectors' effective `maxResultBytes`.
Fully read-only endpoints cannot page served-write results. A UUID is a handle, never a grant.

**R4a.** A run's retained results are unreadable from other requests by default.
One becomes readable only after its bytes pass the run's final secret set, including
any credential or private argument registered after they were stored. This covers
every result the run stashes: oversized `connecta.call` reads and writes, reads
transferred through the stash without showing a handle (`L6`), and an oversized
return. A read transferred from the run's memory is never stored, so it has nothing
to seal. An id the program places in its return value, its error or a later call's arguments is covered alike.
Executors do not take part, so QuickJS, Worker and custom executors behave the same.

Each entry's first chunk, which a reader needs, stays in memory until the run ends,
and paging inside the run reads it from there. Every way a run answers then seals.
Sealing starts no further host calls, then waits for the run's host calls and the
request's credential reads to finish, so its secret set is final. Only then does it
write first chunks. An entry the set has not grown past is written with no other
storage work. After growth, its stored bytes are read back and checked, in stored
form and structurally, so JSON-escaped, URL-encoded and base64 forms and a form split
across text blocks are found. An entry with no match is written unchanged. An entry
whose JSON was serialized from a typed array, `Buffer`, `DataView` or `ArrayBuffer`,
including one a `toJSON` holds or returns, is not read back and stays unreadable
after growth, since those bytes are checked only while still binary. Stored bytes are
never rewritten, so
`totalBytes` and any offset issued during the run stay valid in later runs.

An entry that was not written stays unreadable: it matched the final set, a read-back
or write failed, or work was still pending at the response's answer-by time, which
is `execute.watchdogMs` plus a margin of at most 2 seconds. None of these publishes
anything first and withdraws it later. The run's response carries a `note` that
paging such an id may fail and to rerun the read. With a write's output among
them, the note instead says that some retained output may be unavailable in a later
run, to read the write's target to verify its outcome, and to repeat only confirmed
reads, never the write. Paging it from a later request fails with
`result_not_retained`, `retryable: false`: a read's message says to rerun, and a
write's says its output is not retrievable and not to repeat it. That answer comes
from a marker holding the entry's binding and no bytes. If storing the marker fails,
the id answers `not_found`. Cancellation starts no marker or cleanup; storage expiry
reclaims the chunks. An available write result can be processed inline or paged with its retained handle during the original run. A missing handle or failed seal can leave the full output unavailable. Read the write's target if you need to verify what happened. Never resend the write to recover output.

A direct `call_tool`, `call_destructive_tool` or native tool's stash has no later
call in its request to wait for, so its bytes pass that request's set when stored,
and no seal applies. A direct call in a different request shares no secret set
with it: a credential first used there never checks an earlier direct entry, just
as it never checks that earlier call's inline output.

If paging is unavailable because the stash is full, storage fails, or text
cannot round-trip as UTF-8, the successful return keeps the existing bounded
`{ truncated, preview, totalChars, hint }` fallback. Its hint explains that
paging is unavailable. For reads, narrow or project the query and reread JSON as needed. For writes, read the target to verify the outcome. Never rerun a write to recover its output.
JSON serialization preserves lone surrogates as escapes, so ordinary
JSON-returning programs can page them losslessly.

**R5.** `console.log`, `console.warn`, and `console.error` are captured in call
order and returned as one `logs` string whose JSON form, escapes and
truncation marker included, is at most 4,000 characters. Logs survive program failure through either a returned error
result or a thrown error carrying `logs: string[]`. QuickJS streams captured
entries to its parent and preserves the received prefix on cancellation,
shutdown, deadline termination, child crashes, and IPC failures (`X4`). How a
non-string argument renders is not contract (`X4`). At terminal host-call
budget exhaustion, QuickJS returns its streamed prefix; a Dynamic Worker
has no host log stream and cannot supply logs from its suspended guest (`L4`).

**R6.** Every run returns `hostCalls: { attempted, admitted, succeeded, failed }`,
including admission failure, cancellation, budget refusal, and code-size refusal.
Calls include search, describe, call, read, result, and skill. `emit` has separate budgets.
An abandoned host call counts as failed when the run ends; guest catches do not
change the counts. These numbers are outside the program's returned `result`.
`diagnostics: true` adds the existing payload-free timing block. Emitting adds
`emitted: N` and its content blocks.

**R7.** Diagnostic timing separates admission, provider setup, total executor
wall time, catalog work, and connector work. Catalog and connector values are
cumulative, so parallel work can exceed executor wall time. Each used operation
kind (`search`, `describe`, `call`, `read`) gets one aggregate with count, failures,
duration, returned serialized bytes, and catalog/connector time.

**R8.** Diagnostics contain measurements and fixed operation names only: no
addresses, arguments, results, code, credentials, logs, or raw errors. Result
sizes are numbers, never previews. The collector exists only for the opted-in
request; it is not activity, a session, or a stream.

**R9.** On success or failure, `calls` appears when at least one `connecta.call` reached call logging. A call enters the log after its form and string address are accepted and before its timeout value is checked. Use `hostCalls` for all counted provider attempts, including malformed calls and the first over-budget attempt. Each entry is
`{ address, outcome, durationMs }` in the order the calls started, plus `resultId`
as described below. It holds no arguments, values or error text, and it sits outside
`diagnostics` (`R8`) and outside the `maxResultChars` envelope. Other host calls
(`search`, `describe`, `result`, `read`, `skill`) are not listed.

- `address` is the canonical `connector.tool` when the call was dispatched or
  succeeded. For a call refused before dispatch, including an unknown or hidden
  address, it is the program's own text, cut at 256 UTF-8 bytes with `…`, so the
  log names nothing the endpoint's scope did not already show the program.
- `outcome` is `success`, `failure` (dispatched and failed; for a write, proven
  not applied), `unknown` (a write whose outcome is unknown, including a source
  write served as a read whose answer was lost, or a call still open
  when the response was built), or `refused` (never sent: refusals, unknown
  addresses, invalid arguments, the write gate and write budget, and an invalid
  `connecta.call` timeout).
- `durationMs` runs from the call's entry to its outcome.
- The first 100 calls are listed; `callsOmitted` counts the rest.

When the run fails for any reason other than a budget refusal (an uncaught error,
a timeout, an executor failure, or a write with an unknown outcome), each read that
completed gets a `resultId`. A read here is a call whose source and served
classification are both read; a source write served as `read` or `read-repeatable`
is treated as a write. The read's value is stashed under the read's own binding
through the same store and 15-minute expiry as `R4`, and a fixed `note` says to
read each `calls[].resultId` with `connecta.result(resultId, { all: true })` in a
new program instead of repeating the read. If that whole read fails
`result_too_large`, the note says to page from offset 0 and follow `nextOffset`
while `hasMore` (`S11`), checking `connecta.budget()` before each page. Before the
budget or deadline runs out, return the partial reduction and `nextOffset`, then
resume with the same ID and offset in a new program.

For a read the program received whole from the run's memory (`L6`), this entry is
the only storage it costs, written once. These recovery entries share one storage
deadline: 1 s, or a quarter of the time left before the answer-by time if that is
less. Within it they wait for the run's host calls to settle, are stored, and are
sealed against the run's final secret set as `R4a` describes, in a ledger of their
own. An entry whose header was not written by the deadline gets no `resultId` and
stays unreadable, so slow storage costs the retention, never the response. At most
the first 20 completed reads are kept, and a read the stash refuses has no
`resultId`. A completed read whose handle the program already saw (a value or native
presentation over the 1 MiB transfer limit) reuses that stash and costs no storage;
its entry gets the `resultId` only once the run's own sealing publishes it. In every
case an id appears in `calls` only after its header was written, and the `note`
appears only when at least one id did.

A write never gets a `resultId`: its entry reports the outcome only, and it
already ran. A successful run returns no `resultId`s, since its return is the
answer. A run whose final error is `budget_exceeded` (the host-call budget (`L4`),
the write budget (`W10`), or an emission or once-per-run budget) returns the log
without any `resultId`.

## Emitted output

Guest-authored images accept only `image/png`, `image/jpeg`, `image/gif`, or `image/webp`
and nonempty canonical base64. Whitespace, URL-safe alphabets, bad padding,
and nonzero pad bits are rejected before collection. Size budgets still apply.

MCP-native output a return value cannot carry: base64 is not projectable, so a
block that fits the inline call limit (`S5`, `L6`) can use the separate
emission transport budget instead of the `R2` return guard.

**M1.** `connecta.emit(result)` accepts a rich result from this program's
`connecta.call` and forwards its original native content blocks, including
resources, resource links, annotations and `_meta`. `connecta.emit(block)` also
accepts individual entries of that result's `content`. The trusted guest
prelude maps these objects to opaque request-local references; the host checks
those references and emits owned deep snapshots of retained native blocks taken
before result paging can yield. Oversized structured data returns its paging
handle before native presentation is inspected. Presentation traversal stops at
64 levels, 32,768 values, or the larger of the default and configured emission
byte budgets. Only envelopes within the 1 MiB inline cap retain block snapshots.
Cycles, non-JSON values, and traversal limits refuse presentation with an
unavailable-paging notice; structured data remains usable. That notice has no
result ID and reports `totalBytes: 0` because traversal could not measure a
complete JSON value.
Connector mutations after retention cannot change guest output, accepted blocks,
or their byte and text charges, including nested resource fields and metadata.
Copies and guest-authored blocks keep the strict validation below. No program
can mint a native URI.

Data-only `{ format, data }` results and paged handles fail `invalid_args`:
the message explains that native content is absent or not inline. Return a
data value, or read a paged handle with `connecta.result` and reduce it first.
Either refusal for a retained write result includes its result ID and a
`connecta.result` paging call usable in a new program, including when the guest
received inline data through automatic transfer. (The separate refusal for an
unforwardable `contentResult` only says to page `result.contentResult`.) Do not repeat the write for
output. Retention still follows `R4a`, including its refusal note when sealing
cannot publish the bytes.

Guest-authored `connecta.emit(block)` accepts exactly one block: `{ type: "text",
text }` or `{ type: "image" | "audio", data /* base64 */, mimeType }`, every
field a string, no extra fields, no `annotations`, no `_meta`, no sugar forms.
An invalid block throws catchably and nothing is accepted — rejected, not
stripped. The refused types are pointers: a guest-minted `resource_link` URI is
a lure a client may dereference.

**M2.** Blocks collect on the host in emission order and are delivered only with
a successful result, appended to `content` after the JSON envelope, which gains
`emitted: N`. A program that never emits produces the byte-for-byte ordinary
response (`R6`). `structuredContent` stays the envelope alone — emission is
presentation, not a second data channel.

**M3.** Text emission shares `R2`'s `execute.maxResultChars` cap, less 512
characters reserved for the envelope (23,488 for emitted text by default). Its
serialized block size reduces the return budget, and oversized text fails with
`result_too_large`. Image/audio blocks use the separate transport budget and
reach the model as real MCP media content, including when `emit` is not awaited.
Native embedded resource text also shares the result cap; resource blobs count
against the serialized-byte emission budget.
The trusted runner waits for emission acknowledgments before returning success.
An unobserved emission failure fails the run; an awaited failure remains catchable.
Rejections propagated through `then` or `finally` can be caught later in that
chain. A separate unhandled branch still fails the run.

**M4.** A failed program delivers no blocks. The error result reports
`emittedDiscarded: N` when N > 0 as a field on the structured envelope.

**M5.** Two budgets (`ConnectaConfig.execute.maxEmittedBytes` /
`.maxEmittedBlocks`, defaults 4,000,000 serialized bytes and 32 blocks) fail
loudly at the `emit` call, naming the budget and the room remaining; nothing is
partially accepted and prior blocks stand. Forwarding a whole native result
checks every block before accepting any of them. Accepted and rejected emission attempts
also have a terminal limit of four times the configured block cap (at least 128),
which bounds retained host failures and guest acknowledgement state without
discarding an older error identity. No result stash for emitted blocks: the program
learns while it can still choose differently. The byte default is a transport
bound, not a context bound — emitted media reaches the model as media, not
base64 text.

**M6.** No provenance is claimed: every emitted block is program output, trusted
exactly as much as the return value. Native forwarding preserves the raw
downstream block through a host-issued reference, within `S5`, `L6` and `M5`.

**M7.** Of the content functions, `emit` alone spends no host-call budget (`L4`); `search`, `describe`,
`call`, `read`, `result`, and `skill` share it. Text also observes `R2`.

**M8.** `emit` is a provider function. Guest-authored blocks cross as arguments;
native blocks cross once as call output and emissions send only their references.
Native call output uses the same bounded stash transfers as `L6`. `ExecuteResult` remains compatible with upstream codemode's types;
construction requires the Worker adapter or explicit custom opt-in. Any executor
that bridges provider calls gets emission for free.

**M9.** Request-local and unstreamed: blocks exist only in the finished
response, and `emit` resolving means "accepted," never "delivered."

**M10.** Activity stays payload-free. `diagnostics: true` adds one `emitted`
aggregate — count and serialized bytes, numbers only (`R8`), present only when
something was emitted.

## Retry semantics

**Y1.** Connecta does not automatically wait and repeat a failed logical call or program for the caller. A connector can perform bounded transport or authorization recovery for an eligible read. See L3 for the dispatch floor on a physical resend and W9 for the unknown-write rule.

**Y2.** A program may retry a caught failure whose `retryable` is true, or a
rejected promise whose `reason.retryable` is true (`S8`). Every attempt spends
host-call budget, so an unchecked loop converts a transient failure into
`budget_exceeded`.

**Y3.** What must never be retried automatically:

- anything with `retryable: false` — a policy refusal, a missing credential, a
  bad address, or malformed arguments will fail identically forever;
- `rate_limited`, immediately. A portable program has no timer, and a
  Dynamic-Worker-only wait would spend the run's wall clock on code that fails
  on QuickJS. Return the failure and let the model, which can wait, re-issue
  with `retryAfterMs` in hand.
- a cancelled or timed-out _execution_: it is already over (`L1`).

**Y4.** Connecta preserves a finite nonnegative whole-millisecond delay when the final verdict retains retry advice. Fractional delays are rounded down and invalid delays are omitted. The caller decides whether and when to reissue.

## Cancellation and limits

**L1.** The guest receives no cancellation signal. An in-flight host call may reject with `cancelled` on the way out (E5). Teardown gives no guarantee that guest code observes it or runs a `finally` block. A cancelled QuickJS child is terminated outright. Write programs
that need no cleanup.

**L2.** Cancellation aborts in-flight host calls and admits no further calls,
including discovery. The response returns `executor_cancelled` without awaiting
a wedged executor or `acquire()` that ignores its signal. It releases the lease;
a late-granted lease releases on arrival. Nothing request-bound survives the
request. Whether guest computation stops is the executor's (`X3`).
Final program-return paging remains request-owned after the executor lease is
released. Cancellation stops its storage waits and starts no further stash
operations when a pending storage response arrives. An in-process caller receives
`executor_cancelled` with any completed writes counted in `writes.succeeded`.

Programs and direct calls use the same invocation deadline and stages. A call's
`timeoutMs` wins, then `calls.defaultTimeoutMs`, then `execute.hostCallTimeoutMs`
(default 15,000). `connecta.result`, `connecta.skill` and `connecta.read` always
use `execute.hostCallTimeoutMs`. The `execute_code` description advertises the
`connecta.call` default as `<n>s/host call`, or, when `calls.defaultTimeoutMs`
differs, both deadlines, for example `25s/call (15s result/skill/read)`.
A guest may request a longer individual call, but the sandbox
and request ceilings still bound the whole run (`L3`). A direct call's deadline, however
it was set, ends at the response ceiling, `execute.watchdogMs` from the
request's arrival, and states the deadline it ran under (`L3`). Timeout details are agent-facing;
operator records retain only checked classifications and numeric facts.
Result processing, including stash reservation, uses the same remaining call
budget and request cancellation. If it cannot finish after a successful call,
the error is non-retryable `result_processing_failed`; the write already
happened and stays successful in program write accounting.
A dispatched write timeout receives W9's unknown-outcome verdict and retains its
deadline details even when the program catches the failure. A completed
maintained-provider call that reports a timeout keeps `timeout` when its complete
request ledger records an auxiliary resource read and proves that no call-owned
request or kit auxiliary falsely declared as a read departed, unless an explicit `writeOutcome: "unknown"` overrides that
proof. Custom `api()` and `remoteMcp()` connectors, invocation deadlines and
cancellation without a complete answer retain conservative write outcomes. The final program
error includes the first timeout in `details`; multiple write timeouts also
appear in `timeouts`, bounded to ten entries.

**L3.** Every execution runs under a wall-clock deadline that includes time
spent waiting on host calls. Expiry ends the run with an execution error and no
partial result; the deadline's length is executor configuration (`X1`), which
an executor publishes as `deadlineMs` (QuickJS 30 s, Dynamic Worker 50 s by
default).

Reads stop before that deadline so one slow read costs only itself. Each
`connecta.call` read, `read`, `result` and `skill` runs under the smaller of its
own deadline (`L4`) and the time left until the run deadline minus a margin of
1 s or a tenth of the deadline, whichever is less, and never past the same margin
before the response ceiling below; scoped `search` and `describe`
are bounded the same way. Those clocks start before the executor's, so they end
early rather than late. A read that reaches its cap fails with a retryable
`timeout` the program can catch, so `Promise.allSettled` keeps every result that
finished. Caught or not, it is the read's failure, not a sandbox timeout.

The cap ends the work as well as the wait: the read's downstream signal aborts
before the program hears `timeout`, and a listing other callers still wait on is
cancelled once the last of them leaves. Storage operations cannot be withdrawn
once sent, so one in flight runs to its end. A discovery-health routine already
under way cannot be interrupted either, and it may start its next operation,
such as reading the connector's generation key, after the program hears
`timeout`. No deadline bounds that storage latency.

A call too late to finish is not sent at all. Once no more than the dispatch
floor is left before reads stop — 100 ms, or a tenth of a run deadline shorter
than one second, less than one vendor round trip — every later `connecta.call`,
read or write, and every `connecta.read` is refused before it resolves, as a
retryable `timeout` at `details.stage: "run deadline"`. Its message says the run
is out of time, that the call was not sent, and to return what the program has
and do the rest in a new program with fewer calls or smaller pages; its details
add `remainingMs` and `minimumMs`. A loop over paged reads ends there: catch the
`timeout`, stop paging, and return the pages already read with where to resume.
The refusal spends a host call but no write budget and adds nothing to `writes`.
A refused `connecta.call` records a `cancelled` event of no attempts (`V2`),
because nothing downstream timed out; a refused `connecta.read`, like every
resource read, records no activity event, only its `read` diagnostics.

Writes are exempt, because a write ended early is a write with an unknown
outcome. A write-like call (`W9`), a source write overridden to read included,
keeps its own deadline up to `execute.watchdogMs`, and when it outlasts the run
the drain still learns its outcome. Classification comes from the catalog, so
resolution uses the read's cap for every call: nothing has been sent if it
expires. A write that reaches its gate after reads have stopped is refused
unsent with a retryable `timeout` at `details.stage: "write gate"`: its answer
could not reach the program, so a known "not sent" is worth more than a write
only the final counts could report. It spends no write budget and adds nothing
to `writes`. Send it again in a new program. If an earlier write in the run landed,
a program that lets this refusal end it is not retryable as a whole (below): send
only what is left.

The write gate and the check below apply the same dispatch floor as the run
deadline above: each refuses a call with no more than the floor left, not just
one past the time, so no call reaches its connector on the last tick.

The same time is checked once more as the last step before a call reaches its
connector, for reads and writes alike, because resolution, admission or auth can
spend it after the write gate, and synchronous work can cross it before a timer
runs. A connector can still wait after that check: a remote MCP connector may
reconnect or renew its grant, and an `api()` request may refresh its credential.
So `remoteMcp()` and `api()` check the same time again at the physical send of
the call's request, after every such wait; token and credential requests may
still leave. A call refused at either check is a retryable `timeout` at
`details.stage: "dispatch gate"` and was not sent. A refusal at the physical send
counts as one only when the connector's one owning boundary marked the failure
unsent and the call's request ledger shows no request of the call left on any
attempt, its own request included even where the ledger files it as auxiliary (a
remote MCP read), so a replay refused after a 401 to a request that went out stays
a sent call; a custom
connector that wraps a boundary could have sent around that ledger, so its
failure keeps its usual outcome, a write's unknown one included (`W9`). A write
refused at either check had already passed its gate, so it spends write budget
and counts in `writes.failed`. Tool-call refusals at the run deadline, both gates
and the physical send record a `cancelled` event of no attempts with
`errorCode: "timeout"`, never a `timeout` outcome, and log no call failure.

Above the run deadline sits the response ceiling, `execute.watchdogMs` (55 s by
default, above both executors' own deadlines). Connecta enforces it outside the
sandbox, because an executor's deadline may live inside the sandbox it is meant
to stop: a wedged Dynamic Worker never fires its in-isolate timer. The ceiling
counts from the inbound request's arrival, so upload and time in the request and
code queues spend it, and it also caps every direct call. On Node, arrival is when
`listen` received the request's headers, before it buffered the body. On Workers it
is the route's start, which reads the body afterwards. A queue wait still running at
the ceiling is refused as a retryable `executor_overloaded`. A run with no time left
when it would queue or start is refused as a retryable `timeout` at
`details.stage: "response ceiling"`: it did not run and sent nothing.

A run whose executor has passed its own deadline by the ceiling, or published none and never queued, ends as a
non-retryable `timeout` whose message calls the sandbox unresponsive, and its
admission lease is released, so wedged runs cannot fill the code pool. A run that
reaches the ceiling first, because it queued or because its executor's deadline
is set past the ceiling, ends as a retryable `timeout` at
`details.stage: "response ceiling"`. Neither has a partial result. Each still
carries `hostCalls`, the `calls` log with its completed reads retained (`R9`), and
`writes` when the program sent any. A write still on the
wire reaches its deadline at the ceiling and receives W9's unknown-outcome verdict, once, with no replay.

`retryable` on a program's final error answers whether the whole program can run
again. Once a write in the run has landed, it is `false` however the run ended, a
retryable read, the write gate and the ceiling included, and `retryAfterMs` is
dropped, because running the program again would repeat that write. Writes that
failed, which are proven not applied, leave the failure's own verdict standing.

Work after the run that can hold its response, such as storing an oversized return
for paging, stops at most 2 s past the ceiling, or a tenth of it if that is smaller
(57 s by default). Storage still stalled then costs the paging: the program's return
comes back as its preview with no `resultId`.

The ceiling exists because MCP clients abandon a request at about 60 s, and a client's
timeout tells the agent nothing: no typed error, no counts, no write outcome.
Connecta answers each `tools/call` as one JSON response, so nothing reaches the
client until the run ends, and the client's per-request timer runs for all of it. Claude
Code's HTTP transport times each request at 60 s unless `MCP_TOOL_TIMEOUT` or a
server's `timeout` is higher; Codex's `tool_timeout_sec` defaults to 60 s, and
the MCP TypeScript SDK's request timeout defaults to 60 s. The default leaves 5 s of that
for storage after the run and to reach the client. Raise it only when every client
of the deployment allows longer. Then set the client's limit first, keep
`execute.watchdogMs` a margin below it, and raise any executor deadline
(`quickJsExecutor({ timeoutMs })`, `workerExecutor({ timeout })`) to stay below
`execute.watchdogMs`. Construction warns when an executor's deadline does not.
Cloudflare sets no wall-clock limit on an HTTP Worker while its client stays
connected, so neither figure is a platform limit.

**L4.** Per-execution bounds that are contract, identical in both executors
because connecta enforces them above the sandbox:

| Bound                                                                                                | Value                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execute_code` and `execute_read_code` source                                                        | ≤ 65,536 UTF-8 bytes, checked before executor admission; over-limit source returns `invalid_args`                                                                                                                                                                                                                 |
| Host calls per execution, shared by every guest call but `emit`, `budget` and the `unawaited` notice | 20 by default, `execute.maxHostCalls`                                                                                                                                                                                                                                                                             |
| Writes per run on a writable endpoint, on top of the host calls they also spend (`W10`)              | 10 by default, `execute.maxWrites`                                                                                                                                                                                                                                                                                |
| Deadline per host call                                                                               | `connecta.call`: its `timeoutMs`, else `calls.defaultTimeoutMs`, else `execute.hostCallTimeoutMs` (15 s); `result`, `skill` and `read`: `execute.hostCallTimeoutMs`. One deadline covers catalog resolution, admission, the connector call, and result processing; discovery uses catalog probe and run deadlines |
| Guest search page                                                                                    | ≤ 100 tools, ending before the row that would pass 256,000 serialized bytes                                                                                                                                                                                                                                       |
| `describe` response                                                                                  | ≤ 256,000 UTF-8 bytes for the whole response; the address batch is not shrunk to fit                                                                                                                                                                                                                              |
| `describe` addresses                                                                                 | ≤ 100                                                                                                                                                                                                                                                                                                             |
| `describe` nearby suggestions                                                                        | ≤ 3 canonical addresses per failed entry                                                                                                                                                                                                                                                                          |
| Caller text echoed by `describe` recovery                                                            | ≤ 512 UTF-8 bytes per field, plus `…`                                                                                                                                                                                                                                                                             |
| Result                                                                                               | 24,000 serialized characters by default, `execute.maxResultChars` (4,000–1,000,000)                                                                                                                                                                                                                               |
| Logs presented to the model                                                                          | 4,000 serialized characters                                                                                                                                                                                                                                                                                       |
| Read bytes the run holds in memory for its guest at once (`L6`)                                      | 4 MiB; a read past it is stashed and paged                                                                                                                                                                                                                                                                        |

For any tool whose output declares `page`, continue while `page.hasMore` is true.
When approaching the program's host-call limit, which `connecta.budget()`
reports (`L9`), return `page.nextCursor` before the call that would exceed it
and continue in the next program with the same
arguments and that cursor; don't restart.
For example, return `{ nextCursor: result.page.nextCursor }` after reducing the
current page, then pass that cursor to the tool in the next program.

Every `call`, `read`, `search`, `describe`, `result`, and `skill` spends one host
call at provider entry, before resolution, validation, or dispatch. An executor-side refusal before that gate spends no host call; automatic transfer
pages of a paged result and of `result(id, { all: true })` do not. Catching a local refusal refunds nothing.
The first call beyond the budget ends the host run with one non-retryable
`budget_exceeded` (`E2`), whose message says the run ended with nothing returned, to split the remaining work across programs within the limit, and not to resend any write already sent. Its bridge stays pending until lease disposal so guest
`try/catch` cannot swallow it. Later host access, including `emit`, stops; pending
replies are withheld. The refusal reaches no connector, returns no partial result,
and discards accepted emits (`M4`). Calls still resolving or awaiting admission
are cancelled, including writes past their gate. Dispatched writes
drain under `W9`; unknown outcomes retain precedence. The lease then releases:
QuickJS terminates its child, and the Worker adapter disposes RPC and loader
handles independently of the guest deadline. Workers guest computation may
continue briefly, including a timer escaping the bridge (`X3`), with no host
access. The Promise executor contract carries typed failures separately from guest values.

The failure adds payload-free `hostCalls: { attempted, admitted, succeeded, failed }`
without diagnostics, and the `calls` log (`R9`) without any `resultId`. `attempted` includes the first refusal, normally 21; `admitted`
counts the 20 calls past the gate, local refusals included. `succeeded` and `failed`
count outcomes at response time, the budget refusal and abandoned pending calls
as failed, so `succeeded + failed === attempted`. `emit` and later attempts are
excluded; no budget refills.

**L5.** The guest is memory-, stack-, and CPU-bounded, and a program that
exhausts a bound ends the run with an error instead of degrading the host. The
mechanism is the executor's: QuickJS enforces an explicit heap (64 MiB default),
stack (1 MiB), and guest-CPU budget (250 ms, which host waits do not consume);
the Dynamic Worker inherits the platform isolate's limits (`X2`). A third
executor must bound all three somehow — this is the clause that makes untrusted
code safe to run at all.

**L6.** QuickJS bounds each serialized host-call message at 256 KiB. Full guest
returns cross bounded 65,536-character IPC chunks, with a 64 MiB aggregate
transport ceiling. The parent retains the completed value until it can apply
the result stash policy; the 1 MiB per-message IPC ceiling stays in force. A
`connecta.call` result too large for one host-call message crosses that bridge in
bounded pages. The trusted guest initializer reconstructs values up to 1 MiB from
those pages, retaining JSON versus text format and every payload code point,
including U+FEFF at page starts.

A read's pages come from the run's own memory. A read here is a call whose source
and served classification are both read, as in `R9`. Its value, up to 1 MiB and
already redacted, is held until its last page is served, and each page passes the
run's output redaction like any host reply. No page reads or writes result storage
or rechecks access; with operation history on (`V4`), each page and the transfer's
closing call still add a `result` operation row. Access was checked when the run was
admitted and its call dispatched, so once a run is admitted its reads of up to 1 MiB
arrive whole for the rest of that run even if access is revoked partway through,
bounded by the run's deadline and the response ceiling, `execute.watchdogMs` (`L3`).
Every read small enough for one message has always behaved this way; a stored
result keeps its per-page recheck. No id names held bytes.

A run holds at most 4 MiB of such reads at once (`L4`), four at the 1 MiB maximum,
and releases all of them when it ends, by an answer, a throw, a timeout,
cancellation or an executor failure alike. An isolate or Node process therefore
holds at most 4 MiB for each run its executor admits at once (`L7`): 8 MiB at the
Dynamic Worker's default of 2 (`workerExecutor({ admission })`), 4 MiB at QuickJS's
default of 1 (`quickJsExecutor({ concurrency })`), and for an executor without its
own pool, `admission.code.concurrency` (2 by default). A read past that bound takes
the stash below, as does a read, JSON or text, whose text redaction changed its
serialized bytes, and raw text with unpaired surrogates. A write's result, a source
write served as a read included, is stashed before the program continues.

If a credential the run sends after a held read is redacted from one of its pages
and that leaves the read's JSON invalid, the program gets a handle with no
`resultId`, `{ format: "paged", valueFormat, totalBytes, truncated: true, hint }`,
whose `hint` says the read could not be rebuilt and to repeat it in a new program.
If the run then fails, `R9` still retains the read.

Larger values return a
`{ format: "paged", valueFormat, resultId, totalBytes, truncated: true, hint }`
handle. Within the read ceiling its `hint` says to read it with
`connecta.result(handle, { all: true })` (`S11`). Past the ceiling, pass the handle or
its `resultId` to `connecta.result` and reduce the pages before returning them.
Automatic transfers spend no additional host-call budget; explicit paging does, so
such a read's `hint` offers the whole loop only when it fits the calls left and
otherwise bounds the pages per program
([paging](./meta-tools.md#paging-with-connectaresult)). This policy is shared by
QuickJS, Worker and custom executors that run provider preludes.
Oversized raw text containing unpaired UTF-16 surrogates returns a handle without
`resultId`, with a notice that it cannot be paged as text. This preserves the
UTF-8 byte-offset contract without silently replacing code units. The completed
call stays successful, including write accounting; JSON-wrapped strings still
round-trip losslessly.

Stashes retain their existing bindings, 15-minute expiry, per-connector page
caps and aggregate capacity charges on memory, SQLite and D1. Capacity exhaustion
or a storage failure returns a successful notice without a `resultId`. A stashed read
reconstructed through transfer pages gives its stash back once it is whole: the
guest never saw a handle for it, so nothing can name those bytes. Giving back removes
the entry from the run's memory ledger first, so sealing (`R4a`) has nothing to publish
for it; once sealing has begun the entry stays until it expires. A run gives back at
most three stashes within a shared one-second budget, and the rest of its entries stay
until they expire, so neither slow storage nor a long run of reads costs the answer. A write's stash, and a
handle the guest received, keep their charge until they expire, including after
`{ all: true }`. A failed
automatic reconstruction retains the handle. Neither result path reissues the
call or changes a completed write into a failed or unknown write. Guest returns use the same store when they exceed the presentation cap (`R2`–`R4`).
Pages from a later run see these results only after the run publishes them (`R4a`).

Over-bound arguments and other unpaged bridge results still fail catchably with
executor-owned text. An over-bound result names the called address; an argument
payload is refused before parsing and names no address.

**L7.** Executions are admitted, not queued indefinitely: bounded concurrency
plus a bounded queue with a wait timeout. Overload is a retryable
`executor_overloaded` carrying `retryAfterMs`; cancellation and shutdown are
terminal. Admission happens _before_ any catalog or provider is built, so a
queued request holds no state. A full queue refuses at once with
`Executor queue is full.`; a queued run that outlives `queueTimeoutMs` is
refused with `Executor admission timed out after <n>ms.`. Either arrives as an
error result whose `structuredContent.error` is
`{ code: "executor_overloaded", message, retryable: true, retryAfterMs }`, with
`hostCalls` all zero; the program never started, so retrying it after
`retryAfterMs` sends nothing twice. Whichever request releases a slot, the
queued run resumes, builds its providers, makes its host calls and holds its
sandbox handles in its own request; the releasing request's result is
unaffected. A slot handed to a queued run is heard a turn after it is granted.
When the executor closes in that gap, the slot is given back and the run is
refused with `executor_closed`, so nothing granted before `close()` starts after
it. A grant that beat the caller's abort stays the caller's, which releases it
on arrival. A queued run also holds its MCP request permit
([request admission](./architecture.md#admission-in-two-places)) while it waits.

**L8.** Result, host-call, write, and emission budgets are deployment configuration. R5 gives the fixed log presentation cap.
A call may request `timeoutMs` just as a direct call does. A read's deadline is
capped by the time left before reads stop, a write's by the time left before the
program watchdog (`L3`). `execute_code`'s description states the host-call
budget, the per-call deadline and, when the executor publishes one, the run
deadline as `<n>s/run` — the ones a program must plan around before it runs. The result and log caps live here and in the truncation notice itself
(`R2`, `R5`).

**L9.** `connecta.budget()` resolves to this run's remaining bounds,
`{ hostCallsLeft, writesLeft, msLeft }`, as exact non-negative integers read
from the host's own counters when the host replies:

- `hostCallsLeft` is `execute.maxHostCalls` minus attempts that reached the provider gate
  (`L4`), counted on entry, so a call not yet awaited
  already counts. At 0 the next counted call ends the run with
  `budget_exceeded`.
- `writesLeft` is `execute.maxWrites` minus the served writes the write gate has
  admitted (`W10`), the same count that budget enforces. A write counts once
  the gate admits it, even when it then fails before it is sent, for example
  with `auth_required`; a write refused before the gate, for invalid arguments,
  a route refusal or a full budget, does not. It is 0 on a read-only endpoint
  and in `execute_read_code`; see [read-program policy](./meta-tools.md#read-programs).
- `msLeft` is the time left before the run stops sending calls: before reads stop
  (`L3`), less the least time a call is sent with. At 0, every `connecta.call`,
  read or write, is refused unsent with a retryable `timeout`. It is omitted only when the run has
  no read deadline, which `execute_code` and `execute_read_code` always set.

The host replies after one timer turn, so a program polling it in a loop still
yields to the run deadline (`L3`) and ends there on both executors.

It spends no host call, emission attempt or write, has no attempt cap, enters
neither activity nor the `calls` log (`R9`), and reports nothing beyond the
run's own counters: no other run's, connector's or deployment's state. Calling
it changes none of the values it reports. Like every guest function it returns
a Promise; reading a field without `await` is the missing-await error (`E6`).
After the run has ended (`L4`), it is withheld like every other host reply.

## Activity

**V1.** Calls that reach invocation activity recording get one payload-free event with `source: "execute_code"` or `source: "execute_read_code"`, matching the route. Call framing and host-budget refusals before invocation have no call event. See V3 for the address requirement. The run's terminal budget stop is recorded once as its program row (`V4`).

**V2.** Each event carries `connectorId`, `toolName`, `address`, `source`,
`outcome` (`success`, `error`, `timeout`, `cancelled`), `durationMs`,
`attempts`, and `errorCode` when the call _failed_ — plus request, actor, and
server identity. A `timeout` outcome is a deadline that expired on a call
connecta tried. A call refused unsent because its deadline left too little time
(`L3`) is instead `outcome: "cancelled"`, `attempts: 0`, `errorCode: "timeout"`;
every other recorded call counts at least one attempt. Rows written before
[#672](https://github.com/zackbart/connecta/issues/672) may also carry the
`paused` and `approved` outcomes, `source: "resume_execution"`, and an
`approval` scope; readers still render them, and nothing emits them. Typed codes derive an optional `friction`: `tool_not_found`,
`schema_retry`, `destructive_reroute`, or `auth_required`. The fifth class,
`result_too_large`, cannot reach an `execute_code` event: it belongs to a
`call_tool` result too large to return inline, and a program's own return is
refused paging by design rather than truncated into friction. There is nowhere
to put arguments, results, program source, or raw error text; a caught failure
is still recorded. `address` is canonical (`A1`) where a tool resolved,
otherwise the name the program used — the honest record of what was attempted.

**V3.** A call whose connector does not exist is recorded at the address as
written, _provided_ it split into the two fields activity keeps — one with no
interior dot records nothing. An invented id is the address mistake an operator
most needs to see, but recording it as written puts caller-authored text in
fields that are otherwise operator- and connector-authored, so `connectorId`
and `toolName` clamp at 128 UTF-8 bytes (`address` at 257) with a `…` marker:
payload-free _by construction_ means the event has nowhere to put a payload.

**V4.** By default the execution and its utility operations emit no events,
except a terminal budget stop: a run that a host-call, notice or
emission-attempt budget ended adds one `program` row with
`errorCode: "budget_exceeded"` whether or not operation history is on, even
when the result reports an unknown write instead (counted in `writes.unknown`).
With `activityHistory({ operations: true })`, each executed search, describe,
result page and skill read adds a `kind: "operation"` row, and every whole
program adds one `program` row with its route as `source` (`execute_code` or
`execute_read_code`), outcome and checked error code, duration, host-call
counts, and write counts (`succeeded`, `failed`, `unknown`). A budget stop with
history on is still that run's single `program` row. Utility attempts refused above the
execution boundary remain represented by the program's host-call accounting.
Rows use fixed operation names rather than argument-supplied addresses or IDs;
they carry timings, typed outcomes/codes and serialized return byte counts,
never program source or payloads. The existing detached sink handles storage,
and these rows do not count as calls or friction. The
[operation-history contract](./operator-ui.md#opt-in-to-operation-history)
owns opt-in cost, scope and owner disclosure rules. Recording history changes
no authorization or capability state.

**V5.** A write a program issues after it has already returned is not
sent and records nothing: it was never an attempt (`W9`).

## Writes

Kit write tools refuse whole `[redacted]` string values (including decoded
spellings) and withheld links in argument keys/values with `invalid_args`
before that tool sends its downstream write. The refusal covers this call. Use the program's write accounting to check any earlier calls. Longer prose may mention the marker: for example,
`{ body: "the log says [redacted]" }` is accepted. Standard hatches and typed
kit requests refuse any marker containment in paths and queries, including on
reads. Obtain the original value/link or omit the field when a whole value is
withheld. Admission checks agent arguments rather than bodies later composed
from internal reads. Legacy non-kit and remote MCP tools keep their own rules.

Whether an endpoint writes belongs to deployment code. Every deployment sets
`readOnly` for `/mcp` explicitly; construction fails without it. Each named pool inherits
the deployment's `readOnly` unless it sets its own, in either direction. The
client owns approval. Every connector also accepts optional `readOnly?: boolean`
(default `false`), enforced on every endpoint. Fully read-only endpoints refuse served writes; writable endpoints permit writes within their grants. A pool configured read-only with `writes` presents writable routes for those exact addresses only. Connector read-only always refuses a served write.

```ts
createConnecta({
  connectors, executor,
  readOnly: false, // required: false writes, true refuses every write call
  pools: {
    reporting: { tools: ["posthog"], readOnly: true, members: analysts },
  },
  classification: {
    posthog: { exec: "read" }, // only if the server is silent about exec and exec is safe to repeat
    crm: { save_view: "read-repeatable" }, // declared a write; checked, and a repeat is accepted
    vendor: { mislabeled_update: "write" },
  },
});
```

The removed `trust` option, on the deployment or a pool, fails construction
with a message naming `readOnly`.

The registry computes one `classifyTool` verdict on each request-scoped
published catalog entry. It caches and persists only raw downstream facts.
Every caller consumes that stored verdict. Config cannot classify an individual
invocation's arguments: marking a mixed entry point read is an assertion about
all calls this deployment can make through it.

| Precedence | Evidence                                                 | Result                                                                                                                                           |
| ---------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1          | Exact deployment `classification[connectorId][toolName]` | `read` where the source is silent, `read-repeatable`, `write`, or `hidden`; only `read-repeatable` can serve a source's declared write as a read |
| 2          | `Connector.classification` provider review               | Reviewed writes remain writes; a stale schema digest makes a read a write; an explicit downstream contradiction also invalidates a reviewed read |
| 3          | Downstream annotations                                   | Read only when `readOnlyHint === true && destructiveHint !== true`; otherwise write                                                              |

Unknown connector override keys fail construction. Unknown static tool keys
fail construction. An absent runtime-discovered tool leaves its override
dormant and emits an operator warning once each time a catalog read changes the connector's override
warnings in that runtime, across callers and principals; the override applies if the name returns.
Hidden tools are absent from search and describe and refuse every call, including
a guessed name. `"write"` selects the host approval path. MCP recovery sends a
tool only once when either its effective or source class is write, including a
tool the server is silent about and an override sets to read. A `read` override on a
tool whose source declares a write (`readOnlyHint: false`, `destructiveHint: true`,
or contradictory hints) has no effect beyond an operator warning: a host may resend
a read-annotated call, so that tool stays a write. Where the source is silent, the
override asserts that the call is safe to repeat. `read-repeatable` serves a declared
write as a read in programs and everywhere else, and keeps these single-send rules; the
deployment accepts that a host may repeat the call. The source class is the verified provider review
where present during migration, otherwise the server annotations. It also governs
authorization recovery, program re-runs and ambiguous failure outcomes: after
dispatch, an unknown outcome has no retry or wait advice, including on timeout or
cancellation. Overrides are exact tool names, including names containing dots.
They are never inferred from descriptions or arguments.

**W9.** Programs on a writable endpoint may write. A dispatched write is awaited even
if the program does not await it, bounded by its host-call deadline. A write
that reaches accounting after the program settles is not sent. A dispatched write with unknown outcome fails the run, by default with `write_outcome_unknown` and
`writes: { succeeded, failed, unknown }`, regardless of its return value. Its
`unknownWrites` lists at most ten such writes, each with `address` when resolved,
`code`, the redacted `message`, and `toolAnswered: true` when the downstream tool
itself answered `isError`. `unknownWritesTruncated` marks a write left out or a
message dropped. The run's return and emitted blocks are discarded; the envelope
keeps `emittedDiscarded`, `diagnostics`, and `logs` when they fit the result cap.
When a tool answered, the error's `message` leads with
`<address> answered: <the tool's words>`, and that entry carries no second copy.
An authorization verdict keeps its own code and lead, with the words in its entry. When authentication recovery attaches an `authorizationUrl`, its terminal `nextAction` carries that URL; give the URL and instructions to the operator. Without a URL, meta and native endpoints keep `nextAction: { tool: "authorize_connector", arguments: { connector } }`; give the URL and instructions it returns to the operator. That handoff does not know this write's outcome, so reconcile before any fresh call. The verdict has `retryable: false`, `reconciliationRequired: true`, and `writeOutcome: "unknown"`. The
words say why the tool answered as it did, not that nothing applied, so read them
and check the target before acting. Give the user any approval link or request id
they hold. Never rerun the program: writes it already sent would repeat. If the
tool's words call for a further call, such as one carrying a provider's approval
token, send only that operation, as a new call. Connecta does not block it.

A tool's words reach any agent up to 4,096 UTF-8 bytes, on direct and native calls
too. A longer text is cut between tokens and ends `… [truncated]`, so a link
arrives whole or not at all. A tighter result cap on a direct call cuts it further.
A program's report is redacted against the run's final credentials before any cut,
holds at most 4,096 serialized bytes per message and 8,192 in all, and stays inside
`execute.maxResultChars`. Activity and logs never receive these words.

Program arguments pass through the credentials this request has already sent. The
check matches a whole credential or eight consecutive characters of what follows
its public framing: an auth scheme, a vendor prefix such as `sk_test_`, or a JWT's
header segment. Naming a prefix is no match, an identifier sent beside a credential
(a confidential client's ID, a Basic username, or a maintained provider's declared
header: Cloudflare's `X-Auth-Email`, Overflow's `x-client-id`) is no match, and a
private `writeOnly` value is no match. A read that matches is sent with the match replaced. A write that matches
is refused before dispatch with `invalid_args`, because it is never sent altered:
nothing leaves, and a value that is genuine can go as its own direct call. A
program's first call has no such credentials yet, so this can first appear on a
later call. Otherwise a refusal needs one of these: a value that shares eight
characters past the prefix with a credential, such as a publishable key beside its
secret key; a non-secret value configured as a credential, such as a field not
named as an identifier, a `remoteMcp()` or `api()` auth header under any name, or a
query parameter with a sensitive-looking name; or text the check cannot finish (escaping
nested past eight layers, or past its work budget). The check is a backstop: fewer
than eight characters past a prefix pass it, and a program never receives what
output redaction withheld.

A failed program that already wrote carries those counts on its error. The
write-budget refusal names the configured limit and confirms that the rejected address was not sent. Use call outcomes to identify unsent operations, reconcile any unknown write at its target, and start a fresh program only for operations that remain necessary (`R9`). No write is automatically retried, including an ambiguous timeout. Treat a write as unapplied only with positive evidence for the whole logical call: a recorded pre-dispatch refusal or a qualifying downstream refusal. A 401 requires reviewed vendor evidence that authentication precedes execution; a verdict mapped to timeout or unavailable does not establish refusal. Reconcile the target when the ledger cannot establish the outcome. A write's `isError`, a timeout, an unanswered transport
failure, and a custom connector that composed several calls leave the outcome
unknown.

**W10.** `execute.maxWrites`, default 10, bounds a program's writes in
addition to the host-call budget. It is checked after argument validation and
before admission, so an over-budget write spends no permit. Only served writes the gate admits count against it even when it then fails before it is sent, for
example with `auth_required`; a write refused before the gate does not. A source write served as a read can still be tracked and drained under W9.

Program `uncertainCall` and `uncertainCalls` use the same schema-filtered argument
snapshots as direct calls, even when guest code catches the failure. `argsRedacted: true`
means sensitive fields were omitted or the entire echo was withheld because
sensitivity could not be resolved. `argsOmitted: true` means no `args` is present,
including echoes above the byte budget. These fields identify targets for
reconciliation. Any new call must use the original arguments when its echo is
partial or absent. A returned `writes` count cannot make a run safe to repeat.
See [argument echo rules](./meta-tools.md#echo-budgets) for supported schema shapes.

**W12.** See [read programs](./meta-tools.md#read-programs) and [refused writes](./meta-tools.md#refused-writes) for endpoint policy. Fully read-only endpoints refuse every served write; writable endpoints permit writes within their grants. A pool configured read-only with `writes` presents writable routes for those exact addresses only. Connector read-only always refuses a served write. Endpoint and connector policy refusals use `read_only_endpoint` before validation or dispatch (`E4`). Exact grants alone do not admit effective writes to `execute_read_code`. Writable meta endpoints list `execute_read_code` unless `execute.readRoute: false`; native surfaces have their own [listing rules](./meta-tools.md#native-tool-surface). `readOnly` grants no tool or connector access and cannot be set by guest code, request arguments, or a downstream catalog. Approval belongs to the client. `execute.approval`, `Connector.approval`, per-tool approval exemptions, and pool `trust` are removed. `W1`–`W8` and `W11` remain retired.

## Executor exceptions

Documented divergences, with reasons. Everything else must match.

**X1. Deadline default.** QuickJS defaults to 30 s wall clock and terminates the
child; the Dynamic Worker defaults to 50 s and races the program against an
in-isolate timer. Both satisfy `L3`; the numbers are each executor's
configuration, published as `deadlineMs`, and the error text differs.

**X2. Memory, stack, and CPU mechanism.** QuickJS exposes explicit heap, stack,
and guest-CPU limits (`L5`); the Dynamic Worker has no such knobs, so workerd's
isolate limits apply untuned. A specific heap ceiling is a Node-only option.

**X3. Mid-flight cancellation.** The QuickJS pool receives the request's
`AbortSignal` and kills the child — SIGTERM, then SIGKILL if it has not exited
within a second — and releasing a lease whose child is still running recycles
that child, so a run the watchdog abandons (`L3`) ends too.
Upstream `execute()` takes no signal; its guest timeout may never settle after
the parent response ends. `workerExecutor()` owns each lease's RPC and loader
handles: release disposes them, detaches host functions, and settles the adapter's
promise independently of upstream evaluation. The `evaluate()` RPC result, and any
stubs the guest returned, is disposed exactly once when it settles: before the
entrypoint and Loader in a finished run, and also when it arrives after release
or cancellation. The host result keeps the same data. Guest computation may continue
briefly until platform teardown, but no late return, callback, `finally`, call,
or emit changes the finished host result. Disposal releases request resources;
it does not guarantee a synchronous guest-CPU kill.
If freeing a finished run's runtime fails, the run keeps its answer, a warning is
logged and the child is replaced before it can take another run.

**X4. Log rendering and capture.** QuickJS JSON-stringifies non-string arguments
and captures `log`, `info`, `warn`, `error`, and `debug`; the Dynamic Worker
renders arguments with `String()` (so an object logs as `[object Object]`) and
captures only `log`, `warn`, and `error`, prefixing the latter two. Only the
three captured everywhere are contract (`R5`); rendering is not. QuickJS streams
each accepted entry within the existing IPC envelope bound while retaining its
per-entry and cumulative child caps, and the parent keeps at most 4,001 joined
characters for failure recovery — one beyond the presentation cap, so truncation
stays visible. On a normal reply the child's complete log array wins and the two
copies are never joined; on termination or IPC failure the parent attaches its
retained prefix to the thrown error. Admission rejection before the program
starts has no guest logs to recover.

**X5. Leftover authority.** QuickJS blocks imports and has no `fetch`,
`process`, timers, `crypto`, or `WebSocket`, and its Node child starts with an
explicit environment holding only `TZ=UTC`, so local time matches a Dynamic
Worker's, rather than inheriting
deployment variables or `NODE_OPTIONS`. A Dynamic Worker exposes runtime-only
builtins through `import()` and `process.getBuiltinModule()`, including `node:path`,
`node:crypto`, `node:net`, `node:tls`, `node:dns`, and
`cloudflare:workers`; the upstream set drifts, so that is not an allowlist.
The adapter refuses `node:module` and `node:process` imports and removes their
builtin lookup routes, so `createRequire` cannot resolve runner modules.
The supported adapter uses `new DynamicWorkerExecutor({ loader, timeout })`.
`bindings`, `modules`, and `globalOutbound` each grant ambient configuration,
code, or egress. Under it, `process.env` and `cloudflare:workers.env` are empty,
and lexical `this.env` is undefined; `node:fs`, `node:http`, and `node:https` are
unavailable through either access route; external `fetch`, `WebSocket`,
`node:net`, and `node:tls` fail with workerd's outbound-denial error; DNS lookup
ends unresolved; and `fetch("data:...")` resolves locally. `P2` is the portable
contract: programs use none of this runtime-only authority, timers and `crypto`
included, because the same code fails on QuickJS, and the `execute_code`
description and served `usage` skill say so before an agent writes code.

**X6. Stall detection.** QuickJS notices a program awaiting something that can
never settle and fails fast; the Dynamic Worker waits for its deadline.
Requiring the fast failure would require a host-driven job loop — not a
reasonable demand on a platform sandbox.

**X7. Value codec.** QuickJS is JSON-only; `@cloudflare/codemode` tunnels binary
values through a tagged envelope, so a `Uint8Array` may survive there. `P3` is
the contract: JSON-serializable values, or the program is Workers-only.

**X8. Unknown properties.** The guest namespace exposes the eight public functions and the `skills` alias listed in [The surface](#the-surface). Unknown and inherited members are absent on both executors; calling
one is a guest `TypeError` under `E6`. Engine message text is not contract.

**X9. Refusing a value outside JSON.** The Dynamic Worker ends the run with an
error when a program returns something its codec cannot carry. QuickJS converts
lossily instead — a cyclic object comes back as the string `"[object Object]"`,
because the guest-to-host dump happens before any serializer can object.
Normalizing that would spend real CPU on every program to improve the error
message of a program that is already wrong. `P3` is the contract: neither
behavior returns the value.

**X10. Per-host-call payload bound.** QuickJS enforces `L6`'s 256 KiB message
ceiling at its IPC boundary. The Dynamic Worker uses Workers RPC limits.
Connecta's shared program result policy keeps call results and result pages
within the QuickJS message ceiling on every executor. It does not raise the
argument limit or the guest's heap, CPU, execution, or returned-result limits.

**X12** described a paused sandbox and left with pausing
([#672](https://github.com/zackbart/connecta/issues/672)); the id stays retired.

**X11. Typed host rejection.** QuickJS creates and retains guest Error handles
in its host bridge and compares handles when the program rejects. The Worker
adapter stores each typed failure in a per-run host map under a random UUID.
Its private entrypoint associates that ID with the guest Error and returns only
the ID through Worker Loader RPC. The host resolves it to its own record before
upstream result shaping; unknown or forged IDs attach no typed details, and IDs
from previous runs cannot resolve. Rethrowing an earlier call's Error retains
that call's record. The guest receives a separate copy for catching errors.
Both construct `failure.call` from host-retained values, never from a guest
result, parsed guest-realm object, or printed text. The Worker codec checks own
binary-envelope properties, and completion uses captured array iteration even
when the executor runs without the Connecta guest prelude. Host failure details are
bounded before bridging (`E1`), including JSON escapes. No frame parser or
prose matching participates in classification. The guest cannot import runner
modules or repeat privileged initialization. QuickJS checks host interrupt and
deadline facts before describing a rejection. It retains a private native Error
brand check and reads only own string data descriptors for diagnostics; guest
accessors, serialization hooks, and Proxy traps do not run. Other thrown objects
receive a fixed description.

## Contributor reference

### Verification

The QuickJS child imports only the guest runtime, IPC helpers and dependency-light
error/route constants. `test/purity.node.test.ts` walks its emitted import graph
to exclude server orchestration, Effect and the MCP SDK. The shared
`InvocationFailure` constructor preserves host error identity across existing
exports and typed IPC reconstruction.

The earlier alternatives are in [decision history](https://github.com/zackbart/connecta/blob/main/decisions/0001-ethos-verdict-table.md)
([#267](https://github.com/zackbart/connecta/issues/267),
[#270](https://github.com/zackbart/connecta/issues/270)).

`test/guest-contract-cases.ts` runs on QuickJS in `test/guest-api-contract-quickjs.node.test.ts`
and on the Worker adapter with a real Miniflare Loader in `test/guest-api-contract.test.ts`.
Titles name clauses; executor-independent clauses run in both arms.
`test/codemode-compat.test.ts` pins upstream shape compatibility, minified upstream
rejection, and branded adapter acceptance across module copies.
`test/package-surface.node.test.ts` compiles the description's compact guest
declaration against `GuestApi`, checks arguments in both directions, and rejects
invented, mistyped, and missing members and authored blocks the host refuses.

| Clauses                | Test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `P1`, `P5`             | both guest-contract executors (TypeScript syntax, trailing terminators, wrapper recovery), `test/program-source.test.ts` (which semicolons and wrappers are recovered), `test/quickjs-executor.node.test.ts` (`normalizeCode`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `P2`, `X5`             | `test/guest-api-contract.test.ts` (Dynamic globals plus loader-only filesystem, HTTP, environment, egress, DNS, and local `data:` boundaries), `test/guest-api-contract-quickjs.node.test.ts` (exact absent globals and blocked imports), `test/deployment-shapes.node.test.ts` (loader-only Worker construction)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `P3`, `X9`             | `test/guest-api-contract.test.ts`, `test/execute.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `P4`                   | `test/guest-api-contract.test.ts` (no cross-run leakage), `test/execute.test.ts` (one catalog load per connector per execution)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `A1`, `A2`             | `test/guest-api-contract.test.ts`, `test/execute.test.ts` (canonical addressing), `test/server.test.ts` (bounded live connector inventory)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `S1`, `S1a`, `S2`      | `test/guest-api-contract.test.ts` (flat page, connector guides, schema keys, unfiltered browse), `test/execute.test.ts` (guide pagination/partial/no-match behavior and `$ref`/`allOf`), `test/meta-tools-search.test.ts` (mixed complete/partial ranking, stable pagination, the two safety classes), `test/typescript-signatures.test.ts` (the TypeScript format over provider and pathological schemas, search/describe parity, observed labeling)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `S3`                   | `test/guest-api-contract.test.ts` (typed uncaught bound), `test/execute.test.ts` (count limits, fan-out bound)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `S4`                   | both guest-contract executors (ordered mixed describe results with unknown-address, unknown-tool suggestion, and catalog-failure details), `test/meta-tools-search.test.ts` (top-level routing, no-suggestion, catalog-failure, and hostile-input bounds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `S11`                  | both guest-contract executors (whole reads, ceiling refusal, stash reclaim), `test/guest-api-contract-quickjs.node.test.ts` (ceiling scaling, default-limits proof), `test/program-result-cases.ts` (sealing composition)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `S5`, `S6`             | `test/guest-api-contract.test.ts`, `test/execute.test.ts` (`unwrapMcpResult`, fail-closed annotations, activity parity)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `S7`                   | `test/guest-api-contract.test.ts`, `test/execute.test.ts` (parallel calls and shared admission)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `S8`, `E1`, `X11`      | both guest-contract executors (caught call, discovery, utility, removed-function, and forgery cases; typed promise rejections), `test/quickjs-executor.node.test.ts` (oversized messages, private transport, forged outcomes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `S9`                   | `test/result-shapes.test.ts` (value exclusion, bounds, merging, LRU and time expiry, runtime isolation, read-only admission, declared precedence, definition invalidation, unwrapped MCP results, discovery provenance, copy isolation, failure isolation)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `S10`                  | `test/resource-read.test.ts` (qualified routing, whole-connector grants, personal credentials, redaction, admission, timeout, cancellation and downstream MCP reads), both guest-contract executors (successful resource reads and caught/uncaught typed failures)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `E2`, `E8`             | `test/guest-api-contract.test.ts` (code → `retryable`, caught, parallel, and uncaught validation recovery, a conflict's bounded `current`), `test/meta-tools-call.test.ts` (direct, destructive, provider fallback), `test/validate.test.ts` (bounded payload-free findings), `test/errors.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `E3`, `E4`             | `test/guest-api-contract.test.ts`, `test/execute.test.ts` (`auth_required`, destructive reroute), `test/identity-write-journey.node.test.ts` (read-only refusals before validation or dispatch, actual QuickJS)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `E5`                   | `test/guest-api-contract.test.ts` (execution-failure channel, in-flight `cancelled`), `test/execute.test.ts` (admission), `test/executor-admission.test.ts`, `test/quickjs-executor.node.test.ts` (mid-run shutdown)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `E6`, `X8`             | `test/guest-api-contract.test.ts` (unknown and inherited members, retained error identities), `test/quickjs-executor.node.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `E7`                   | `test/guest-api-contract.test.ts` (refusals about a `503`-named connector), `test/errors.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `R1`, `R2`, `R3`, `R4` | `test/guest-api-contract.test.ts` and `test/guest-api-contract-quickjs.node.test.ts` (small pass-through, shared return paging and unavailable fallback, no repeated writes, live authority), `test/program-result-cases.ts` (reconstruction, redaction, notice survives a 2,000-character spill)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `M6`, `M9`             | verdicts; `R2`'s guard, `M1`'s strict typing, and `M2`'s collect-then-deliver are their enforcement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `R5`                   | `test/guest-api-contract.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `R6`–`R9`              | `test/guest-api-contract.test.ts` (normal result keys, a throw after a completed read pages it from the log), `test/execute.test.ts` (opt-in operation aggregates, failure paths, payload exclusion, the call log's outcomes, retained reads, slow header writes, reused native handles in a full stash and after a failed header write, writes and host-call and write budget refusals), `test/program-writes.test.ts` (a source write served as `read-repeatable` whose answer was lost logs `unknown`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `Y1`, `Y2`, `Y3`       | `test/guest-api-contract.test.ts` (one attempt per call, retryable flags by code)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Y4`                   | `test/meta-tools-call.test.ts`, `test/call-admission.test.ts` (one attempt, retry hints, caller reissue)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `L1`, `L2`             | `test/guest-api-contract.test.ts` (in-flight call fails `cancelled`), `test/execute.test.ts` (cancels outstanding host calls, discovery included, and refuses discovery after the run; a cancelled wedged executor, or one whose `acquire()` ignores the signal, returns promptly and releases its lease)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `L3`, `X1`             | `test/guest-api-contract.test.ts` (short-deadline executors, read caps, write exemption, the write gate, the final dispatch gate, a write on the wire at the ceiling and a stall after a write), `test/node.node.test.ts` (upload counts against the ceiling, arrival comes only from the host), `test/program-writes.test.ts` (what makes a failed program retryable), `test/meta-tools-call.test.ts` (direct and native calls at the final gate and under the dispatch floor), `test/execute.test.ts` (calls and reads under the dispatch floor), `test/invocation-pipeline.test.ts` (the physical-send check after a remote MCP reconnect or an `api()` credential refresh, with a wrapper control), `test/remote-mcp-write-once.test.ts` and `test/api-oauth.test.ts` (a read sent once whose replay after a 401 and a refresh is refused stays sent), `test/request-admission.test.ts` (a 65 s downstream behind a 60 s client on a fake clock, with the old ceiling as its control), `test/execute.test.ts` (the watchdog ends a never-settling executor, frees the default pool, spares a slow run, and falls back from an unusable value) |
| `L4`, `L8`, `L9`       | `test/guest-api-contract.test.ts`, `test/execute.test.ts` (shared discovery/call budgets and terminal catch-and-continue loops and queued-write cancellation on both executors; `budget()` counters, read-only and read-program writes, writes admitted then unsent, the out-of-time zero, and the deadline under polling)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `L5`, `L7`, `X2`       | `test/quickjs-executor.node.test.ts` (CPU, heap), `test/execute.test.ts` and `test/executor-admission.test.ts` (bounded admission and queue), `test/executor-requests.test.ts` (queued handoffs and refusal shape across separate workerd requests), `test/request-context.node.test.ts` (queued and QuickJS host-call request context)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `L6`, `X10`            | `test/guest-api-contract-quickjs.node.test.ts` and `test/guest-api-contract.test.ts` (whole oversized reads and one-write pageable handles; reads from run memory with no result storage, the memory bound's stash fallback, a failed run's single retained copy, a write stashed before its program continues), `test/execute.test.ts` (run end releases held reads), `test/request-reads.node.test.ts` (a 600 KB program read's D1 count), `test/sqlite-storage.node.test.ts` and `test/storage-sql-d1.test.ts` (SQL stash and native D1 fault probes), `test/quickjs-executor.node.test.ts` (bridge and IPC bounds for arguments and result; the address in the over-bound message)                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `V1`–`V4`              | `test/guest-api-contract.test.ts` (dispatched calls, every refusal class including an address no connector owns, the friction each derives, no execution event by default), `test/identity-write-journey.node.test.ts` (opt-in real-program utility/program rows, payload exclusion and detached writes), `test/activity.test.ts` (the shared code → friction table, the identity clamp, the one-attempt floor), `test/browser/operator-ui.spec.ts` (identity changes), `test/sql-storage-contract.ts`, run by `test/sqlite-storage.node.test.ts` (historical activity rows still round-trip)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `V5`, `W9`             | `test/program-writes.test.ts` (unawaited program drain, failed-program accounting), `test/identity-write-journey.node.test.ts` (committed ambiguity, reconciliation and physical writes), `test/invocation-pipeline.test.ts` (the gate after validation, an unrecorded refusal)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `W10`, `W12`           | `test/identity-write-journey.node.test.ts` (real HTTP/MCP and QuickJS: write budget, read-only discovery and refusal, named guide, pool inheritance/reopening and connector policy), `test/program-writes.test.ts` (construction refusals and classification drift), `test/browser/operator-ui.spec.ts` (the badge)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `M1`                   | `test/guest-api-contract.test.ts` (invalid emits throw catchably, accept nothing), `test/execute-emit.test.ts` (rejected shapes, bounded native snapshots, paging before metadata traversal, and cyclic presentation refusal)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `M2`, `M3`             | `test/guest-api-contract.test.ts` (delivery order, truncated return plus delivered blocks), `test/execute-emit.test.ts` (envelope, `structuredContent`, byte-for-byte no-emit path)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `M4`                   | `test/guest-api-contract.test.ts` (discard is visible), `test/execute-emit.test.ts` (structured and plain paths), `test/quickjs-executor.node.test.ts` (mid-run shutdown)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `M5`, `M7`             | `test/execute-emit.test.ts` (both budgets fail the crossing block; host-call budget untouched)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `M8`                   | two arms passing one case table, `test/codemode-compat.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `M10`                  | `test/execute-emit.test.ts` (aggregate present, numbers only, absent when nothing emitted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `X4`                   | `test/guest-api-contract.test.ts` (string logs only), `test/quickjs-executor.node.test.ts` (logs before cancellation)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `X3`, `X6`             | `test/quickjs-executor.node.test.ts` (cancels a running child, never-settling await), `test/execute.test.ts` (a wedged executor stops being awaited)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `X7`                   | `P3`'s tests; the Workers superset is deliberately unused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

The surface itself is checked by `test/server.test.ts` (the exact tool list)
and `test/program-writes.test.ts` (deployment policy and classification construction refusals).

### Adding a guest function

`src/guest-functions.ts` lists every `connecta.<name>` function once, as
guest-safe data with no host code or imports. The guest runtime builds the
frozen namespace from it, so the runtime source stays one self-contained string
that QuickJS and the Worker executor evaluate unchanged. `execute.ts` admits
each bridge call by the entry's budget class and binds it by name to a host
implementation, and the `execute_code` description joins each entry's compact
declaration and names the functions that spend no host call.

| Function    | Budget     | Purpose                                                                      |
| ----------- | ---------- | ---------------------------------------------------------------------------- |
| `search`    | `hostCall` | Searches the catalog and returns one flat page of `{ tools }`.               |
| `describe`  | `hostCall` | Describes exact addresses, one entry per address in order.                   |
| `call`      | `hostCall` | Calls one tool and inlines transfer pages and native content.                |
| `read`      | `hostCall` | Reads one advertised resource URI.                                           |
| `result`    | `hostCall` | Reads a retained result whole, or pages it by page or UTF-8 byte offset.     |
| `skill`     | `hostCall` | Fetches a skill's text by exact name, or one file it lists by relative path. |
| `budget`    | `none`     | Reports the run's remaining host calls, writes, and time to send calls.      |
| `emit`      | `emission` | Forwards a content block to the client; needs no await.                      |
| `unawaited` | `once`     | Tells the host a program read a result field off an unawaited call.          |

A `hostCall` function spends one host call at the provider gate (`L4`, `M7`) and returns a
Promise whose result fields mark an unawaited read. The runtime wraps
`provider.<name>`, or its own local of that name when the entry is `wrapped`,
as `call` is. A `none` function spends nothing and has no attempt cap, so
it may only read the run's own state and must change nothing it reports. An `emission` function spends none, is bounded by the emission
collector and an attempt cap, and returns a tracked thenable. A `once`
function accepts one call per run, ends the run on a second, and is called only
by the runtime, never from the namespace.

To add a function:

1. Add its entry to `GUEST_FUNCTIONS`: name, budget class, compact
   declaration and a one-line JSDoc purpose. A `wrapped` function also needs a
   guest-side local of the same name in `guestInitializer`.
2. Add the member to `GuestApi` in `src/guest-types.ts`. The package-surface
   declaration test fails until the compact declaration and `GuestApi` agree.
3. Bind its host implementation in `sandboxProvider`'s `operations` in
   `src/execute.ts`. Typecheck fails while a registry entry has no binding.
4. Add behavior cases to `test/guest-contract-cases.ts`, which run on both
   executors. The namespace-membership and missing-await cases cover the new
   entry without edits.
5. Document its clause in this guide and add its row to the table above; the
   package-surface test compares the table with the registry.
