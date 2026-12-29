# Code mode — the guest API contract

The `execute_code` contract: capabilities, results, failures, retries, limits,
writes and activity. QuickJS in a Node child process and `workerExecutor()`
around upstream `DynamicWorkerExecutor` on Workers implement it. A divergence
not listed under [Executor exceptions](#executor-exceptions) is a bug, and a
third executor is implementable from this page.
[`meta-tools.md`](./meta-tools.md) owns the top-level tools. Clause ids (`A1`,
`E3`, …) are stable and cited by test titles; retired ids (`P6`, `A3`–`A5`,
`W1`–`W8`, `W11`, `X12`) are never reused.

The guest functions, their arguments and their result fields are the published
`GuestApi` type exported from `@zackbart/connecta`. The `execute_code`
description declares a compact, type-checked copy, so an agent has the shapes
before it writes a program. This page states what those declarations cannot.

## Task routes

For normal endpoint work, start with [Operating an endpoint](./operating.md);
the [agent index](./README.md) routes other work.

- Wire a shipped or custom executor: [deploy-time capability](#deploy-time-capability),
  [executor requirements](#what-an-executor-must-implement), [exceptions](#executor-exceptions).
- Write a portable program: [the program](#the-program), [addressing](#addressing),
  [the surface](#the-surface).
- Discover and call tools: [search](#connectasearch), [describe](#connectadescribe),
  [call](#connectacall), [parallel calls](#parallel-calls).
- Page results, load skills or read resources: [result and skill](#connectaresult-and-connectaskill),
  [read](#connectaread), [results](#results-and-projection).
- Emit rich output: [emitted output](#emitted-output).
- Handle errors, writes or cancellation: [errors](#errors), [retries](#retry-semantics),
  [limits](#cancellation-and-limits), [writes](#writes), [activity](#activity).

## Deploy-time capability

`createConnecta()` requires `executor`; construction fails without one. On
Node, install the optional `quickjs-emscripten` peer:

```ts
import { createConnecta } from "@zackbart/connecta";
import { quickJsExecutor } from "@zackbart/connecta/quickjs";

createConnecta({ executor: quickJsExecutor(), readOnly: false /* connectors, auth, storage… */ });
```

`quickJsExecutor()` runs each program in a fresh QuickJS context inside a
pooled Node child process and bounds CPU, wall time, memory, stack, queue,
result, log and IPC. Keep `@zackbart/connecta/quickjs` external in server
bundles so the child entry stays on disk. The
[Node template](../templates/node/README.md) has the full setup.

On Workers the Worker Loader is the sandbox; Dynamic Workers require the Paid
plan:

```ts
import { workerExecutor } from "@zackbart/connecta/worker";

createConnecta({ executor: workerExecutor({ loader: env.LOADER }), readOnly: false /* … */ });
```

`workerExecutor` takes `loader`, optional `timeout` (50 s, `L3`) and optional
`admission: { concurrency, maxQueueSize, queueTimeoutMs, retryAfterMs? }`,
which replaces all four defaults: two active runs, eight queued, a 40-second
queue deadline (leaving a queued run time inside the response ceiling, `L3`)
and a one-second `retryAfterMs`. An omitted `retryAfterMs` equals
`queueTimeoutMs`. The pool belongs to the executor instance, so one built per
isolate bounds that isolate, not the deployment or a caller. `bindings`,
`modules` or `globalOutbound` violate `P2`. The
[Worker example](../examples/worker/README.md#code-mode) has the full setup;
keep the Worker's optional peer.

Shipped executors carry a version and lifecycle brand, and an unbranded
executor, including a bundled copy of upstream, is refused. A custom sandbox
opts in with `executor: customExecutor(myExecutor, { lifecycle: "self-managed" })`
from `@zackbart/connecta`. It then owns guest termination and cleanup at budget
exhaustion, cancellation and deadlines; the wrapper only delegates.
Construction refuses unknown options, retired ones included (deployment
`surface` and `trust`, `execute.resumableWrites`, `execute.pausedRunTtlSeconds`),
and a connector's `approval`.

## What an executor must implement

`Executor`, `ExecutorProvider`, `ExecuteResult` and `AdmittingExecutor` in
`dist/types.d.ts` declare the seam; structural compatibility without
`customExecutor()` is refused. Connecta passes exactly one provider, named
`connecta`. An executor must:

1. **Expose each provider as a guest global** whose properties are its `fns`,
   called with the program's arguments and awaited. The prelude binds the
   `skills` alias. `unawaited` is called by the prelude at most once per run
   and spends no host call; the host accepts one notice and ends the run with
   `budget_exceeded` on any further call, so exposing it directly buys no
   uncounted round trips.
2. **Evaluate `prelude` after the provider globals exist and before the
   program.** It is trusted host code. Capture runner intrinsics first;
   privileged initialization must be single-use.
3. **Marshal values as JSON** both ways (`P3`), and reject a host call whose
   function is not an own property of `fns`.
4. **Return, never throw, for a failed program.** Set `error` and leave
   `result` undefined. Rebuild a rejected host `InvocationFailure` as a guest
   Error with `code`, `retryable` and `details`, and keep its identity in
   executor-owned state; if that same Error escapes the program, return its
   typed details in `failure.call`. A wrapped or copied Error is
   `program_error`. Build outcomes only through the host-owned bridge, never by
   parsing guest output, returned values or thrown look-alikes. No secret in the
   guest realm authenticates anything, and guest module specifiers, dynamic
   imports included, must not resolve runner internals. A compilation failure
   returns `failure: { name, line? }`; a sandbox timeout adds
   `failure.timeout: { elapsedMs, deadlineMs }`.
5. **Capture `console.log`, `console.warn` and `console.error`** into `logs`
   in call order (`R5`), bounding what it keeps.
6. **Bound the guest**: wall clock, memory, stack and CPU (`L3`, `L5`), within
   `P2`/`X5`. Settle `execute()` on your own deadline and publish it as
   `deadlineMs`, a positive whole number of milliseconds below
   `execute.watchdogMs`. Connecta stops waiting at `execute.watchdogMs` and
   reports the sandbox unresponsive. Without `deadlineMs`, reads end only just
   before `execute.watchdogMs`, so a slow read can leave the program no time.
7. **Grant no ambient authority.** Never use `eval` or `node:vm`; every
   capability arrives through `fns`.

An `AdmittingExecutor` returns a once-executed lease from `acquire()` for its
own admission (`L7`); otherwise connecta admits through `admission.code`.
`/health` and `connecta doctor` report `name`, falling back to the constructor
name, which minifiers may rewrite. Emission is another provider function
(`M8`).

## The program

**P1.** A program is one JavaScript `async` arrow expression, evaluated once;
its resolved value is the result. The host strips trailing semicolons, keeps
comments, and recovers one JavaScript fence (even inside prose),
`export default` around an async arrow, or one named `async function`
declaration with simple parameters. Multiple fences, extra statements
(`async () => 1; 2`) and bare statement bodies are not recovered.

**P2.** The only capabilities are the `connecta` functions, captured
`console.log`/`warn`/`error`, and the platform's `atob`, `btoa`, `TextEncoder`
and `TextDecoder` (UTF-8). They convert values and reach nothing. Anything else a runtime exposes is outside the
portable contract and must not be used; QuickJS grants none of it, and a
loader-only Dynamic Worker denies egress and filesystem access but exposes the
builtins in `X5`. Denied egress does not stop a read tool's arguments from
carrying data. `execute_read_code` uses the same guest API under the
[read-program refusal rules](./meta-tools.md#read-programs); an explicit
`read-repeatable` override can admit a source write there.

**P3.** Values cross the bridge as JSON. A value outside JSON (a cycle, a
`BigInt`, a function, a class instance) never round-trips: it ends the run with
an error or converts lossily, by executor (`X9`).

**P4.** Nothing survives an execution: no module scope, cache or scratch
storage, and no request-bound object outlives its request. Within one
execution, host calls share one downstream request scope. `S9`'s observed
output shape is host catalog metadata; a later program never receives a prior
value.

**P5.** Plain JavaScript only; TypeScript syntax is a syntax error. Portable
code does not import, and neither executor exposes `require`. QuickJS runs
with `TZ=UTC`, so local time matches a Dynamic Worker's.

## Addressing

**A1.** A tool has one canonical address, `<connectorId>.<toolName>`, exactly
as discovery returns it, called with `connecta.call(address, args)`.
Punctuation is preserved; nothing is converted to a JavaScript identifier.

**A2.** Connectors create no guest globals, so any connector id stays usable
through its address. The tool description lists connector ids within its byte
budget ([discovery context](./meta-tools.md#discovery-context)); search or
describe finds the rest.

## The surface

The namespace holds the eight declared functions plus `skills`, an undeclared
alias of `skill` with the same accounting. It has no inherited members; an
unknown property is undefined and calling it is a guest `TypeError`. All
return Promises; `emit` also works without `await`. Every function except
`budget` and `emit` spends one host call (`L4`).

### connecta.search

**S1.** Returns the same flat page as `search_tools`
([lexical discovery](./meta-tools.md#lexical-discovery) owns ranking,
`absence`, `queryAnalysis`, `alsoOn`, `readyCalls`, account matching,
`catalogErrors` and `staleListings`). Read `catalogErrors` and any `absence`
before selecting a tool; when a named account's catalog did not answer, search again with
`connector` set to it before calling. Rows omit fields that do not apply, so
test optional fields first. Rows carry no `annotations`; describe returns
them. An `S9` shape carries `outputSchemaSource: "observed"`.

Programs default to `includeSchemas: "typescript"`, `includeSchemaKeys: true`
and `offset: 0`: one `signature` per row
([TypeScript signatures](./meta-tools.md#typescript-signatures), byte-identical
to `search_tools`), `schemaFormat: "text"`, about half the bytes of JSON rows.
`"json"` returns `inputSchema`/`outputSchema` with `schemaFormat: "json"`;
`"compact"` returns text shapes with required fields first and no property
prose. Compact shapes and signatures share these bounds, per half:

- 1,024 UTF-8 bytes per rendered shape, at most 256 of them per enum node;
- 2,000 visits per shape across nodes, names, literals, any constraint-free
  retry and its key-only fallback;
- `$ref` text resolved once per walk.

Exhausted work renders `unknown /* truncated */`, and a shape-wide cap stays
structurally valid; a capped enum keeps whole values, then `unknown` and an
exact omitted-value count; an empty enum is `never`. `prefixItems` is a tuple
whose rest is the declared `items`, `unknown[]` when open, or none when `items`
is false; `dependentSchemas` and `if`/`then`/`else` keep the base shape plus
`/* conditional */`; `$dynamicRef` resolves a same-named definition like `$ref`
and is `unknown` when unresolved. Any cap or approximation sets `inputSchemaTruncated` or
`outputSchemaTruncated`; use `"json"` for exact constraints.

**S1a.** `connector` loads only that catalog; omit it only when the
integration is ambiguous. `safety: "readOnly"` selects stored read verdicts,
`"approvalRequired"` stored write verdicts, omitted or `"all"` both. Filters
grant nothing and change no admission. Writes a scope refuses are listed with
`classification: "write"` and `callable: false` (`W12`,
[refused writes](./meta-tools.md#refused-writes)); calling one is
`read_only_endpoint`. A name the scope's catalog lacks is `unknown_tool`.

**S2.** A requested object schema carries `inputKeys`, `requiredInputKeys`
(declared properties only) and `outputKeys`, the names the rendered schema
shows. Select on inputs, truncation, safety and outputs, not lexical rank. A
non-object schema carries no lists (absent means read the schema; `[]` would
claim no fields); a zero-input object has `inputKeys: []` and
`requiredInputKeys: []`; a truncated side omits its list. The lists come from
the rendering walk, so a top-level `$ref` resolves and `allOf` composes. `includeSchemaKeys: false` drops them.

**S3.** Invalid discovery arguments and a row too large to return throw
`invalid_args` or `result_too_large` with a correction hint (`E1`):
`limit` outside 1–100, a negative or fractional `offset`, a non-string
`query`, or a `connector` over 512 UTF-8 bytes (refused whole). A guest page
ends before the row that would pass 256,000 serialized bytes, so follow
`nextOffset` while `hasMore` for the complete result.

### connecta.describe

**S4.** Returns `{ tools }`, one entry per address in order; one bad address
never fails the call. A failed entry has `error` and `errorDetails`
(`code`, `message`, `retryable`, a route-aware `nextAction`, up to three
canonical `suggestions` on a close miss, auth recovery as in `E1`, else only
`retryAfterMs`), and its echoed `address` is clipped to 512 UTF-8 bytes with
`…`; entry order ties it to its request, and successes keep canonical
addresses. A catalog failure's `message` is Connecta's own fixed text,
never connector-supplied error text. Format defaults to JSON Schema
(`schemaFormat: "json"`). More than 100 addresses is `invalid_args`; the
whole response must fit 256,000 bytes, and the batch is never shrunk to fit.
Full descriptions share a 32 KiB budget per call in address order; an entry
that does not fit gets its search summary (at most 160 UTF-16 code units and
480 bytes, outside the budget, so 100 addresses return at most 80,288 bytes of
summaries) with `descriptionTruncated: true` when text was left out; a later,
shorter entry may still fit. `fullDescriptions: true` lifts the budget.
Compact describe keeps property prose within an 8,192-byte cap per shape and
the 2,000-visit budget, setting the truncation flags when capped;
`"typescript"` uses the same caps per half, with prose as JSDoc. An `S9` shape
carries `outputSchemaSource: "observed"`, and its signature says so inside
`Promise<…>`.

### connecta.call

**S5.** `connecta.call(address, args?, { timeoutMs? })` or
`connecta.call({ address, args?, timeoutMs? })`; any other form is
`invalid_args` naming both signatures, before discovery. Check `format` before treating `data` as
an object: MCP `structuredContent` or `toolResult` is `json`; all-text content
is `json` when it parses, else `text`; API strings are `text`, other API values
`json`. A downstream `isError` throws. `account` is set by Connecta from the
connector's declaration, never the downstream; pages and errors omit it. An
inline MCP result with image, audio, resource or resource-link blocks also has
`content`, even when `data` comes from `structuredContent` or `toolResult`,
whose shape it keeps; if only that presentation is too large or failed to transfer, `data`
stays and `contentResult` carries its handle or an unavailable notice. When it
has a `resultId`, page it with `connecta.result(result.contentResult)`;
`emit(result)` then refuses with `result_too_large`. A notice without one
cannot be paged. Values
over the 1 MiB inline cap return a `format: "paged"` handle (`L6`); follow its
`hint`. A handle without `resultId` cannot be paged: follow its guidance, and
for a write read the target to verify the outcome.

**S6.** Every call goes through the same catalog, fail-closed read-only
predicate, admission, credential containment, timeout classification, health
accounting and activity as an ordinary meta-tool call. Config decides whether a
call runs (`E4`, `W12`); nothing a program does decides it or widens what it
can reach. The sandbox is extra containment, not a second boundary.

### connecta.result and connecta.skill

**S11.** `L6` decides whether a call returns data or a handle. An explicit page
returns only its byte window; `{ all: true }` has the ceiling below; `R2` bounds
the final return.

`connecta.result(handleOrId, { all: true })` returns the whole stored value as
`{ data, format }` for one host call, however many transfer pages it takes. A
handle's `valueFormat` decides the format; a bare id parses as JSON when it
can, so pass the handle when the difference matters. JSON that no longer
parses (redaction replaced a number) throws an ordinary `Error` that says to
page instead. `all` takes no other option, and `{ all: false }` is ordinary
paging; each transfer page has the same
bindings, rechecks and deadline as an explicit page, so an unpublished result
(`R4a`) fails with its code and a slow page is a catchable `timeout`.

The read ceiling is 1.5 MiB of stored UTF-8, the executor's `maxReadBytes`.
`quickJsExecutor()` scales it by `cpuTimeMs / 250`, at most 2 MiB and a
sixteenth of `memoryLimitBytes`. Past the ceiling the call spends one host call
and throws catchable `result_too_large` with the size and ceiling, handing the
guest no page or continuation; page with `{ offset }` instead. Reading whole leaves the stash in place.

Paged reads return the `GuestResultPage` fields, with offsets and sizes in
UTF-8 bytes. Pages obey the original call's inline cap and a 32 KiB bridge
ceiling; nominal windows are at least four bytes, both edges aligned to UTF-8;
`page` is zero-based and exclusive with `offset`; keep `maxBytes` fixed while
incrementing pages. Reassemble inside the program and return a
reduction. A stash binds the admitted subject, principal, endpoint/pool,
request origin, connector and tool; each page rechecks that binding and current
authentication, grants and pool membership, and output whose retained or
current served classification is a write needs current write access to its
address, exact grants included (`R4`). A mismatch, revoked access, an old
entry without bindings, or an unknown or expired id is `not_found`; a storage failure is `unavailable`.

`connecta.skill(name)` resolves the same URI, compatibility name or bare
connector id as the top-level `skills` tool within the admitted connector view
([connector guides](./meta-tools.md#connector-guides-and-skills)), returning a
local guide without frontmatter; an unknown name is `not_found`. It also
accepts `{ name }`; anything else is `invalid_args` naming
`connecta.skill("usage")`. `connecta.skill(name, { file })` (or
`{ name, file }`) returns one file the manifest lists. A path it does not list,
or one with `..`, a leading `/`, a backslash or an empty segment, is
`not_found`; a non-UTF-8 file is `unsupported_capability`
([skill sources](./meta-tools.md#deployment-skill-sources)).

### Parallel calls

**S7.** Use `Promise.all` when any failure should fail the program, or
`Promise.allSettled` to keep every outcome in order. Parallel calls use the
same admission, budget, deadlines and activity as sequential ones; there is no
batch contract.

**S8.** A rejected promise keeps the error's `code`, `retryable` and `details`.
Project those fields before returning; an `Error` is not a JSON result.

**S9.** A successful read whose provider declared no `outputSchema` passively
teaches discovery the shape of its unwrapped result: field names and broad JSON
types only, never values, arguments, code, credentials or errors, though
property names may be user-authored. Observed shapes stay open and
all-optional, are labeled `outputSchemaSource: "observed"`, merge in a
process-local 256-entry LRU cache that expires entries after 24 hours or when the
tool definition changes, and always lose to a provider declaration. Inference
stops at depth 6, 128 nodes, 48 properties per object, 32 array items and
128-byte names, and discards `__proto__`, `constructor` and `prototype`; a
tool definition over 64 KiB or an observed schema over 16 KiB is ignored. A
failed call or failed result processing learns nothing, an observation failure never fails a call, and
nothing is persisted or sampled in the background.

### connecta.read

**S10.** Reads a downstream resource through a connector that implements
`readResource`. The address is exactly
`resource://<connectorId>/<encodeURIComponent(downstreamUri)>`, at most 8,192
UTF-8 bytes, with the downstream URI encoded once and carrying a scheme and no
control characters. Bare URLs, malformed encoding, routing userinfo, ports and
extra routing query or fragment fields are `invalid_args`. A remote MCP
connector first loads its complete, paginated resource inventory, then, when the
decoded URI matches none of it exactly, its complete template inventory. The
URI must exactly match an advertised resource or an advertised URI template with its scheme and authority fixed (RFC 6570 scalar
and list expansions, prefix modifiers, `{+path}` and `{/p*}`; mixed exploded
composites are unsupported). Variables cannot supply authority, backslashes, dot
segments, a scheme change, query delimiters, controls or Unicode format
characters under any percent encoding; decoding stays strict, and a literal
`%25` stays a percent sign. Otherwise it is `not_found` before any
downstream read. An adjacent or delimiter-ambiguous template is `resource_template_ambiguous`;
matching past 262,144 combined template and URI characters is
`resource_match_budget_exceeded`. Operator status records each typed refusal
once, without URI or template text. Connecta passes an admitted URI to the
configured endpoint as an opaque `resources/read` argument and never fetches it.

A read needs the whole connector on the endpoint: plain `/mcp`, or a pool whose
`tools` lists the connector id; exact-address pools authorize no resources. An
absent, hidden or tool-restricted connector is `unknown_address`; one without a
reader is `unsupported_capability`. The URI and extra arguments cannot select
another credential owner or downstream subject. The result is the downstream `{ contents }`, not unwrapped or parsed;
downstream skill text gets an origin label. Each read spends a host call, uses
the connector's call admission as `resources/read` under one deadline for
admission and dispatch (cancellation releases the permit), makes one attempt, bypasses
response caching and never starts authorization. A downstream miss is
`not_found`; a mid-call input request is `input_required_unsupported`. Values
and failures are redacted like `call`. URIs and bodies enter no activity or
diagnostics, which use the fixed operation name `read`. Programs get no resource listing, templates or subscriptions.

### connecta.emit

Forwards native call content or an authored block; [Emitted output](#emitted-output)
(`M1`–`M10`) is its contract.

### connecta.budget

Reports what the run has left so a loop can return partial results before the
terminal budget stop (`L4`); its clause is `L9`.

## Errors

**E1.** Three channels:

- A caught host failure is an `Error` with `message`, `code`, `retryable`,
  `data` and `details`.
- An uncaught tool, resource or discovery failure reaches the model as
  `{ error: { code, message, retryable, … } }` with `isError`.
- A program or execution failure (`E5`, `E6`) is
  `{ error: { code, message, retryable, details? } }`.

Host rejections keep their classification caught or uncaught; guest-side
failures (whole-result JSON parsing) have none and are `program_error` if
uncaught. Branch on `code` and `retryable`, never on prose. `message` is at
most 2,000 JSON-serialized characters, cut between tokens with
`… [truncated]`. `data` and `details` carry the same classification within
3,700 characters; recovery metadata that would
not fit is dropped whole, keeping `code`, `message`, `retryable` and
`retryAfterMs`. `unavailable` may add `details.host` (an HTTP(S) origin of at
most 253 UTF-8 bytes) and `details.code` (a network or transport code, or
`timeout`, of at most 32 bytes); neither enters activity.

On hosts without URL elicitation, auth failures from `call`, search
`catalogErrors` and describe `errorDetails` carry `recovery`, `nextAction` and
the handoff in `error.data`/`details`: an OAuth `authorizationUrl` and
`instructions`, or an operator's `operatorUrl`, credential fields and
instructions. Give the handoff to the user or operator. One run reuses one
handoff per connector. Use `authorize_connector` for a fresh link.

**E2.** `retryable` is what connecta reports; `Y3` is what a program may do. A
provider maps each downstream failure to the code that says what to do next and
never invents a cause. Codes owned elsewhere: resource-template codes (`S10`),
`executor_*` (`E5`), and `destructive_tool_requires_approval`,
`input_required_invalid`, `input_required_limit`, `downstream_oauth_required`,
`oauth_revocation_failed`, `provider_permission_denied` and
`auth_replay_refused` ([meta-tools](./meta-tools.md)); all are non-retryable
except `executor_overloaded`. Retryable codes are `rate_limited`, `unavailable`,
`timeout` (per operation), `catalog_lookup_failed` (per cause) and
`connector_call_failed` when the connector's verdict says so; the rest are
`retryable: false`. `unknown_tool`, `invalid_args`, `catalog_lookup_failed`,
`connector_call_failed` (anything else the connector threw), `program_error`
(`E6`), `cancelled` (`E5`) and `executor_failed` (a malformed executor result)
mean what they say. The others:

- `unknown_address`: no visible connector owns the address or grants the resource reader.
- `unsupported_capability`: the connector has no resource reader; the operator must configure one.
- `read_only_endpoint`: a write on a read-only endpoint or connector, or one a pool's `readOnly` list refuses (`E4`).
- `auth_required`: the credential is missing, expired or rejected (`E3`).
- `not_found`: the downstream answered and the thing is absent, the one code
  that means skip this id rather than stop; raised only where the provider
  tells absence from a permission gap.
- `conflict`: such as a stale base. For a known refusal, re-read and reapply
  against the current base; `current` may carry up to 20 whole-number fields. With
  `writeOutcome: "unknown"`, reconcile the whole write first.
- `input_required_unsupported`: a downstream asked for input. A read gets a
  `nextAction` for the direct call; a write is an unknown outcome to reconcile.
- `unavailable`: `details.host`/`details.code` never carry paths, queries,
  credentials or provider prose.
- `timeout`: `details` may carry `operation`, `stage`, `elapsedMs`/`deadlineMs`,
  or `remainingMs`/`minimumMs` for a dispatch-floor refusal; at stage
  `run deadline`, `write gate` or `dispatch gate` the call was not sent (`L3`).
- `result_processing_failed`: processing failed after a completed call, which
  may already have applied (`L2`).
- `result_too_large`: a discovery response or whole read passed its bound.
- `result_not_retained`: the result's run did not publish it (`R4a`); rerun a
  read, never a write.
- `budget_exceeded`: a host-call, write or emission budget ran out.
- `write_outcome_unknown`: a sent write has no proven outcome (`W9`).

**E3.** `auth_required` carries the `call_tool` recovery envelope:
`connector`, `operation`, `recovery` (`oauth`, `operator_config` or
`unavailable`), a `nextAction` with the handoff
([authorization recovery](./meta-tools.md#authorization-recovery)) and a
`retry` sentence. A program cannot recover credentials: stop and let the
failure reach the model. An auth error on a call that may have run (a write of
unknown outcome, or a read sent without fresh classification) is marked
`reconciliationRequired: true`, and its handoff says to re-read the target. If
the final error has `writes.unknown > 0`, `writeOutcome: "unknown"` or
`reconciliationRequired: true`, reconcile at the target before any fresh write.
Give a handoff URL and instructions to the operator; an unavailable handoff is
`nextAction: { action: "contact_operator" }` with the repair in
`instructions`; without a handoff, meta and native endpoints return
`nextAction: { tool: "authorize_connector", arguments: { connector } }`. Never
replay a program with successful or unresolved writes; after recovery, a read
may be retried when its guidance permits.

**E4.** Write policy is `W12`. A policy refusal is `read_only_endpoint` before
validation and dispatch, with no next action for that write. Generated code
cannot change the endpoint or mint capabilities; approval belongs to the
client.

**E5.** Failures of the execution never appear inside the guest: admission
refusal (`executor_overloaded`, retryable, with `retryAfterMs`), cancellation
(`executor_cancelled`), shutdown (`executor_closed`), deadline expiry, an
executor that never settles (`L3`) and sandbox crashes reach the model as an
error result. A host call in flight at cancellation fails with `cancelled`,
catchable but never worth acting on. Shutdown after a program started reports
accepted blocks as discarded (`M4`); a failure before execution started
carries no discard fields. A returned `error` field is a failure even
when empty (`Program Error: Execution failed without an error message.`). A
failed run's `error.message` is at most 4,096 characters as a JSON string, cut
before a token with `… [truncated]`.

**E6.** A guest `TypeError`, `ReferenceError`, syntax error, invented API or
thrown value is `program_error`, with `message` `Program <name>: <engine message>`
(the name once), a bounded `details.name`, `details.line` or null, and a fixed
`details.hint`. Hints never contain program text, field names or values. They
cover imports, `require` and filesystem access, a shadowed `connecta`, invented
globals such as `callTool`, a `TypeError` about a non-function, non-iterable or
property of undefined or null in a program whose code outside comments names
`connecta.search`, `describe` or `call` (a conditional reminder of the result
shapes, not a diagnosis), a syntax error in source that does not start as an
expression, and a missing `await`. A missing `await` is detected at runtime,
never from source: reading `data`, `format`, `content`, `tools`,
`catalogErrors`, `total`, `text`, `resultId`, `hasMore`, `nextOffset`,
`hostCallsLeft`, `writesLeft` or `msLeft` off the Promise of any `connecta.*`
call except `emit` returns undefined and sets a per-run flag; awaiting, `then`,
`Promise.all` and `Promise.allSettled` never trip it. The prelude reports the
flag through `unawaited` before the outcome crosses, on success and failure
alike, and the hint lands on the failure or in `note` when the program
finished (`R1`).

Only an unchanged host Error keeps its classification. A new error quoting its
message, copied `code`/`details`, printed text and returned outcome-shaped
objects carry no authority, and guest edits to the JSON codec, the Object or
Promise prototypes, Promise race or species cannot change bridge decoding or
async return adoption; guest code cannot reach runner modules. Diagnostic fields are bounded
before transport, so a large error name cannot turn a failure into a success.

**E7.** `retryable` is pinned false for `unknown_address`, `unknown_tool` and
`read_only_endpoint`. Unresolved addresses and missing tools carry
`nextAction: { function: "connecta.search", arguments: { query, connector?, includeSchemas: "compact" } }`.
Caller text echoed in a message, the derived `query` or a describe entry's
`address` is clipped to 512 UTF-8 bytes with `…`.

**E8.** A remote MCP call its advertised schema rejects fails before dispatch
with `invalid_args`, every bounded `{ path, expected, received? }` finding, a
corrected `example` when one can be built, and the scoped search recovery
([argument recovery](./meta-tools.md#argument-recovery)). A declared property
reports the constraint that failed; an undeclared one reports the accepted
keys. Unsupported schemas pass through.

## Results and projection

**R1.** A program's return reaches the model unchanged except for `R2`'s size
guard; Connecta never summarizes or selects fields. When `result` is absent and
nothing was emitted, the response carries a fixed `note`:

- after a write: `Program returned nothing. Its writes were already sent. Do not rerun it, even with a fix: read their targets in a new program.`
- after reads only: `Program returned nothing, though its calls ran. Add a return.`
- with no calls: `Program returned nothing and made no host calls. Add a return.`

When a `call`, `search` or `describe` succeeded, the note also names what it
returns (`{ data, format }` or `{ tools }`) and says to correct a field that was
undefined, since reading `.results` for `.data.results` returns nothing too.
After a write it states the shapes and still forbids a rerun.

A returned `null` is a return. A missing-await hint (`E6`) goes in `note` even
beside a value, followed by the write sentence when a write was sent.

**R2.** The return is capped at `execute.maxResultChars` serialized
characters, shared with emitted text: 24,000 by default, 4,000 to 1,000,000.
Raise it when agents need large results whole and their context can afford it;
each paging round trip costs a model step. The response carries the return
twice (text and `structuredContent`) and Connecta adds no response limit, so
keep the cap below what every client accepts (Claude Code passes at most
50,000 characters; see
[truncated direct-call results](./meta-tools.md#truncated-direct-call-results)).
Redaction cost grows with the cap. A direct read over its cap may answer with a
[preview](./meta-tools.md#previews-of-reads-over-the-cap) whose `nextAction`
program pages and reduces it; a result it cannot walk within `maxHostCalls`
gets no preview.

An oversized return is stashed and answered with `truncated`, `resultId`,
`totalBytes`, `totalChars`, `hint`, `nextOffset: 0`, an executable
`nextAction` and a bounded `preview`, the action and hint first. Within the
read ceiling (`S11`) the action reads it whole and marks where to reduce it;
past the ceiling it pages. As written it returns a prefix that fits, so
running it unedited cannot overflow again. Pages are
`floor((maxResultChars - 1024) / 6)` bytes (3,829 by default), at most the
stashed call's `maxResultBytes` and 32 KiB. If the stash is full, storage fails
or text cannot round-trip as UTF-8, the return is the bounded
`{ truncated, preview, totalChars, hint }` fallback, whose hint says paging is
unavailable: narrow the read, or for a write read the target, never rerun it.

**R3.** Truncation is a successful result, pageable without rerunning when it
carries an id that `R4a` published. If the run completed a write, the notice
opens with "This write already ran: do not call it again to see its result."
Paging an earlier write's result does not count as a new write.

**R4.** Program returns share the direct-call stash: 15-minute expiry,
aggregate capacity charges, and credential redaction before storage. A page
binds the admitted subject, principal, endpoint/pool and origin, and every tool
call, resource or skill read, local guide and catalog fact that contributed to
it: connectors of caught catalog or tool misses, connectors named in recovery
messages, guidance, scoped guides and absence rosters, and every searched
connector behind search counts, ranking and term analysis, matches outside the
returned page or offset included. Each page
rechecks that binding and current access as `S11` says: resource and
downstream skill dependencies need a whole-connector grant, catalog-only ones
current visibility. A stash read inside a program carries its dependencies to
the new return. The page cap is the smallest of the deployment's and every
contributor's `maxResultBytes`. A fully read-only endpoint cannot page
served-write results. A result id is a handle, never a grant.

**R4a.** Every result a run stashes (oversized calls, transferred reads, an
oversized return) is unreadable from other requests until the run ends and its
bytes pass the run's final secret set, including credentials and private
arguments registered after they were stored, in raw, JSON-escaped,
URL-encoded and base64 forms and split across text blocks. Executors take no part. Paging inside the run works throughout.
Stored bytes are never rewritten, so `totalBytes` and offsets issued in the run
stay valid.

An entry stays unreadable when it matched the final set, its check or write
failed, its JSON came from binary data (a typed array, `Buffer`, `DataView` or
`ArrayBuffer`, also through `toJSON`) and the set grew, or work was still
pending at the answer-by time (`execute.watchdogMs` plus at most 2 s). The
final set includes what credential reads and connectors' `closeScope` register
after the program returns, the run's own and those of requests nested in it,
such as downstream skills operations. Sealing waits for credential reads, and
for each `closeScope` for at most 2.5 s after it began; one still running then
leaves every entry unreadable. A `remoteMcp()` request issued after its
transport closed is refused before it is registered or sent. If the set grows
while sealing writes, every entry is refused and one already written gets its
refusal marker, attempted by the answer-by time even when the caller cancels.
That entry stays readable until its marker is stored, and stays so if the
marker cannot be stored. Nothing else is waited for: a secret deployment code
registers after sealing's final check does not withdraw an entry already
published. The response then carries a `note` that
paging may fail and to rerun the read; with write output among them, it says
to verify the write at its target and repeat only confirmed reads. A later
request gets `result_not_retained` (`retryable: false`; a read's message says
rerun, a write's that its output is gone and not to repeat it) once the marker
is stored, and `not_found` for an entry never written whose marker was not.
Cancellation writes markers only over headers already written; storage expiry
reclaims the other chunks. A direct call's stash passes its own
request's set when stored and is not sealed.

**R5.** `console.log`, `console.warn` and `console.error` return as one `logs`
string in call order, at most 4,000 characters in JSON form. Logs survive
program failure on the returned error result or as `logs: string[]` on a thrown
error. QuickJS keeps its received prefix on cancellation, shutdown, deadline,
crash, IPC failure and terminal host-call exhaustion (`X4`); a Dynamic Worker
returns none at terminal budget exhaustion (`L4`). Rendering of
non-strings is not contract.

**R6.** Every run returns `hostCalls: { attempted, admitted, succeeded, failed }`,
admission failures, cancellation and refusals included, outside `result`. An
abandoned call counts as failed; guest catches change nothing. Emission adds
`emitted: N`.

**R7.** `diagnostics: true` adds a timing block: admission, provider setup,
executor wall time, catalog and connector time (cumulative, so parallel work
can exceed wall time), and for each used kind (`search`, `describe`, `call`,
`read`) a count, failures, duration, returned bytes and catalog and connector
time.

**R8.** Diagnostics hold measurements and fixed operation names only: no
addresses, arguments, results, code, credentials, logs or raw errors, and
exist only for the opted-in request.

**R9.** When a `connecta.call` reached call logging, success or failure, the
response has `calls`: up to 100 `{ address, outcome, durationMs }` entries in
start order, with `callsOmitted` counting the rest, outside `diagnostics` and
`maxResultChars`. A call enters the log once its form and string address are
accepted, before its timeout is checked. No arguments, values or error text, and other host calls
are not listed; `hostCalls` counts everything.

- `address`: canonical when the call succeeded or was dispatched; for a call
  refused before dispatch, the program's own text cut at 256 UTF-8 bytes with
  `…`.
- `outcome`: `success`; `failure` (dispatched and failed, for a write proven
  unapplied); `unknown` (a write of unknown outcome, or a call still open);
  `refused` (never sent).
- `durationMs`: from entry to outcome.

When the run fails, budget exhaustion on host calls included, each completed read (source
and served classification both read) gets a `resultId`, stashed under its own
binding for 15 minutes and sealed as `R4a` says. A `note` says to read each
with `connecta.result(resultId, { all: true })` in a new program instead of
repeating it, or, if that fails `result_too_large`, to page from offset 0,
checking `connecta.budget()` and returning the partial reduction and
`nextOffset` before the budget runs out, then resuming with the same id and
offset in a new program. An id appears in `calls` only once its entry is
stored, and the note only when one did. The first 20 completed reads are kept,
sharing one storage deadline (1 s, or a quarter of the time left to answer); an
entry not stored by then gets no id, so slow storage costs the retention, never the response.
They are stored only while the deployment's stash is under half full (a quarter
after a host-call budget stop, 16 reads by default), in entries and bytes. A write
never gets a `resultId`; a successful run, or one ended by any other
budget, returns none. A read whose handle the program already saw reuses that stash at no
storage cost, and its id appears only once the run's sealing publishes it.

## Emitted output

`connecta.emit` delivers MCP-native content a return value cannot carry, under
its own transport budget rather than `R2`.

**M1.** `connecta.emit(result)` forwards every native block of a
`connecta.call` result from this run, including resources, links, annotations
and `_meta`; `connecta.emit(block)` forwards one entry of its `content`. The
host emits its own snapshot taken before paging, so guest edits and later
connector mutations change nothing. Only results within the 1 MiB inline cap
keep blocks; presentation traversal stops at 64 levels, 32,768 values or the
larger of the default and configured emission byte budgets, and cycles, non-JSON values or those limits give an
unavailable-paging notice (no id, `totalBytes: 0`) while `data` stays usable.
Data-only results and paged handles are `invalid_args`; for a retained write
result the refusal includes its id and a paging call, so never repeat the
write for output.

A guest-authored block is exactly `{ type: "text", text }` or
`{ type: "image" | "audio", data, mimeType }`, all strings, nothing else; an
image is `image/png`, `image/jpeg`, `image/gif` or `image/webp` with nonempty canonical base64.
An invalid block throws catchably and nothing is accepted. A program can never
author a resource or link URI.

**M2.** Blocks are delivered only with a successful result, in emission order,
after the JSON envelope, which gains `emitted: N`; `structuredContent` stays the
envelope alone. A program that never emits gets the ordinary response.

**M3.** Emitted text, embedded resource text included, shares
`execute.maxResultChars` less 512 (23,488 by default) with the return;
oversized text is `result_too_large`. Media and resource blobs use the byte
budget and reach the model as media, awaited or not. Success waits for every
emission's acknowledgement; an unobserved emission failure fails the run, an
awaited one is catchable, and one propagated through `then` or `finally` can be
caught later in that chain while a separate unhandled branch still fails the
run.

**M4.** A failed program delivers no blocks; its error reports
`emittedDiscarded: N` when N > 0.

**M5.** `execute.maxEmittedBytes` (4,000,000 serialized bytes) and
`execute.maxEmittedBlocks` (32) fail at the `emit` call, naming the budget and
the room left; nothing is partially accepted and earlier blocks stand. A
forwarded result is checked whole first. Emission attempts, accepted or not,
end the run past four times the block cap (at least 128). Refused blocks are
never stashed: the program learns while it can still choose differently.

**M6.** No provenance is claimed: emitted blocks are program output, trusted
as much as the return.

**M7.** `emit` spends no host call (`L4`).

**M8.** `emit` is a provider function, so any executor that bridges provider
calls gets emission. Native blocks cross once as call output and emissions send
references.

**M9.** Blocks exist only in the finished response; `emit` resolving means
accepted, never delivered.

**M10.** Activity stays payload-free; `diagnostics: true` adds an `emitted`
count and byte total when something was emitted.

## Retry semantics

**Y1.** Connecta never waits and repeats a failed call or program for the
caller. A connector may make bounded transport or authorization recovery on an
eligible read; `L3` bounds a physical resend and `W9` governs unknown writes.

**Y2.** A program may retry a caught failure, or a rejected promise's
`reason`, whose `retryable` is true. Every attempt spends host-call budget, so an
unchecked loop ends in `budget_exceeded`.

**Y3.** Never retry automatically:

- anything `retryable: false`: it fails identically forever;
- `rate_limited`, immediately: a portable program has no timer. Return the
  failure so the model can wait out `retryAfterMs`;
- a cancelled or timed-out execution: it is over (`L1`).

**Y4.** `retryAfterMs` is a finite nonnegative whole number of milliseconds,
rounded down, omitted when invalid. The caller decides whether to reissue.

## Cancellation and limits

**L1.** The guest gets no cancellation signal. An in-flight host call may
reject with `cancelled` (`E5`); nothing guarantees guest code observes teardown
or runs `finally`, and QuickJS kills the child. Write programs that need no
cleanup.

**L2.** Cancellation aborts in-flight host calls, admits no more, and returns
`executor_cancelled` without waiting for a wedged executor or `acquire()`; the
lease is released, a late lease on arrival. An in-process caller gets completed
writes in `writes.succeeded`. Return paging, which outlives the lease, stops
its storage waits and starts no further stash operation when a pending storage
response arrives.

A call's deadline is its `timeoutMs`, else `calls.defaultTimeoutMs`, else
`execute.hostCallTimeoutMs` (15 s); `result`, `skill` and `read` always use
`execute.hostCallTimeoutMs`. One deadline covers resolution, admission, the
connector call and result processing. The `execute_code` description states it
as `15s default call/result/skill/read`, or both when they differ, as in
`25s default call, 15s result/skill/read`. Result processing and stash
reservation share the call's deadline and cancellation. A direct call's
deadline ends at the response ceiling, and its timeout states the deadline it
ran under; operator records keep only checked classifications and numbers. If result processing
fails after a successful call, the error is non-retryable
`result_processing_failed` and a write stays counted as succeeded. A dispatched
write timeout is an unknown outcome (`W9`) with its deadline details, caught or
not; the final error carries the first timeout in `details` and up to ten write
timeouts in `timeouts`. A completed maintained-provider write that reports a
timeout keeps `timeout` only when its complete request ledger records an
auxiliary resource read and proves that no call-owned request, or auxiliary
falsely declared a read, departed, and no explicit `writeOutcome: "unknown"`
overrides it; custom `api()` and `remoteMcp()` connectors, invocation deadlines
and cancellation without a complete answer keep the conservative outcome.

**L3.** Every run has a wall-clock deadline that counts host-call waits.
Expiry ends it with an execution error and no partial result. The executor
publishes it as `deadlineMs` (QuickJS 30 s, Dynamic Worker 50 s; `X1`).

_Reads stop early._ Each `connecta.call` read, `read`, `result`, `skill`,
scoped `search` and `describe` ends at the earlier of its own deadline and the
run deadline less a margin of 1 s or a tenth of the deadline, whichever is
less, and never past the same margin before the response ceiling. Those clocks
start before the executor's, so they end early rather than late. Reaching it is a retryable `timeout` the program can catch,
so `Promise.allSettled` keeps what finished; it is the read's failure, not a
sandbox timeout. The read's downstream signal is aborted first, and a listing
other callers share is cancelled once the last leaves. A storage operation
already sent, or a discovery-health routine under way, runs to its end, and no
deadline bounds that storage latency.

_Late calls are not sent._ Once no more than the dispatch floor (100 ms, or a
tenth of a deadline under one second) is left before reads stop, every
`connecta.call` and `connecta.read` is refused as a retryable `timeout` at
`details.stage: "run deadline"`, with `remainingMs` and `minimumMs`, spending a
host call and no write budget. Catch it, stop paging, and return what you have
with where to resume.

_Writes keep their deadline_ up to `execute.watchdogMs`, since a write cut
short has an unknown outcome; a source write served as a read included. A write
reaching its gate after reads stopped is refused unsent as a retryable
`timeout` at `details.stage: "write gate"`, spends no write budget, and goes in
a new program. A last check before the connector, and in `remoteMcp()` and `api()`
at the physical send after any reconnect or credential refresh, refuses at
`details.stage: "dispatch gate"` as a retryable unsent `timeout` with the
same floor; token and credential requests may still leave. A physical-send
refusal counts as unsent only when the connector's one owning boundary marked
it unsent and its request ledger shows no request of the call left on any
attempt, its own request included even where filed as auxiliary, so a replay
refused after a 401 to a request that went out stays sent. A custom connector
wrapping a boundary keeps its usual outcome, a write's unknown one included. A write refused at a
dispatch gate spends write budget and counts in `writes.failed`. These
refusals record a `cancelled` event with no attempts and `errorCode: "timeout"`,
never a `timeout` outcome or a call failure; a `connecta.read` refusal records
only diagnostics.

_The response ceiling_ is `execute.watchdogMs` (55 s), enforced outside the
sandbox from the request's arrival (Node: headers received; Workers: route
start), so upload and queueing spend it, and it caps direct calls too. A queue
wait at the ceiling is a retryable `executor_overloaded`; a run with no time to
queue or start is a retryable `timeout` at `details.stage: "response ceiling"`
that sent nothing. An executor past its own deadline at the ceiling, or with
none and never queued, ends as a non-retryable `timeout` calling the sandbox
unresponsive, and its lease is released. A run that reaches the ceiling first
ends as a retryable `timeout` at `response ceiling`. Neither has a partial
result. Both carry `hostCalls`, plus `calls` (`R9`) when a call was logged and
`writes` when the program sent any; a write still in flight gets `W9`'s verdict once.
Work after the run (stashing a return) stops 2 s past the ceiling, or a tenth
of it if smaller, and then returns the preview with no `resultId`.

A program's final `retryable` says whether the whole program may run again.
Once a write landed it is `false` with no `retryAfterMs`, however the run
ended; failed writes, proven unapplied, leave the verdict alone.

Connecta answers each `tools/call` as one JSON response after the run ends, and
MCP clients abandon a request at about 60 s with no typed error, counts or
write outcome (Claude Code unless `MCP_TOOL_TIMEOUT` or a server `timeout` is
higher; Codex `tool_timeout_sec`; the MCP TypeScript SDK). To raise the
ceiling, raise every client's limit first, keep `execute.watchdogMs` a margin
below it, and keep each executor deadline (`quickJsExecutor({ timeoutMs })`,
`workerExecutor({ timeout })`) below `execute.watchdogMs`; construction warns
when one is not. Cloudflare sets no wall-clock limit on a connected HTTP Worker.

**L4.** Bounds connecta enforces above the sandbox, identical on every executor:

- Source of `execute_code` and `execute_read_code`: 65,536 UTF-8 bytes,
  checked before admission (`invalid_args`).
- Host calls: `execute.maxHostCalls` (20), shared by every function except
  `emit`, `budget` and the `unawaited` notice.
- Writes on a writable endpoint: `execute.maxWrites` (10), on top of host calls
  (`W10`).
- Per call deadline: `L2`.
- Guest search page: 100 tools, ending before 256,000 serialized bytes.
- `describe`: 100 addresses, 256,000 bytes, 3 suggestions per failed entry,
  echoed caller text 512 bytes.
- Result: `execute.maxResultChars` (`R2`); logs 4,000 characters (`R5`).
- Reads held in memory for the guest at once: 4 MiB (`L6`).

For a tool whose output has `page`, continue while `page.hasMore`; before the
call that would pass the budget (`connecta.budget()`, `L9`), return
`page.nextCursor` and continue in a new program with the same arguments and
that cursor.

Each counted function spends its host call on entry, before resolution or
validation; a refusal refunds nothing, an executor-side refusal before that
gate spends none, and automatic transfer pages spend none.
The first call past the budget ends the run with non-retryable
`budget_exceeded`, saying the run ended with nothing returned, to split the
work across programs, and not to resend writes already sent. Guest `try/catch`
cannot swallow it, and later host access, `emit` included, stops with pending
replies withheld. It reaches no connector, returns no result, discards
accepted emits (`M4`), cancels calls not yet sent (writes past their gate
included), lets sent writes drain under `W9`, and releases the lease. On
Workers guest computation may continue briefly with no host access (`X3`). The
error carries `hostCalls` (`attempted` normally 21, `admitted` 20,
`succeeded + failed === attempted`, later attempts and `emit` excluded) and
`calls`, whose completed reads are retained as `R9` says. No budget refills.

**L5.** The guest is memory-, stack- and CPU-bounded; exhausting a bound ends
the run with an error and never degrades the host. QuickJS enforces an explicit
heap (64 MiB by default), stack (128 KiB maximum) and guest-CPU budget (250 ms of
the guest's own CPU time: host waits, engine start-up and waits for a busy
machine's cores excluded, though before Node 22.19 core waits count). Elapsed
time still ends a guest segment that runs past four times its remaining budget,
whether it is one long native operation or gets under about a quarter of a core.
The Dynamic
Worker inherits isolate limits (`X2`). A third executor must bound all three.

**L6.** A `connecta.call` value up to 1 MiB crosses the bridge in bounded pages
and arrives whole, format and every code point intact. For a read (source and
served classification both read), pages come from the run's memory, each
passing the run's output redaction, without storage or access rechecks: access
was checked when the call was dispatched, so an admitted run's reads arrive
whole until the run ends even if access is revoked. With operation history on
(`V4`), each page and the closing call still add a `result` row. A run holds at most 4 MiB of such
reads at once and frees them when it ends, so an isolate or process holds 4 MiB
per concurrently admitted run (`L7`): 8 MiB at the Worker default of two. A read past that bound, one whose
redaction changed its bytes, raw text with unpaired surrogates, and every
write's result are stashed. If redaction of a later credential breaks a held
read's JSON, the program gets a handle with no `resultId` whose hint says to
repeat the read in a new program; if the run then fails, `R9` still retains it.

Larger values return a `{ format: "paged", valueFormat, resultId, totalBytes,
truncated: true, hint }` handle. Within the read ceiling its hint says to use
`{ all: true }` (`S11`); past it, page and reduce. Explicit paging spends host
calls, so the hint offers the whole loop only when it fits the calls left and
otherwise bounds pages per program
([paging](./meta-tools.md#paging-with-connectaresult)). Oversized raw text
with unpaired surrogates returns a handle without `resultId`; the call still
succeeded. Capacity exhaustion or a storage failure returns a successful notice
without `resultId`. A stashed read the guest never saw a handle for is given
back once reassembled, at most three per run within one shared second; the
rest, a write's stash and any handle the guest saw keep their capacity charge
until they expire, and once sealing (`R4a`) has begun nothing is given back. A
failed automatic reconstruction keeps its handle. Neither path reissues the call or changes a completed
write's outcome.

Over-bound arguments and other unpaged results fail catchably; a result names
its address; an argument payload is refused before parsing and names none. QuickJS bounds each host-call
message at 256 KiB (`X10`) and a whole return at 64 MiB.

**L7.** Executions are admitted, not queued indefinitely, before any catalog or
provider is built, so a queued request holds no state. A full queue refuses at
once (`Executor queue is full.`); a wait past
`queueTimeoutMs` (`Executor admission timed out after <n>ms.`) is an error
result with `structuredContent.error`
`{ code: "executor_overloaded", message, retryable: true, retryAfterMs }` and
all-zero `hostCalls`: the program never started, so retrying after
`retryAfterMs` repeats nothing. An executor closed before a granted slot is
heard refuses with `executor_closed`; nothing granted before `close()` starts
after it. A queued run resumes in its own request, and the request that
released the slot is unaffected. A queued run holds its MCP request permit
([request admission](./operating.md#request-admission-and-body-limits)).

**L8.** Result, host-call, write and emission budgets are deployment
configuration. A call's `timeoutMs` is capped by the time before reads stop,
or for a write by the watchdog (`L3`). The `execute_code` description states
the host-call budget, the per-call deadline and, when the executor publishes
one, the run deadline as `<n>s/run`.

**L9.** `connecta.budget()` reports this run's own counters, exact
non-negative integers:

- `hostCallsLeft`: `execute.maxHostCalls` minus attempts counted on entry
  (`L4`), so an un-awaited call already counts. At 0 the next counted call ends
  the run.
- `writesLeft`: `execute.maxWrites` minus writes the gate admitted (`W10`),
  counted even if they then fail before sending, such as with `auth_required`.
  It is 0 on a read-only endpoint and in `execute_read_code`.
- `msLeft`: time before the run stops sending calls (`L3`). At 0 every
  `connecta.call` is refused unsent with a retryable `timeout`. It is omitted
  only without a read deadline, which `execute_code` and `execute_read_code`
  always set.

Values are read from the host's counters when it replies.

It spends no host call, emission attempt or write, enters no activity or
`calls` log, changes nothing it reports, and replies after one timer turn, so
a polling loop still ends at the run deadline. After the run ends it is
withheld like every host reply.

## Activity

**V1.** Each call that reaches invocation recording gets one payload-free event
with `source: "execute_code"` or `"execute_read_code"`. Malformed calls and
budget refusals before invocation get none; a terminal budget stop is one
program row (`V4`).

**V2.** An event carries `connectorId`, `toolName`, `address`, `source`,
`outcome` (`success`, `error`, `timeout`, `cancelled`), `durationMs`,
`attempts`, `errorCode` on failure, and request, actor and server identity.
`timeout` is a deadline on an attempted call; a call refused unsent for lack of
time is `cancelled` with `attempts: 0` and `errorCode: "timeout"`; every other
recorded call counts at least one attempt. Older rows
may carry `paused` or `approved` outcomes, `source: "resume_execution"` and an
`approval` scope; readers render them and nothing emits them. Codes derive an
optional `friction` (`tool_not_found`, `schema_retry`, `destructive_reroute`,
`auth_required`); `result_too_large` friction belongs to `call_tool` and never
reaches a program's event. Events have no field for arguments, results, source or error
text; a caught failure is still recorded; `address` is canonical where the tool
resolved, otherwise the program's text.

**V3.** A call to an unknown connector is recorded as written when it has an
interior dot (otherwise not at all), with `connectorId` and `toolName` clipped
to 128 UTF-8 bytes and `address` to 257, with `…`.

**V4.** A run and its utility operations emit no events except a terminal
budget stop (host-call, notice or emission-attempt budget), which adds one
`program` row with `errorCode: "budget_exceeded"` even when the result reports
an unknown write. With `activityHistory({ operations: true })`, each search,
describe, result page and skill read adds an `operation` row, and each program
one `program` row with its route, outcome, code, duration, host-call and write
counts. Rows carry fixed operation names, timings, codes and byte counts, never
addresses, ids, source or payloads, and do not count as calls or friction. The
[operation-history contract](./operator-ui.md#opt-in-to-operation-history)
owns opt-in cost, scope and disclosure. Recording history changes no
authorization or capability state.

**V5.** A write a program issues after it returned is not sent and records
nothing (`W9`).

## Writes

Deployment code decides whether an endpoint writes. `readOnly` on
`createConnecta()` is required for `/mcp`; each pool inherits it unless it sets
its own, which may list the connectors that pool serves read-only; a
connector's `readOnly` (default `false`) applies on every endpoint.
The client owns approval.

Each catalog entry gets one read or write verdict per request from the
deployment's `classification` overrides and the downstream annotations
([classification](./integrating.md#another-remote-mcp-server)); config cannot
classify individual arguments, and nothing a program does changes it. A tool
whose effective or source class is write is sent at most once, and its source
class governs authorization recovery, reruns and ambiguous outcomes: an unknown
outcome after dispatch carries no retry or wait advice. Kit writes refuse
withheld `[redacted]` values and links before sending
([argument recovery](./meta-tools.md#argument-recovery)).

**W9.** Programs on a writable endpoint may write. A dispatched write is
awaited even if the program does not await it, within its deadline; one that
reaches accounting after the program settled is not sent. A write with unknown
outcome fails the run with `write_outcome_unknown`, `retryable: false` and
`writes: { succeeded, failed, unknown }`, whatever the program returned; an
authorization verdict the write met keeps its own code and handoff and adds
`reconciliationRequired: true` and `writeOutcome: "unknown"`; the return and emitted blocks are discarded, keeping
`emittedDiscarded`, `diagnostics` and `logs` when they fit. `unknownWrites`
lists up to ten (`address`, `code`, redacted `message`, `toolAnswered: true`
when the tool itself answered `isError`); `unknownWritesTruncated` marks
omissions. When a tool answered, the message leads with
`<address> answered: <the tool's words>`. An authorization verdict carries
no link, only `nextAction: { tool: "authorize_connector", arguments: { connector } }`:
give the URL and instructions that returns to the operator, and since it does
not know the write's outcome, reconcile before any fresh call. Read the tool's words and check the target
before acting; give the user any approval link or request id. Never rerun the
program. If the words call for a further call, such as one carrying an
approval token, send only that, as a new call.

Exception: when every source write a run sent is served as `read-repeatable`
and each unknown one is a tool's own error, such as a rejected query, the run
fails with that call's code and words, or with the other error that ended it, and lists
them in `failedCalls`, not `unknownWrites`. They still count in
`writes.unknown`: check the target if they could have changed data, then send
only the corrected call and what remains, never the program.

A tool's words reach the agent up to 4,096 UTF-8 bytes, cut between tokens with
`… [truncated]`, so a link arrives whole or not at all; a tighter direct-call
result cap cuts further. A program's report is redacted against the run's final
credentials before any cut, holds at most 4,096 serialized bytes per message
and 8,192 in all, and stays inside `execute.maxResultChars`. Activity
and logs never receive these words.

Program arguments are checked against credentials the request already sent:
a whole credential, or eight consecutive characters after its public framing
(an auth scheme, a vendor prefix such as `sk_test_`, a JWT header). Identifiers
sent beside a credential and private `writeOnly` values do not match. A
matching read is sent with the match replaced; a matching write is refused
unsent with `invalid_args`; send a genuine value as its own direct call. False
refusals come from values sharing eight characters with a credential, non-secret
values configured as credentials, or text the check cannot finish (escaping
nested past eight layers, or past its work budget). The check is
a backstop; a program never receives what output redaction withheld.

A failed program that wrote carries its counts on the error. Identify unsent
operations from call outcomes (`R9`), reconcile unknown writes at their target,
and start a fresh program only for what remains. No write is retried
automatically, ambiguous timeouts included. A write is unapplied only with
positive evidence: a recorded pre-dispatch refusal or a qualifying downstream
refusal (a 401 only with reviewed evidence that authentication precedes
execution). A write's `isError`, a timeout, an unanswered transport failure and
a custom connector composing several calls leave the outcome unknown.

**W10.** `execute.maxWrites` (10) bounds a program's served writes on top of
host calls. It is checked after argument validation and before admission, so a
refused write spends no permit; a write counts once the gate admits it, even if
it then fails unsent. A source write served as a read is still drained under
`W9`. The refusal names the limit and says the address was not sent.

Program `uncertainCall` and `uncertainCalls` echo arguments under the
direct-call rules ([echo budgets](./meta-tools.md#echo-budgets)), even when
caught: `argsRedacted: true` means sensitive fields or the whole echo were
withheld, `argsOmitted: true` means no `args`. Use them to find targets; a new
call must use the original arguments when the echo is partial or absent. A returned
`writes` count never makes a run safe to repeat.

**W12.** Fully read-only endpoints refuse every served write; writable
endpoints allow writes within their grants; a read-only pool with `writes`
serves writes for exactly those addresses; a pool whose `readOnly` lists
connectors refuses their writes outside its `writes`; a read-only connector
refuses every served write. Refusals are `read_only_endpoint` before validation or dispatch
(`E4`). Exact grants alone admit no write to `execute_read_code`
([read programs](./meta-tools.md#read-programs)). Writable meta endpoints list
`execute_read_code` unless `execute.readRoute: false`; native surfaces follow
their [listing rules](./meta-tools.md#native-tool-surface). Guest code, request
arguments and downstream catalogs cannot set `readOnly`, which grants no
access.

## Executor exceptions

Documented divergences. Everything else must match.

**X1. Deadline.** QuickJS defaults to 30 s and kills its child; the Dynamic
Worker defaults to 50 s with an in-isolate timer. Both publish `deadlineMs`;
their timeout messages differ.

**X2. Memory, stack and CPU.** QuickJS has explicit limits (`L5`); the Dynamic
Worker uses workerd's isolate limits untuned.

**X3. Mid-flight cancellation.** QuickJS kills the child (SIGTERM, then SIGKILL
after a second), including for a run the watchdog abandoned. On Workers,
releasing the lease disposes the run's RPC and loader handles and settles the
host result. The slot stays occupied until evaluation settles. Worker executor
admission rejects the request-only `maxDurationMs` option. Set `timeout` on the
executor to bound a program. No late return,
callback, call or emit changes the finished result. If freeing a finished
QuickJS runtime fails, the run keeps its answer and the child is replaced
before it can take another run.

**X4. Logs.** QuickJS JSON-stringifies non-strings and also captures `info` and
`debug`; the Dynamic Worker uses `String()` and prefixes `warn` and `error`.
Only `log`, `warn` and `error` are contract (`R5`). QuickJS keeps up to 4,001
characters for failure recovery; a normal reply's complete log array replaces
the streamed copy, never joined with it. Admission refusal has no logs.

**X5. Leftover authority.** QuickJS blocks imports and has no `fetch`,
`process`, timers, `crypto` or `WebSocket`; its child's environment holds only
`TZ=UTC`. A Dynamic Worker exposes drifting runtime builtins through `import()`
and `process.getBuiltinModule()` (such as `node:crypto`, `node:net`,
`cloudflare:workers`), minus `node:module` and `node:process`; its environment
maps are empty and lexical `this.env` is undefined, `createRequire` cannot
resolve runner modules, `node:fs`/`http`/`https` are unavailable, outbound
network and DNS are denied, and `fetch("data:...")` resolves locally. Portable
programs use none of it (`P2`).

**X6. Stall detection.** QuickJS fails fast on a program awaiting something
that can never settle; the Dynamic Worker waits for its deadline.

**X7. Value codec.** QuickJS is JSON-only; the Dynamic Worker may carry a
`Uint8Array`. `P3` is the contract.

**X8. Unknown properties.** Both expose only [the surface](#the-surface);
calling anything else is a guest `TypeError` (`E6`). Engine text is not
contract. QuickJS has no `DOMException`: invalid `atob` or `btoa` input throws an
`Error` named `InvalidCharacterError`, and its `TextDecoder` refuses every
encoding but UTF-8 with `RangeError`. Conversions count toward its CPU budget
(`L5`): roughly 50 to 200 ms per MB of plain text or base64, 600 ms for text full
of control characters or unpaired surrogates, and up to 0.1 ms per short string,
so spread thousands of small ones across programs. A conversion can run past the
budget until elapsed time ends the program. A per-byte loop costs more.

**X9. Values outside JSON.** The Dynamic Worker ends the run; QuickJS converts
lossily (a cyclic object returns `"[object Object]"`). Neither returns the
value (`P3`).

**X10. Host-call payloads.** QuickJS enforces 256 KiB per message; the Dynamic
Worker uses Workers RPC limits. The shared result policy keeps call results and
pages within 256 KiB on every executor.

**X11. Typed host rejection.** Both executors attach `failure.call` only from
host-retained records keyed by the guest Error's identity, never from a guest
value, printed text or a forged or earlier run's id. Rethrowing an earlier
call's Error keeps that call's record. Guest accessors, serialization hooks and
Proxy traps do not run while a rejection is described. Workers keep the name,
message and available source line of a runtime `DOMException`. Other thrown
objects get a fixed description. QuickJS checks host interrupt and deadline facts
before describing a rejection.
