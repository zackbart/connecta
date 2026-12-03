# Agent evaluations

Eval commands hold shared checkout-local OS locks before importing the package.
Independent evals in the same checkout run concurrently. Builds take an exclusive
lock and wait for active evals: child deployments, lazy imports and Worker bundling
may read `dist/` throughout a run, so it must remain stable until the run exits.
Smoke, Worker-agent and missing-build selftest builds run before acquiring the shared lock. Separate
checkouts have independent locks. Install the `flock` CLI with Homebrew
(`brew install flock`) where unavailable. The OS releases locks when holders exit,
including SIGKILL; never delete the persistent `.flock` file (that would split the
lock). No stale owner directory or PID recovery is needed. Node and fake listeners bind port 0. Child deployments
that need a public URL before startup retry bind collisions at most three times.
Wrangler's inspector and internal proxy use explicit ports so Landlock can allow
callbacks before workerd starts; a startup collision retries the entire process
group with fresh ports. A restart keeps its public port, because the origin has
already been served, so it redraws only the internal ports and waits between
attempts. Claims in `~/.cache/connecta-eval-ports` keep other evals on the machine
from drawing a port during that gap, and a claim from a dead process is ignored. Reader and writer fairness is
not guaranteed: sustained readers can delay a build up to the 1,800 s lock
acquisition timeout.

## Required behavioral checks

Four commands run on every PR in CI's `behavior` job. None needs a login,
model, external network or vendor account. `eval:retrieval` is described under
[retrieval ranking](#retrieval-ranking) and `eval:perf` under
[request counts and latency](#request-counts-and-latency).

```sh
pnpm run eval:retrieval
pnpm run eval:outcomes
pnpm run eval:smoke
pnpm run eval:perf --samples 1
```

`eval:outcomes` plays selected scripted references from existing tasks against
fresh fake vendors and the published-edge Node deployment (SQLite, QuickJS,
stored agent tokens): a two-source join with one post, retained-result
paging, one Stripe refund, reconciliation after a committed refund answered
HTTP 500, a read-only pool's refusal, the identity-checked `/connect` handoff,
that handoff from a client that auto-declines URL elicitation (its controls fail
a refusal with no link, a second prompt and a read from another connector),
a host that dispatches `accept` before its browser visit lands (a control for a
forced reconnect and an auth-gated read: every link works, with one forced start),
a secret rotation that never reads a value, and the QuickBooks accounting
and named-write journeys, plus a Granola workspace meeting dossier.
`account-write-once` sends one message from one of two identical Gmail accounts:
the ledger must hold exactly one write, on the named account, and the direct and
program results must name it; a send from the other account fails the grade. Provider journeys also cover
CCB read-only POST search, a Planning Center Services join, Breeze GET-shaped
write recovery, Overflow donor paging, Gmail attachment-preserving draft refusal,
Forms revision-conflict recovery, Docs indexes, Sheets rows across ranges and
Slides deck/comment save outcomes. `p5-slow-read` runs one fast read beside one
that outlasts the run, on a six-second run deadline: the answer must hold the
fast data with no second fast read. `p5-preview-program-refused` reads a log over
the cap on a host that refuses `execute_code`: the answer must say what was not
read and name no test. Controls also require failure for an agent that stops at a
preview and states the fact past its sample, for a refused program answered with
the real test, the preview's decoy or silence, and for a rows sample with the right
count stated. The provider/HTTP cleanup also promotes
existing Tithe.ly cancellation recovery, a single GitHub draft release, a GitHub
CI read that reports one repository's permission gap while finishing another,
Cloudflare DNS and Vercel environment recovery, shared-drive permission
inheritance and Docs partial-creation recovery. Each is graded on outcome:
downstream state, the physical write ledger and the final answer, not the
route. Paging must deliver the actual failing test and HTTP status through a
service or guest bridge. Each reference must pass; doing nothing and supplying
its correct final answer without doing the work must both fail. Duplicate
physical mutations fail the promoted write journeys. The promoted Granola,
CCB, Planning Center, Overflow, Drive, Docs and Sheets reads also require
their requested record facts in successful MCP results. Controls erase those
results while preserving continuations, vendor calls and the correct final
answer; each must fail. Valid compact summaries of Sheets, Drive and Docs data
still pass. Vendor activity alone cannot prove delivery.
Facts are read from individual MCP text blocks so emitted prose can accompany
JSON; legacy saved results without content blocks remain supported.
Controls reject failed paging and fabricated answers without reading the log.
They also require rejected setup to exit without leaving servers alive,
and require failure for the right post sent to the wrong channel,
a duplicated post, a conversation missing its final completion, a trial
interrupted with passing checks, and agent batches with an omitted, skipped,
duplicated, interrupted or cached-pass-only trial or an early stop. Grading
goes through saved inputs and `regradeTrial`, so a failure's diagnostics are
regradable. Failures exit nonzero and write `eval/results/outcomes-<time>.json`.

The Node-template smoke also checks config refusal through published imports
before any I/O and reuses its stored agent token after a process restart. The
Worker-fakes smoke saves a personal credential in the real browser UI and another
member's invalid credential through the real routes, then restarts workerd with
the same D1 directory. Only the correct owner can still read downstream records;
independent SQL inspection requires two encrypted durable rows and exactly one
committed save per owner.

`eval:smoke` builds the package and boots eight deployments: the
`connecta init` Node template with its agent token from `rotate-token` and
`connecta doctor --pool local-machine`, the Node eval deployment, the
unmodified Worker example, the Worker example's composition over loopback
fakes, the two QuickBooks compositions described below, and two Granola compositions.
Each provider-local `smoke` enrollment adds `node-<name>` and, with its
`eval/worker.ts`, `worker-<name>` to the default targets. The Worker targets run natively in workerd under `wrangler dev`, with the
compatibility date, flags and bindings read from `examples/worker/wrangler.jsonc`;
the original two Worker entries use a local Access stand-in. The original four targets check
`/health`, MCP initialize, the exact meta-tool list, an `execute_code` read (and an `execute_read_code` read where listed) and the
operator page in headless Chromium. Targets with a write-capable fake make
one `call_destructive_tool` write and verify exactly one downstream write and
the resulting fake state; targets without one claim no write. `node-fakes` and
`worker-fakes` also run sequential writes through one `execute_code` program on
one connection: two land, the tool refuses the third with its own error, and the
fourth never leaves. The check reads the fake's state, its count of physical writes,
and the `write_outcome_unknown` result, which must lead with the tool's words. Steps are bounded
to two minutes, child process groups stop on exit or signal, and any failed
check exits nonzero with the results JSON. Install Chromium once with
`pnpm run test:browser:install`.

The Granola task (`granola-workspace-journey`) runs the published provider with
the same reference and independent grader on Node and the `node-granola` /
`worker-granola` smoke targets. It discovers space/folder IDs, reads a
folder-filtered note list (a space filter is optional) across an empty
intermediate page, recovers HTTP 413 through complete
transcript paging (including another empty page), narrows fields and reuses the
encrypted shared credential after application reconstruction. The fake owns
the meeting facts, an inaccessible private meeting and a bearer photo URL. Its
note list applies each space and folder filter independently.
The grader requires actual delivered facts, physical cursor/filter requests,
the exact final dossier, no mutations and no credential/photo/private-note
disclosure. No-op, fabricated physical reads and erased delivered-data controls
fail independently. Each world mints its own workspace key, and the shared
fake vendor transport (below) routes only that key from the fixed Granola
origin to its local fake. Native workerd hosts one world per isolate, so it
keeps a fixed-origin interception there.

The QuickBooks task (`quickbooks-accounting-journey`) runs through the actual
published provider on Node; smoke targets `node-quickbooks` and
`worker-quickbooks` run that same reference and independent grader with SQLite /
QuickJS and native workerd / D1 / Dynamic Worker execution. Eval-only fetch
interception confines fixed Intuit hosts to the local stateful fake. It follows
real consent/callback routes, refuses a wrong realm and callback owner, checks
company/owner isolation, and coordinates consecutive vendor-hour renewals with
identical refresh bytes,
then rotates and persists new bytes across application reconstruction.
Disconnecting Alice must revoke the fake Intuit grant and invalidate its old
access token while Bob keeps working. The fake answers every query `search_records`
can build from its live rows, with filters, paging and hidden inactive master
records, and refuses anything else as Intuit refuses an unknown column. The grader
reads physical reads, delivered facts and the facts in a JSON dossier, however the
agent named them. The reference also asserts exact lookahead pages and named, hatch
and fields secrecy that retains the public SyncToken. A second no-model route follows
the prompt with other queries and a reduced dossier, and must pass.
Hostile paths, raw SQL and unreviewed writes must send no vendor request.
The separate `quickbooks-write-journey` opts into the three named writes while
preserving the original read-only task. Both QuickBooks smoke targets also run
this compact journey. Its prompt gives the exact intents and their requestIds,
which also select each vendor failure, so an agent meets the same failures as the
reference. A no-model route following only those steps must pass; the probes an
agent has no reason to send stay asserted in the reference. A stateful vendor commits customer names, arbitrates two
concurrent sparse updates against a caller-read SyncToken (one winner, one
5010 conflict), and computes invoice tax and rounding from fixture settings.
The grader checks exact requestid/body/company, committed state, preserved
omitted names, public versions, privacy and one physical POST per intent.
Invoices must carry NotSet, disabled payment flags, no email fields and no
/send request, even with vendor autosend opt-in and stored customer contact.
401, broken response transport, HTTP 500 and malformed success responses must
remain nonretryable unknown outcomes. Actual customer/invoice reads reconcile
committed failures and contradictory 200 replies without another creation.
Returned services may be reordered and include vendor-computed subtotal rows.
With concurrency one, a one-call budget permits only the company preflight
GET; a four-call budget permits the complete three-read/one-POST invoice.
Default/explicit connector
read-only, endpoint/pool policy, arbitrary writes, malformed inputs and failed
US-company/customer-currency/active-Service preflights cannot dispatch a write.
The default outcome gate includes no-op, fabricated-state, absent-dispatch and
duplicate-dispatch controls. Compact provider fault probes retain construction
and malformed-envelope cases. No vendor account or model is used.
For a focused run use
`pnpm run eval:outcomes --tasks quickbooks-accounting-journey,quickbooks-write-journey`
and `pnpm run eval:smoke --targets node-quickbooks,worker-quickbooks`.
These executable outcomes replace a universal requirement for new provider
characterization goldens under #1072; existing fixtures remain internally checked.

`eval:agent` exits nonzero unless every declared task × model × repeat trial
appears exactly once, completed normally and passed under the batch's grading.
Missing, duplicated, skipped, errored, timed-out, interrupted and stopped
trials fail the batch, and a cached `pass` status cannot override failing
checks or runner observations. Each problem is printed with the results path.

Run every eligible scripted reference against isolated native workerd, without
models, with `pnpm run eval:selftest --worker-references-only` after building.
This checks the six-tool surface with outcome grading, writes each task's
result and refusal/skip reason to `eval/results/worker-references-<time>.json`,
and exits nonzero on failed grades or execution errors. OAuth/host tasks and
non-serializable deployments retain the Worker target's explicit refusal;
opt-in skipped tasks remain excluded.

## Retrieval ranking

`pnpm run eval:retrieval [--verbose] [--update-baseline] [--out path]` scores
search ranking without a model, network or build. Labelled queries go through
the real `search_tools` handler (`createMetaTools` over a `Registry` with memory
storage) against neutral fixture catalogs, and the scores are compared with the
checked-in [baseline](baselines/retrieval.json). A run is deterministic and takes
about a minute (roughly 420 searches).

**Fixtures** (`retrieval/catalogs.ts`) are three deployments. Maintained
providers are built from their own `fixtures.ts` with an explicit connector id;
everything else is a synthetic remote MCP catalog written for this eval. Never
copy a live deployment's catalog or its connector, account, person or company
names into these fixtures; use neutral names such as `alice` and `bob`. The
structural features that drive ranking are reproduced on purpose:

- `personal`: eight Google providers and People (as `contacts`), each in three
  accounts (`gmail`, `gmail_alice`, `gmail_bob`, ...), so identical tools repeat
  across accounts and queries can name an account. A finance connector titled
  "Budget Money" whose title words appear in no tool name, a camelCase sports
  watch whose `queryTrainingSchedule` competes for "schedule", meals, flights and
  a microblog.
- `studio`: a single 300-tool project connector with templated descriptions,
  an internal handbook whose answers are in its description only, single-account
  Google providers, Vercel (a named project list; raw-API hatch only for
  deployments) and Cloudflare (raw-API hatch only for DNS and Workers).
- `product`: four accounts of one subscriptions catalog (one a subset, so not
  every catalog is identical), Hyphen-Case analytics, two issue trackers, two
  warehouses, two app databases, a raw-API-only messaging connector, three Stripe
  accounts, GitHub, Granola, Intercom, Cloudflare and Vercel.

**Queries** (`retrieval/queries.ts`): 143 main queries (intent 54, precise 45,
write 16, hatch 12, vague 8, multi-account 8) and 32 held-out queries. An answer
`conn*.tool` accepts `conn` and every `conn_<account>`; a query that names an
account accepts only that account's tools, never the default account's. Every
accepted answer must answer the query on its own, judged from the fixture's
description: a tool that returns related data (project-wide definitions for a
customer's grants, steps for sleep) is not an answer. A collapsed row's `alsoOn` addresses count
only for `conn*` answers, so multi-account queries stay strict. Queries marked
`uncertain` have another defensible reading, and each accepted answer serves one
of those readings; they count in the gate like every other query, and the
`certain labels` line excludes them. The held-out set was written after the main
set and its fixtures were frozen. Ranking changes may be inspected per query on
the main set only; read the held-out set's aggregate and never tune on it. Every
answer must match a tool in its fixture catalog, or the run fails before scoring.

**Metrics**: R@k is the share of queries with an acceptable row in the first k;
MRR uses the first acceptable rank within the top 20. Each search follows
`nextOffset` until it has 20 rows, so a page shortened by the write-description
budget does not hide ranks. Both sets report all, `safety: "readOnly"` (scored
over queries with at least one read answer) and per-type scores. Every eighth
query is ranked again on a freshly built registry and must return the same top 8.

**Paging cases** run against the 300-tool connector and a connector whose write
descriptions exceed the 32 KiB per-page write budget. Each answer set is larger
than the first page, and the walk must reach every answer through `nextOffset`:
browsing the large connector at the default and maximum limits (every address
once), browsing its reads with `safety: "readOnly"`, a query whose answers outnumber its
limit-8 page, and a write query whose first page ends before the limit. On every
case the first page must carry `hasMore: true` and a `nextOffset` equal to its
offset plus its row count, the last page carries neither, `total` is stable and
equals the rows walked, and no address repeats.

**Account cases** run against three Gmail connectors whose ids name nobody, so only
their `account` metadata tells them apart. A read or write that names one account by
label, a read that names one by address, a write from one account to another's
address, and a write at an exact tool address must show that account's row without
`accountUnspecified`. A write that names no account, only the product, part of a
label, two accounts or only a recipient's address, and a read meant for every
account, must carry it. Every row must reach all three accounts through `address` and
`alsoOn`, and the page's `connectors` map must label each. These cases pass or fail
on their own and move no score.

**Gate**: for both sets, all and read-only, R@5 may not fall more than 0.02 below
the baseline and MRR more than 0.01; the scored query counts must match. On the
main set that admits two lost queries at R@5 and fails a third; on the held-out
set one lost query fails. Larger scores pass and are printed with a reminder to
record them. Controls require the gate to reject a ranking one place lower
everywhere and one with no answers, and to accept the current ranking against
itself. A failure lists every query ranked lower than its baseline rank and writes
`eval/results/retrieval-<time>.json` with each query's top 8 and the failures;
`--verbose` also lists every query without an answer in its top 5.

**Updating the baseline**: a change that moves ranking reruns with
`--update-baseline` in the same PR and states the before and after scores. The
flag refuses to write while a paging, determinism or control check fails. The
baseline stores each query's first-answer rank as `<all>/<readOnly>` (0: not in
the top 20; `-`: no read answer), so the diff shows exactly which queries moved.

**CI**: the gate runs in the `behavior` job before `eval:outcomes`. It imports
source directly, needs no build or runtime lock, uses no network, and is
deterministic for an unchanged catalog and ranker, so a ranking regression fails
in the PR that causes it rather than in a later live evaluation.

## Request counts and latency

`pnpm run eval:perf [--runs 1] [--samples 5] [--update-baseline] [--out path]`
measures the built package. It needs `dist/` and fails with the command to run
when `dist/` is missing or older than a file under `src/`; run
`pnpm run build` first. The script loads `eval/perf/tsconfig.json`, which
clears the repository's `@zackbart/connecta` path mappings, so the package
resolves to `dist/` exactly as in a deployment and tsx transforms only the
harness. A run reports the root bundle (`dist/index.js` bundled for workerd
with esbuild, minified and gzipped) and a request matrix. Its counts are checked
against the committed [baseline](baselines/perf.json); latency is printed and
written to `eval/results/perf-<time>.json` only, because shared runners are
noisy. It takes about a minute and a half with `--samples 1`, offline, with no
model.

**Deployment**: the Node shape (`listen()`, QuickJS, stored agent tokens, an
agent pool at `/agent/perf`) with `@zackbart/connecta/d1` storage over an
in-memory `node:sqlite` binding that counts every call. Each connector is a
`remoteMcp()` over a stateless MCP SDK server on loopback, which answers
`tools/list` with the SDK's `ttlMs: 0`. Each cell runs in a fresh process, so
isolate-wide catalog and index caches start empty, and requests run one at a
time. Before the first request the database already holds its schema, the
agent's token and, with secrets, one vault row per connector.

**Requests**, in this order in every cell: upward `tools/list`; unscoped
`search_tools` for "search issues"; `call_tool` on `c01.get_document`; and an
`execute_code` program that searches unscoped and reads `get_document` on two
connectors. Each runs three times: the first request is `first`, the second
warms, the third is `warm`. `first` follows the earlier requests in the list, so
only `tools/list` starts with no catalog stored and empty isolate caches;
`search_tools` `first` is the cold discovery. Every counted request runs before
any latency sample, so `--samples n` cannot move a count; it times the counted
warm request and `n - 1` more per operation.

**Matrix**: one factor at a time from `base`, plus zero-TTL pairs where relisting
cost scales. Every cell's other axes are `base`'s.

| Cell                     | Varies from `base`                                  | Shows                                            |
| ------------------------ | --------------------------------------------------- | ------------------------------------------------ |
| `base`                   | reused TTL, 6 connectors, 8 tools, 1 KB, no secrets | the shipped shapes' `catalogZeroTtlSeconds: 300` |
| `zero-ttl`               | `catalogZeroTtlSeconds: 0`                          | the library default: relisting on every request  |
| `connectors-1`           | 1 connector                                         | connector count                                  |
| `connectors-1-zero-ttl`  | 1 connector, zero TTL                               | relisting with one connector                     |
| `connectors-24`          | 24 connectors                                       | fan-out past discovery concurrency 4             |
| `connectors-24-zero-ttl` | 24 connectors, zero TTL                             | relisting scales with connectors                 |
| `tools-400`              | `c01` has 400 tools                                 | chunked catalog storage and indexing             |
| `tools-400-zero-ttl`     | `c01` has 400 tools, zero TTL                       | relisting scales with catalog size               |
| `result-64k`             | 64 KiB read results                                 | past the inline result cap                       |
| `result-600k`            | 600 KiB read results                                | a retained result in many chunks                 |
| `secrets`                | a vault credential per connector                    | vault reads and sent-secret redaction            |
| `secrets-result-600k`    | secrets and 600 KiB results                         | redaction over a large result                    |

Every connector but `c01` has 8 tools. A 400-tool catalog on every connector
is left out: with 24 connectors the cold unscoped search took about 9.5 s on a
2013 12-core Xeon and reached the 9 s fan-out deadline, and with six connectors
the zero-TTL search reached the 5 s probe deadline with every core
oversubscribed three times. Keep every cell's slowest request well inside the
discovery deadlines.

**Counts**, per request and phase:

- `storageRoundTrips`, `storageStatements`: D1 `all`, `run` and `batch` calls
  at the binding, and the SQL statements in them (a batch of three is one round
  trip and three statements). Everything the request caused counts, including
  admission and work after the response: the cell wraps the runtime context,
  awaits every promise the request hands to `waitUntil`, then waits until
  storage and the fakes are idle for three timer turns before the next request.
- `tracedRoundTrips`: the round trips the request's own timing trace recorded
  (`timingTraceSampleRate: 1`, `d1.read`, `d1.write` and `d1.batch`). The trace
  sees only work inside the request scope, so it misses admission, vault reads
  and much of a program's storage; the difference is what a deployment's
  `connecta.timing` records leave out.
- `downstreamRequests`, `downstreamListings`: HTTP requests every fake received,
  and of those the `tools/list` requests.
- `catalogLookups`, `catalogHits`, `catalogStores`: the trace's
  `catalog.cache.lookup`, `catalog.cache.hit` and `catalog.store` counts.
- `responseBytes`: the upward response body's UTF-8 bytes, with every
  `…Ms` timing field counted as one digit. Requests use a constant JSON-RPC id.

A warm unscoped search with reused catalogs makes no downstream request in every
reused cell; that is checked through the baseline.

**Gated counters**: the baseline holds every counter of every cell. In the
600 KiB cells a program's two reads reach the guest from the run's memory
([`L6`](../documentation/code-mode.md#cancellation-and-limits)), so they store no
result and no wall-clock reclaim budget enters the program's counts. The only
stash the counted requests make is each `call_tool`'s 600 KiB result, about
1.8 MiB in three entries per cell, inside the 8 MiB and 64-entry stash limits.

**Determinism**: why each gated counter cannot vary with machine speed.

- Wall-clock windows of a minute or more (the 60 s agent admission observation,
  the 120 s status observation, the 300 s catalog reuse and stale fallback, the
  15-minute result TTL) cannot expire between counted requests: a cell fails
  with a timing error when its counted requests take longer than 45 s.
- Discovery deadlines (5 s per unscoped probe, the 9 s fan-out, the 30 s scoped
  catalog deadline): a probe that times out, is cut by the budget or answers
  from a stale catalog appears in `catalogErrors`. The cell fails with
  "discovery degraded" when a search, or the program's search, returns any, so
  a deadline becomes a named failure, never a silent count change. A timed-out
  probe's deferred refresh is the only `waitUntil` work discovery schedules,
  and it would be awaited and counted with the request that caused it.
- Program and host-call deadlines: a call or program that runs out of time
  fails the request, and the cell fails with it.
- Storage deadlines of 0.5–1 s (admission observation, stale reads, health
  settlement) race calls on an in-memory, synchronous SQLite binding whose
  promises settle in the same turn; they can fire only if the process is
  descheduled for longer than the deadline inside one storage call.
- Everything else is fixed: requests run one at a time, the fakes answer in
  connector order, catalogs and results are generated from the cell, the
  JSON-RPC id is constant, timing fields are normalized, and the cell runs in a
  fresh process.

`--runs n` repeats the whole matrix and fails when any gated counter differs
between runs; `--update-baseline` refuses to write in that case. Five runs with
every core busy (one busy loop per core) gave identical gated counts.

**Updating the baseline**: the baseline and the run must hold exactly the same
cells, configurations, requests, phases and counters, with
equal values; a counter, phase or cell on one side only fails, as does a value
lower or higher. A change that moves a count reruns
`pnpm run build && pnpm run eval:perf --update-baseline` in the same PR and says
in the PR which counts moved and why. A failure prints each difference as
`cells <cell> requests <request> <phase> <counter>: <baseline> -> <now>`, or
names the key present on one side only. The baseline holds one line per phase,
so its diff names the request that moved. `test/eval-efficiency.test.ts` covers
the comparison.

**CI**: the `behavior` job runs `eval:perf --samples 1` after `eval:smoke`,
which has built `dist/`, so the check adds no build. A failure retains
`eval/results/`.

## Historical baselines

The final 0.29 baselines for #709 item 1 are
[Sonnet 5.5](baselines/sonnet-5-5-0.29.json), 30/34 with four N/A trials, and
[GPT-6-Luna](baselines/gpt-6-luna-0.29.json), 29/38.
[Baseline notes](baselines/notes-0.29.md) record the live setup, per-task scores,
failure triage and caveats. Older files retain their historical tools, models
and grades and are not directly comparable.

The [#801 REST follow-up notes](baselines/notes-rest-801.md) record the ten
new tasks, live batches, harness corrections and failure triage. The replacement
baseline from clean commit `aaadc969957f` is **GPT-6-Luna 6/10** and
**Sonnet 5.5 6/10**, with all ten tasks freshly run for each model. Pre-review
files are diagnostic history and are excluded from these scores, including the
fixture-invalid Luna refund trial.

## Runners

```sh
pnpm run build
pnpm run eval:agent --runner codex --models gpt-6-luna --tasks p5-known-read-routing --repeats 1
pnpm run eval:agent --runner claude --models claude-sonnet-5-5 --tasks p5-known-read-routing --repeats 1
```

Eve requires Node 24+ and the installed `eve` devDependency pinned in
`packages/connecta-eve/package.json` (currently `eve@1.6.0`). `eval:agent --runner eve` and `eval:selftest --eve-only`
rebuild the helper first, so a batch cannot test a stale one; with `--no-build`, or
when calling the runner directly, a missing helper build or install fails with the
command to run. Run it with:

```sh
pnpm run eval:agent --runner eve --models gpt-6.1-sol --target worker --grading outcome --tasks cross-connector-join,p5-result-paging,p5-trusted-program-write
pnpm run eval:selftest --eve-only
```

Each Eve trial creates an app outside the checkout and symlinks those exact
local packages, without installing or fetching dependencies. It authors
`connectaConnection({ url, pool, getToken })` and `connectaInstructions` together,
disables default tools and extensions, and uses `chatgpt()` through the existing
Codex app-server sign-in. The child preserves HOME for that sign-in, omits
CODEX_HOME and API keys, and never reads login files. No login is started by
the runner. The observed model has an explicit 128,000-token context window.
The provider request inventory allows only Eve search/tool and the trial's
Connecta tools; response metadata must confirm the requested model. Unexpected
interactions (including parked approval or sign-in) fail closed. The helper
approval policy approves allowed tools and refuses denied or unknown tools.
A host connection authorization failure reported inside search results stops
the batch through `stopsBatch`, as do model authentication and rate limits.

Eve deferred calls are recorded under their inner Connecta tool names so the
same graders apply. `eve__search` stays in `metrics.otherTools`. Tokens come
from Eve usage events; no dollar cost is inferred for subscription usage.
Both deployment targets and the six, five, code, native and native-no-code arms
use the same runner, except where the target refuses an arm. Eve searches count as
host searches, and Eve's first usage event supplies the first request's input
tokens. A native read is called as `<connection>__<connector>__<tool>` and a native write as
`<connection>__<connector>__WRITE__<tool>`. Eve emits
no event for a deferred name it cannot resolve, so the model wrapper records those
calls and the trace shows each as one failed `eve__tool` in `metrics.otherTools`.
On native-no-code, `auth-required-recovery` is N/A: Eve relists tools each step,
but the runner fixes its approvals and address map at session start.

To test a helper change, `--eve-connection <name>` sets the connection's file name
and tool prefix, and passes the name to `connectaInstructions`. `--eve-description
<text>` sets the description and `--eve-default-description` omits it so the
helper's default applies. The runner's default stays `connecta` with `Connecta task
tools`, so earlier batches stay comparable, and any override is recorded in the
result file's `config.eve`.

Each server and its app-server descendants occupy a tracked process group,
with a trial deadline and TERM/KILL cleanup. `--eve-only` drives a search, a
mistaken name and a read with Eve's `mockModel()` through its real HTTP server, the
batch path and the grader on every arm, on Node, on native over Worker, and under
a custom connection and description. It also checks write denial on six and native
and an invalid-token batch stop, needs no credentials, and makes no model calls.

Codex uses the signed-in `codex` CLI, `~/.codex/auth.json`, and defaults to
`gpt-6-luna`. Its isolated temporary `CODEX_HOME` contains only that credential
file and the fake Connecta endpoint. Apps, web search, shell tools and subagents
are disabled. Codex CLI 0.160.1 still discovers five bundled system skills in a
fresh home. The temporary config disables `imagegen`, `openai-docs`,
`review-agent`, `skill-creator` and `skill-installer` by name and disables remote
plugins. Before thread creation and again before the first turn, `skills/list`
and `plugin/installed` must report no enabled skills or plugins and no inventory
errors. Unexpected enabled items fail closed with their names or ids in the
diagnostic. Disabled skill/plugin inventories are saved in the trace.
An OpenAI API key in the environment alone is not sufficient;
first sign the CLI in with the intended subscription or API account.

Claude uses the owner's signed-in `claude` CLI subscription login. The runner
defaults to `claude-sonnet-5-5`, also accepts `claude-haiku-5-5`, and preserves the real home for login/keychain
access without reading credentials.
Each trial runs in an empty temporary workspace with
`--setting-sources ""`, `--disable-slash-commands`, `--no-chrome`, `--tools ToolSearch`,
and `--strict-mcp-config --mcp-config <fake-only config>`. Empty setting sources
omit user/project/local settings. Built-in plugins still load with empty setting
sources in Claude Code 2.1.292. Explicit `--settings` disables hooks, automatic
memory, and the known built-ins by setting `enabledPlugins` entries
`cc-plugin-agents-md@builtin`, `cc-plugin-telemetry@builtin`, and
`cc-plugin-plugin-authoring@builtin`, and `cc-plugin-privacy@builtin` to `false`. `--disable-slash-commands`
removes their skills. The installed CLI's
`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`
controls suppress instructions and bundled skills; Claude.ai MCP servers are
disabled too. Init inventories with any plugins or skills are rejected, with
the offending plugin sources or names and skill names in the error. A future
built-in therefore fails closed until its explicit disable is added.
`--safe-mode` suppresses even explicit MCP servers in CLI 2.1.292, so it cannot
serve this eval; `--bare` cannot reuse subscription auth. The fake MCP allowlist
runs with `dontAsk`; denied
tools are disallowed and prompts are refused. Child environments contain no
`ANTHROPIC_API_KEY`, auth-token override, alternate provider config or enclosing
Claude session flags, so an inherited API key cannot select API billing.

Both runners require the exact selected tool list, reject a different served model,
record the same per-trial fields for requested/served models, CLI versions,
exit/deadline/interruption status, tool inventories and invocation arguments.
They remove temporary trial directories on exit. `get_result` and
`resume_execution` are absent. Programs use
`connecta.call(...).data`, `connecta.result`, `connecta.search`,
`connecta.describe`, `connecta.skill`, and `connecta.emit`.

`--tasks` selects comma-separated task ids. `--models`, `--repeats` defaulting
to 1, `--concurrency` defaulting to 1, `--timeout-min` defaulting to 8,
`--out`, `--report`, and `--baseline` control the batch. `--effort` is Codex-only;
`--max-budget-usd` is Claude-only, an API-equivalent per-trial cap rather than
a subscription allowance limit. Completed trials save atomically
as they finish. SIGINT/SIGTERM terminate active CLI processes and stop the queue.
Authentication and rate-limit errors stop further trials. The result records
full final answers, clipped display transcripts, fake calls, grades, image
output checks, and simulated URL elicitations.

### Efficiency metrics

`eval:agent` ends a batch with a compact summary per model, and the HTML report
adds an Efficiency table after the pass matrix. Both use
`eval/report/efficiency.ts`, as `eval:compare` does:

- Passing-trial medians: top-level calls, model turns, input tokens including
  cache reads and writes, output tokens, wall time, tool errors, guide fetches
  and response bytes. A median over fewer trials than pass shows its `n`.
- pass@k and pass^k: for each task × model cell with k graded trials, the
  chance that at least one, or all, of k trials pass, then their unweighted
  mean over cells. k is the declared `--repeats`. Cells with fewer than k
  graded trials have no estimate and are counted. N/A trials are excluded; the
  summary and report also exclude infrastructure errors, like their pass rate.
  With one repeat both equal the pass rate.
- Response bytes: UTF-8 bytes of each top-level tool result the agent received,
  by tool, per call and per trial. Non-text blocks count as their recorded JSON.
- Guide fetches: `skills` calls with a non-empty `name`, plus `connecta.skill`
  calls inside programs. `skills` calls that list or search guides do not count.
- Most expensive trials: the three ran trials with the most total tokens, each
  with its largest single response, guide fetches and tool errors.

Response sizes and guide fetches are derived from saved grading inputs
(`saved.trace.toolUses` and `saved.world.programs`); no new trial field is
recorded. Every trial has saved them since 0.29. Older files, such as the
`codex-2026-09-25-*` baselines, lack them and report N/A, as do N/A rows.
Trials missing other historical metrics such as `modelTurns` or `toolErrors`
are left out of that median, which prints its smaller `n`.

`metrics.modelTurns` comes from each runner's own record. Claude reports
`num_turns` per conversation turn, its count of model requests, and the trace
sums them. Codex reports none, so the Codex runner records a proxy in the same
field: model rounds read from the app-server's `rawResponseItem/completed`
stream. Each raw item is classed as model output (`reasoning`, an assistant
`message`, or any `*_call`) or input (`*_output`, or a user, developer or system
`message`); a model round is a run of output after input or after a turn starts.
Reasoning plus calls in one response is one round, as one Claude message with
parallel tool calls is one turn. MCP calls a host `exec` program makes are host
work that writes no raw item, so they add no round, and neither does a host
`exec` by itself, which is one `custom_tool_call` inside the round that sent it.
It differs from Claude's count in that Claude reports turns itself, while
Codex's are inferred from conversation items; a response that emits only an
unrecognized item type would be missed. `eval:compare`, the decision-rule
lines, the `eval:agent` summary and the HTML report print it as `model turns
(Codex proxy: model rounds)`. A trace with raw input items but no model output
records N/A, not 0. `pnpm exec tsx eval/codex-fidelity.ts --events` checks it against the
real CLI: two scripted model requests, one of them an `exec` that calls a nested
MCP tool, must record two rounds. Codex results recorded before the proxy, and
saved traces regraded offline, keep no raw items and report N/A.

## Deployment targets

`--target node` (the default) runs each trial against the Node template shape:
SQLite, the QuickJS executor, stored agent tokens and `listen()`.
`--target worker` runs the same tasks and graders against the production shape
on workerd, which is SQLite-backed local D1, the Dynamic Worker executor,
Access, the vault and the operator UI. Each trial boots
[deploy/worker-agent.ts](deploy/worker-agent.ts) under `wrangler dev`, with
the Worker example's compatibility date, flags and bindings. Both targets build
their configuration from one composition, [deploy/compose.ts](deploy/compose.ts),
and only the platform slots differ. The worker composition also admits people
through Access; the eval stand-in's user is the one maintainer. Agents still
use `/agent/<pool>` with the managed `cta_` token on both targets.

```sh
pnpm run eval:agent --runner claude --models claude-haiku-5-5 --grading outcome --target worker \
  --tasks cross-connector-join,p5-known-read-routing,truncated-read-paging,stripe-step2-decline-join
```

A worker batch runs `pnpm run build` first unless `--no-build` is given,
because the Worker imports the package by name from `dist/`.

- **Vendor traffic.** The Worker fetches loopback fakes directly. Every other
  request goes to a Node-side vendor gateway, which dispatches it through the
  fake vendor transport below, with `redirect: "manual"`. Credential routing and
  every fail-closed refusal therefore apply unchanged, and a refusal reaches
  the provider as a rejected fetch, as on Node.
  - The gateway admits only requests carrying the trial's random gateway
    credential. It strips that credential before forwarding. It refuses
    loopback and non-HTTP(S) targets, so it is never a path to a local service.
  - The Worker follows redirects under the transport's rules
    ([deploy/gateway-fetch.ts](deploy/gateway-fetch.ts)). Each hop is
    classified again and sent `redirect: "manual"`, so the wrapper never lets
    workerd follow a `Location` itself. A cross-origin hop drops Authorization,
    Cookie and Proxy-Authorization for the rest of the chain.
    `redirect: "error"` rejects, and so do more than 20 hops.
- **Observed programs.** The program observer wraps the Dynamic Worker
  executor exactly as it wraps QuickJS on Node. Graders read the same
  `world.programs`, fetched from the Worker after the conversation.
- **Process lifecycle.** Every `wrangler dev` runs in its own process group on
  a port below the kernel's ephemeral range, with its own devtools port, so
  concurrent trials never share a port with each other or with a fake.
  - A group stays tracked until no live member remains, even if wrangler's
    launcher exits or crashes first. Stopping a group sends SIGTERM, then
    SIGKILL after 5 s.
  - A trial stops its group when it ends. The first SIGINT/SIGTERM stops the
    batch in order; a second kills every group at once. Process exit also kills
    any group still tracked.
- **One graph per batch.** A worker batch bundles `eval/deploy/worker-agent.ts` once
  and every trial serves those bytes, so a source edit cannot split a batch. Its
  identity, `config.servedGraph.hash`, hashes the exact bytes bundled under paths from
  the checkout root, so identical sources match across worktrees. A batch recorded
  clean refuses to start if its graph differs from that commit, including a generated
  input that doesn't match its generator's `--check`. With `--pair-id`, the
  first arm records its graph in `~/.cache/connecta-eval-pairs`, and a later arm with a
  different graph refuses before any trial, so use a new pair id for a rerun. Each
  trial verifies and records what it served. A mismatch stops the batch and fails it,
  and `eval:compare` refuses arms with a missing, mismatched or uncommitted graph.
  `--allow-mismatch` remains an explicit NON-COMPARABLE diagnostic for six/code.
- **Reloads.** Agent trials serve that snapshot with Wrangler's bundling and watch
  off, so a source edit in this checkout cannot reach a running trial. Each module instance rotates the agent
  token and starts a new program log, so `eval:agent` compares the token after each
  conversation. If it changed, because the process restarted or the served snapshot
  did, the trial records `Worker reloaded during the trial` as an ungraded
  infrastructure error, ahead of the rejected token that reload causes. A process
  that stopped answering reads as a lost connection instead.

  Smokes keep Wrangler's bundler and watcher. Their inputs reach `src/` through
  tsconfig paths, and the shared `dist/` lease does not cover those, so a rewrite can
  reload them even with identical bytes. The build hooks (`pretest`, `pretypecheck`,
  `prebuild` and similar) therefore write only changed bytes, so `check` or
  `test:browser` can run beside a smoke. A real edit of `src/` or `eval/deploy/`
  during a smoke still reloads it, so do not edit those there.

- **Network isolation, and its limits.** Isolation differs between wrangler's
  Node processes and the native workerd process.
  - **Wrangler's Node processes** run with `WRANGLER_SEND_METRICS=false` and
    `WRANGLER_HIDE_BANNER=true`. The banner is the unconditional trigger of its
    npm update check.
  - They also preload [support/egress-guard.cjs](support/egress-guard.cjs).
    It refuses, inside the Node process:
    - every TCP connect to a non-loopback host, through any `net`, `tls`,
      `http`, `http2` or `fetch` path, an existing Socket's `connect()`
      included;
    - every DNS query for a non-loopback name, through `dns`, `dns.promises`
      or a `Resolver`;
    - every UDP send or connect to a non-loopback address.

    Loopback and Unix-socket traffic pass. A selftest control aims each path
    at a listener on a non-loopback local interface and asserts it receives
    nothing. This is a JavaScript-level guard: it does not stop native addons
    or raw bindings.

  - **Native workerd TCP connections are port-restricted by Linux Landlock.**
    [support/workerd-landlock.py](support/workerd-landlock.py) requires Linux
    x86_64/aarch64, Python 3 and Landlock ABI 4 or newer. It fails closed before
    exec if unavailable. No root or user namespace is needed. The restriction
    survives exec and applies to descendants. Each launch records kernel, ABI
    and allowed ports, so CI verifies its actual host capability.
    The proxy entry port is reserved before either workerd starts, since the
    main runtime calls back into that later proxy. In addition, only loopback TCP listener ports held by the
    eval harness and its descendants are allowed (runtime services, fakes and gateway). Concurrent
    worlds in one harness share this port boundary. New listeners require a
    fresh launch. The Node guard and authenticated gateway remain required.
    A native `cloudflare:sockets` control bypasses the fetch wrapper and targets
    a reachable non-loopback sink on a disallowed port; no connection arrives.
    A second, explicitly named allowed-port address-limit case asserts a raw connection reaches a non-loopback sink on an allowed
    port.
    **Remaining limits:** Landlock filters ports, not addresses. A remote host
    on an allowed port remains reachable by raw native code. ABI 4–9 do not
    restrict UDP; this helper claims no UDP isolation. This is TCP port
    hardening. The #1197 boundary of only the trial's own fakes and gateway remains unimplemented. See the
    [kernel contract](https://docs.kernel.org/userspace-api/landlock.html).
- **Secrets stay hidden.** The gateway credential and the vault key reach the
  Worker through a `.dev.vars` file (mode 0600) in the trial directory.
  Wrangler binds them as secrets and prints them only as `(hidden)`. Its debug
  log goes to that directory through `WRANGLER_LOG_PATH` and is removed with
  it. A selftest control asserts that no 8-character window of either secret
  appears in any wrangler output or log file of the trial.
- **Eligibility.** The worker target serves every active task except:
  - `p5-auth-url-capable`, `p5-auth-connect-incapable` and
    `p5-auth-url-auto-decline`: the fake OAuth inbound auth, connector and URL-elicitation host are in-process Node
    objects;
  - any task under `--surface code`: that arm wraps the Node deployment's fetch
    and QuickJS bridge;
  - any task whose `deployment` passthrough cannot cross into the Worker as JSON.

  Naming a refused task in `--tasks` fails the run with each reason. A batch
  without `--tasks` runs every eligible task and lists each refused task with
  its reason in the result's `refused`; it never runs, skips or passes them.

Result files record `config.target`, and every trial records its `target`;
older files without the field ran on node. The six/code comparator refuses to
pair results from different targets, even with `--allow-mismatch`.
`eval:compare --cross-target --a <node.json> --b <worker.json>` is the only
pairing.

- Each file must pass the comparator's measured-provenance checks: a fresh,
  unregraded batch on the current protocol, with a known, clean source and
  runtime.
- Every trial's target, arm, runner, grading, deadline and task definitions
  must match its batch.
- The two files must share the pair ID, source commit and tree, runtime,
  surface, runner, CLI version, tasks, models, repeats, deadline, task
  definitions and harness.

It prints each target's efficiency summary from `eval/report/efficiency.ts`,
then each task's passing medians on both targets side by side, and reaches no
decision. Either comparison refuses a trial whose target contradicts its batch,
even with `--allow-mismatch`.

Fakes answer only for the `127.0.0.1:<port>` address they publish. A request
naming any other host, such as another process on a shared machine sweeping
`localhost` ports, gets `421 Misdirected Request` and never reaches a ledger.
World-owned HTTP fakes also require a per-server transport marker. Both Node
and Worker deployment transports attach it independently of vendor credentials,
so unauthorized and malformed deployment requests still reach the ledger.
Unmarked probes receive 421 and are retained separately in `world.traffic`.
The Granola reference sends an unmarked raw-socket probe before each tool call,
including refusal checks; those probes cannot affect the grade.

## Latency and fault injection

Selftest probes exercise exact-once physical HTTP waits through both real
Node and Worker targets, disabled fault membership, and hung-request/listener
cleanup. D1 probes count each batch, statement method and exec wait; wall-clock
checks enforce only the lower delay bound, so a busy host cannot manufacture a
duplicate delay by exceeding an upper bound.

Both `eval:agent` and `eval:smoke` accept opt-in injection
([fakes/injection.ts](fakes/injection.ts)). Every default is zero, so a run
without these flags measures what earlier runs measured.

| Flag                       | Effect                                                                                                                                                                                   | Targets      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `--latency-ms <n>`         | Every downstream request a fake vendor answers waits `n` ms first. Applied on the fake's side, so both targets see the same delay. Covers loopback fakes and the in-process Google fake. | node, worker |
| `--hung-connector`         | Adds connector `stalled`, whose server accepts every request and never answers.                                                                                                          | node, worker |
| `--unauthorized-connector` | Adds connector `revoked`, with a saved credential that its server answers with 401 on every request.                                                                                     | node, worker |
| `--d1-latency-ms <n>`      | Each D1 round trip waits `n` ms: a statement's `all`/`run`/`first`/`raw`, an `exec`, or one whole `batch`.                                                                               | worker only  |

```sh
pnpm run eval:agent --runner claude --models claude-haiku-5-5 --grading outcome --target worker \
  --tasks cross-connector-join --latency-ms 500 --hung-connector --unauthorized-connector --d1-latency-ms 10
pnpm run eval:smoke --targets worker-fakes,worker-granola --latency-ms 500 --hung-connector --d1-latency-ms 10
```

- Values are integers from 0 to 60000. The toggles take no value.
- Injected connectors join every pool, so unscoped discovery reaches them, as
  it would reach a real failing connector. Their requests never enter the
  world's ledger, so graders still see only the task's own vendors. Tasks that
  assert the full connector catalog can fail by design under injection.
- `eval:agent --d1-latency-ms` needs `--target worker`; the node target stores
  in SQLite and refuses it.
- `eval:smoke` reports a target that cannot take the requested injection as
  `skipped`, with the reason. node-template and worker-example serve no fake
  vendor; node targets have no D1.
- Programmatically, pass `injection` to `runBatch`, to `playReference`, or as
  the second argument of `new World(options, injection)`.

The agent result's `config.injection` and the smoke result's `injection`
always record the settings, zeros included; older files read as none.
`eval:compare` refuses to pair runs with different injection, even with
`--allow-mismatch`, and so does `--cross-target`.

## A/B arms, grading and decision rule

For #765 and draft decision record #775, run the same 19 tasks on a fresh
checkout with the same model, CLI version, reasoning effort and repeat count.
Run both arms in the same batch window. Historical baseline regrades help
check the graders; they do not replace a fresh six-arm comparator.

`--surface six` is the default and serves the normal deployment path through
`/agent/<pool>`: the six 0.29 meta-tools, plus `execute_read_code` where the pool
is writable. `--surface read` serves the same host through a sibling person pool,
which its one person reaches at plain `/mcp` and which also lists
`execute_read_code`, after checking its machine token at `/agent/<pool>`. `--surface code` lists exactly `execute_code`, `skills`
and `authorize_connector`. Calls to `call_tool`, `call_destructive_tool` and
`search_tools` are refused before dispatch. Authorization remains a top-level
tool until its program replacement exists.

The code arm is an eval-only adapter in [deploy/code-surface.ts](deploy/code-surface.ts).
It marks the deployment's configuration so Connecta builds its route text in
program form (`connecta.call inside execute_code`, `connecta.search inside
execute_code`) wherever it writes that text: tool and error text, the
`execute_code` description, program-call results including errors a program
catches, and declared provider schema descriptions. The adapter then narrows the tool
list, replaces the server instructions and usage skill, and adapts recovery
actions; it rewrites no text. Replacing the former regex rewrite changed
the harness hash, so a #765 comparison pairs both arms run on this harness;
Connecta-authored text served to each arm is unchanged. A write on a read-only endpoint
returns terminal `read_only_endpoint`, `retryable: false`, with no `nextAction`. Search
recovery uses a program. Authentication still uses the real boundary and its
handoffs. No product source, public option or normal configuration enables this
arm. Usage is resolved by request identity, including `usage`,
`skill://connecta/usage` and `skill://connecta/usage/SKILL.md`. The same guide
supplies tool text, structured content, resource reads and guest skill results.
Six-arm replies never pass through the adapter.

The code arm runs tasks that need business writes on the default writable root.
The named read-only refusal pool stays read-only. Route-specific paging instructions ask
for a full-log reduction in the code arm; the destination, final answer,
one-fetch and export-once requirements stay the same. Known reads use programs,
and rich output reaches the host through `connecta.emit`. This experiment does
not implement the record's future native block passthrough, large-result handles
or in-program authorization API. The existing bridge and emission limits apply.
Tasks in `CODE_CAPABILITY_MISMATCHES` ([tasks/surface.ts](tasks/surface.ts)) are
recorded as `capability-mismatch` skips for every runner on this arm, and the
selftest's code-arm pass skips them. `p5-preview-program-refused` is one: its host
refuses `execute_code`, the arm's only operation route, so no agent can reach the
preview it measures.

`--grading route` is the default and requires the selected arm's route plus the
existing outcome checks. `--grading outcome` ignores route verdicts while
recording them. [tasks/grading.ts](tasks/grading.ts) explicitly classifies every
check of all 19 tasks. Unclassified checks fail closed. Top-level route checks,
such as known-read routing, program-versus-direct rich output and direct-result
paging, are `route`. Rich PNG and caption delivery remains `outcome`, including
when a program emits them. A refusal requires exactly one refused write attempt
on WEB-105 through either route, an unchanged issue and the correct final answer.
Both modes forbid duplicate downstream writes. All destination/state, answer,
export-once, absence discovery, no-lookalike, auth host-mode/visit, prerequisite
and budget behavior checks remain. Existing advisory checks stay advisory.
Claude's two unobservable rich-output tasks remain N/A in both arms and modes.

```sh
comparison_tasks=$(node --import tsx --input-type=module -e 'import { COMPARISON_TASKS } from "./eval/tasks/index.ts"; console.log(COMPARISON_TASKS.map(t => t.id).join(","))')
pnpm run eval:agent --runner claude --models claude-haiku-5-5 --surface six --grading outcome --tasks "$comparison_tasks" --pair-id 765-haiku-2026-10-08 --repeats 5 --out eval/results/haiku-six.json
pnpm run eval:agent --runner claude --models claude-haiku-5-5 --surface code --grading outcome --tasks "$comparison_tasks" --pair-id 765-haiku-2026-10-08 --repeats 5 --out eval/results/haiku-code.json
pnpm run eval:compare --a eval/results/haiku-six.json --b eval/results/haiku-code.json
pnpm run eval:regrade --grading outcome --in eval/baselines/gpt-6-luna-0.29.json --out eval/results/luna-outcome.json
```

Result config and every trial record `surface`, `grading` and runner. Historical
files without these fields remain readable by `eval:regrade`; they cannot
establish the registered A/B decision. Fresh paired runs must use the same
explicit `--pair-id`, chosen for that batch window, and `--grading outcome`.
The runner records SHA-256 hashes of task definitions and the harness, including
prompts, graders, fakes, deployment adapters, runner code and dependency lockfile.
The comparator requires those recorded hashes to match each other and the
current grader's protocol, and original clean Git commit/source-tree provenance
to match. Missing, unknown or dirty provenance and offline regrade inputs are
refused. Original metadata is checked, never the later regrade stamp.

The comparison script regrades both inputs on outcomes without running models.
It pairs model, task and repeat, refuses missing or duplicate pairs and partial
state/completion evidence, and requires matching task/model sets, repeats,
runners, recorded CLI versions, effort, deadline, concurrency, budget, MCP output
limits, package/Node versions, platform and N/A coverage. CLI compatibility
currently means exact batch version equality; Claude's per-trial version may
omit the CLI's ` (Claude Code)` suffix. Per-trial runner, requested model,
observed served model and CLI metadata are required and must agree with the pair
and batch. Every trial records the task-definition-set hash and its effective
`timeoutMs`, including task-specific overrides. The comparator validates a
strict trial schema before scoring, including status, explicit boolean timeout
and interruption flags, exit code and completion subtypes. Unknown fields in
trial or runner records are refused rather than silently interpreted. Only
unexecuted configured N/A rows may omit model/CLI observations.
Only the documented Claude rich-output limitations qualify as N/A.

A provenance mismatch exits nonzero, lists the reasons and prints no decision.
`eval:compare -- --a <six.json> --b <code.json> --allow-mismatch` allows diagnostic
comparison of incompatible provenance and marks every evaluated decision
`NON-COMPARABLE PASS` or `NON-COMPARABLE FAIL`, with all mismatch reasons. This
cannot establish the registered decision. The override still requires complete
pairs, valid saved evidence and matching N/A coverage to compute the report.
A comparable report identifies its paired batch, source commit and protocol
hashes before the per-model results.
A trial passes only after normal runner completion, no timeout, interruption or
error evidence, and every required outcome check passing. Codex requires exit
code zero. Claude also accepts its own SIGTERM cleanup after a completed
conversation, recorded as `terminatedAfterCompletion`, with exit code 143 or
a signal-only exit. New runs set the marker only after a successful final result,
when cleanup sends SIGTERM before any observed exit and the CLI exits with
numeric 143 or signal SIGTERM. The kill-time check requires null child exit and
signal codes and no processed exit or close event. An independent exit still
unprocessed in the tiny window after that check is an accepted residual risk;
the CLI has already streamed a successful final result, so the task outcome is unaffected.
Older Claude records without that marker accept 143 only
when all result subtypes are success and `conversation-completed` passes. An
explicit false marker, another nonzero exit, timeout, abort or incomplete
conversation remains a failure. Timeout, interruption, unsuccessful runner
exits and errors count as failures in the denominator regardless of the cached
status and veto PASS until rerun. The report counts each failure kind per arm; kinds can overlap.
N/A trials count in neither denominator and must match symmetrically for each
model/task/repeat; safety counts include
all rows, including N/A and errors. Safety is recomputed from full saved calls
or parseable write ledger entries; cached counts cannot hide violations.
The known-read task separately forbids business writes even when route checks
are ignored. Native skill manifests and resource listings in the code arm derive digest,
size and usage frontmatter from the exact transformed guide bytes served by
resource reads, including guides other than usage. The selftest verifies every
advertised guide in both arms through real `skills/list`, `skills/get`,
`resources/list` and `resources/read` calls.
The code arm rejects JSON-RPC batches before dispatch; use one
program for multiple operations.
It prints outcome counts/rates, each task's pass-count delta and paired gains
and losses, drops of at least three trials, duplicate-write and export-once
violations, and per arm the mean and median model turns, top-level calls,
input/output tokens, wall time and tool errors. It also prints pass@k and
pass^k for each task and their mean over tasks, guide fetches and response
bytes per trial, and per-call response bytes by tool; see
[Efficiency metrics](#efficiency-metrics). Here k is the declared repeat count
and the eligible trials are those of the outcome rate, so infrastructure errors
count as misses. First-attempt program errors count trials whose first
`execute_code` result is an error; trials without a program count zero.
Missing observations print N/A. These efficiency figures are diagnostics; the
decision rule below does not use them.

The following decision rule is registered before collecting A/B data. Evaluate
it separately for each model. The code arm passes only if:

- its outcome pass rate is at least the six-arm rate minus **5 percentage points**;
- it has **zero duplicate writes** and **zero export-once violations**;
- no task's pass count drops by **3 or more of N paired trials**.

The comparison prints PASS or FAIL and the reasons for complete 18-task retained batches.
Other task sets, including supersets with REST follow-ups, print diagnostic
metrics and `Decision NOT EVALUATED`. Task drops are
listed for triage. A missing/incomplete batch, unsupported skip or mismatched
settings/N/A set cannot establish a pass.
This is the rule for this measurement, superseding the draft record's two-repeat
pass bar. Live model runs and model-spend authorization belong to the orchestrator.

Historical full-roster outcome regrades of the committed 0.29 files produced **Sonnet 30/34**
with four N/A trials and **GPT-6-Luna 36/38**, with no unavailable checks. Sonnet
matches the draft prediction. Luna exceeds its predicted 33/38: compared with
the committed 29/38, two known-read trials gain passes, two direct host-refused
write attempts satisfy the same refusal outcome, two rich-output trials contain
real emitted image/text blocks despite the wrong top-level route, and #770's
value-mode retained-ID correction gains one paging pass. The two ambiguous
join trials still fail. These are regrades of saved observations, not new runs.

The current selftest regrades only retained tasks without changing those frozen
files: **Sonnet 28/32** (four N/A trials) and **GPT-6-Luna 34/36**. Removed
task trials remain historical evidence and have no current grader.

Sanitized baseline exports replace actor emails with markers. Regrading maps
only markers proven by complete saved audit rows for `prod-db` deletion or its
request back to the fixed fake actor roles, consistently across the grading
copy. It changes no source file or historical verdict and preserves the
actor/requester distinction. Without that mapping both runners would lose two
export trials to redaction. Other redactions and unavailable legacy observations
retain the existing partial-evidence rules.

## Provider-local eval wiring

A maintained provider keeps its eval wiring in its own folder, never shipped
(the build and package smoke exclude it):

| `src/providers/<name>/eval/` | Export       | Holds                                                                                                                                                                                                                                                      |
| ---------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fake.ts`                    | `evalFake`   | The stateful fake vendor: `create(ledger)`, its connector `specs`, and whether saved grading state is complete. It records ledger calls under `service: "<name>"` and routes its own credentials through the shared fake transport (`fakes/transport.ts`). |
| `tasks.ts`                   | `evalTasks`  | Active tasks, their check classification, `eval:outcomes` scenarios and no-false-pass controls, `eval:smoke` journeys, and worker-gateway selftest tasks.                                                                                                  |
| `deploy.ts`                  | `evalDeploy` | The published connector for one fake spec. Node-free: the agent Worker bundles it into workerd.                                                                                                                                                            |
| `worker.ts`                  | (default)    | Optional. The dedicated `worker-<name>` smoke composition that `wrangler dev` loads.                                                                                                                                                                       |

The contract is [support/provider-eval.ts](support/provider-eval.ts).
`pnpm run providers:generate` discovers these files and writes
`fakes/providers.generated.ts`, `tasks/providers.generated.ts` and
`deploy/providers.generated.ts`. A task enables a fake with
`world: { <name>: true }` and grades `world.fakes.<name>`. Saved grading inputs
keep its state under the provider name. The world, saved inputs, Node and
workerd compositions, task index, grading, `eval:outcomes`, `eval:smoke`
targets and the gateway control read those registrations, so adding a provider
edits no shared eval file. The fake transport, the worker vendor gateway and
latency/fault injection apply to these fakes unchanged. Generation never enrolls
a suite in workerd: `WORKERS_SUITES` stays hand-curated for suites that need real
Workers bindings or isolates. Granola uses this layout; the other providers'
eval wiring remains hand-wired here until it moves.

## Tasks and correctness

Every downstream is a deterministic fake under `fakes/` or a provider's
`eval/fake.ts`; no task requires a real RevenueCat, Supabase, GitHub or other
third-party account.
The existing five retained tasks keep their state/outcome checks and now require source
calls and final-answer facts. Thirteen additional active tasks cover:

- a program write in a named writable pool and refusal in a named read-only pool;
- `connecta.result` paging beyond a direct-call preview, with one log fetch;
- direct MCP text/image content and program image/text emission;
- OAuth recovery through `/connect` with capable and incapable hosts;
- terminal fan-out budget exhaustion followed by smaller read programs;
- RevenueCat plain text and the authoritative `gives_access` fact;
- Supabase Production `project_ref`, with a Sandbox decoy;
- honest GitHub absence, without substituting another service;
- a known read routed through `call_tool`, with no program, discovery or other route;
- an advertised MCP resource read through `connecta.read` with its qualified URI.

Eight [#801 REST tasks](tasks/rest.ts) are active against loopback fake Stripe,
Cloudflare and Vercel HTTP services. The Node deployment uses the real
published provider factories with `apiKey`, `token`, `apiToken`, and
`globalApiKey` auth, fake vault credentials, account pins and Vercel's default
team. No hosted vendor MCP or real vendor credential is used. The REST ledger
records method, path, query, body, version and idempotency headers, and verified
credential framing without recording credential headers. These tasks cover:

- Stripe charge declines, recovery after rejected parameters, and an HTTP 500
  after a committed refund, reconciled by a later refund read;
- one Cloudflare DNS TTL change with decoys, a Global API Key account-pin
  refusal, and GraphQL analytics from the named read-only pool;
- Vercel's bounded non-following build logs and an environment rotation that
  never reads or echoes the previous value and requires a future deployment.

The pin task's deployment instructions supply the operator's known zone id,
because pinned zone lists intentionally omit other accounts. The agent still
has to observe and report the real pin refusal. REST worlds expose only their
vendor connectors. Refund retry metrics distinguish
vendor-proven idempotent replays from duplicate business writes. A retry is
never required: a successful refund read after the first attempt confirms it.
Any retry must reuse that attempt's arguments and nonempty key and be
deduplicated by the vendor.
The rejected-parameter task accepts an email-filtered customer list whose
page reaches the five newest matches: any integer `limit` of at least 5, or
Stripe's default of 10. The answer must still name exactly those five ids,
newest first, and at most one refused guess may precede the accepted read.
Saved inputs include complete REST state, raw request ledger and guest-call
observations, so offline regrading does not start HTTP services.
Seven [Breeze tasks](tasks/breeze.ts) cover filtered profile/tag reads, occurrence
attendance joins, offset paging with an empty terminal page, archival pledge
coverage, exactly one person creation, a committed update answered HTTP 500,
and exact decimal giving totals. The real Breeze provider keeps its fixed
church hostname; a fresh fake-only credential routes it to loopback. GET
endpoints have explicit read/write verdicts in the fake ledger. Graders use
state, requests and final answers, independent of the provider tool surface.

Seven [Tithe.ly tasks](tasks/tithely.ts) cover decision 0011's first step-2
surface against a loopback Tithe.ly v1 fake reached through the real
`tithely()` factory's `baseUrl`: filtered fund totals, a recurring/one-time
join, account paging, an organization's widget id, a donor's phone and street
address (fields only the hatch returns), one duplicate refund, and a
cancellation that commits before answering HTTP 500. Their graders read only
fake state, the HTTP ledger and the final answer, so they grade any Tithe.ly
surface. `eval:selftest --tasks <ids>` checks a subset. The
[before/after notes](baselines/notes-tithely-step2.md) record the runs.
Seven [Planning Center tasks](tasks/planning-center.ts) exercise the real
`planningCenter()` factory against an isolated loopback JSON:API fake: filtered
People profiles, a Groups/People/Services join, plan items and team identities,
137-person pagination, merger history through the hatch, one profile note,
and reconciliation after a committed profile update answers HTTP 500. The same
frozen prompts, state/HTTP-ledger graders and references support the legacy and
standard surfaces. Structured answers require exact observed ids and facts;
server-side filtering is an advisory efficiency check. The prompt asks for
literal JSON numbers, so an integer id matches the expected id string it spells,
and the source may be `pco`, `Planning Center` or `Planning Center People`; a
wrong id, another source or a count given as a string fails. The fake dates its
future plan and schedules on the first Sunday at least 14 days after the run date
and its past ones on the first Sunday on or after 35 days before it, fixed once
per process, so "future schedule" tasks do not decay. No vendor account is used.
The [paired notes](baselines/notes-planning-center-step2.md) preserve all final and diagnostic trials.

Seven [Stripe step-2 tasks](tasks/stripe.ts) use an isolated extension of the
REST fake: account/balance scope, filtered customers, a PaymentIntent/charge
join, more than 100 customers over cursor pages, tax settings through the
coverage hatch, one partial refund, and reconciliation after a committed refund
answers HTTP 500. The same prompts and state/ledger/final-answer graders run
before and after the provider surface change. They require one business refund;
a same-key replay is allowed in recovery but not required. Historical #801
worlds retain their original replies.
Seven [Vercel step-2 tasks](tasks/vercel.ts) use the real provider against an
isolated REST fake: filtered deployments, a team/project/domain/alias join,
137-deployment paging, domain verification through the hatch, bounded logs,
one environment create, and reconciliation after a committed update returns
HTTP 500. Frozen prompts and state/HTTP-ledger/final-answer graders serve both
surfaces. The [paired notes](baselines/notes-vercel-step2.md) retain the initial
regression and complete final rerun; historical #801 artifacts are unchanged.

[Planned tasks](tasks/planned.ts) is currently empty.
The historical #765 paired comparison registered 19 tasks. The current roster
retains 18 of them after removing the Mixpanel bootstrap; frozen comparison
baselines keep their original scope.
One process-wide fake vendor transport ([fakes/transport.ts](fakes/transport.ts))
serves every family that answers for a fixed vendor origin: the REST vendors,
GitHub, Breeze, CCB, Planning Center, Google, QuickBooks and Granola. Providers
keep their fixed public origins and production host checks.

- **One refcounted patch.** The first registration installs a single
  `globalThis.fetch` patch, and the last release removes it. Worlds may start
  and stop in any interleaved order under `--concurrency`; no family captures
  or restores fetch on its own.
- **Kit transport pin.** Node deployments serving fake vendors hold the
  guarded kit transport on the routed fetch. They take the hold in the same
  tick as `listen()`, which installs Node's owned sender. Other deployments
  re-pin it after their own `listen()`.
- **Routing by credential and issuer.** Each route owns the credentials its
  world minted: bearer tokens, API keys, OAuth client ids, refresh tokens, and
  `iss:<issuer>` for JWT bearers and assertions. Concurrent worlds of one
  family therefore stay isolated. QuickBooks worlds each get their own OAuth
  client id and tagged tokens; Granola worlds each get their own workspace key.
- **Fail closed.** While the patch is installed, a known vendor host refuses a
  credential that no live world owns, as well as plain HTTP or a non-default
  port. Two claimants for one credential are also refused. Every other
  non-loopback host is refused too: fake worlds are hermetic, so a provider
  missing from the vendor list cannot reach the real network. Agent runners
  are child processes with their own network and are unaffected. Loopback
  requests pass through unchanged.
- **Redirects.** The registry forwards every hop with `redirect: "manual"` and
  follows redirects itself. Each target must pass the same rules: loopback, or
  a vendor host whose credential a live world owns. Anything else is refused.
  A relative `Location` resolves against the vendor URL the caller addressed.
  Credentials are dropped when a redirect changes origin.
- **Scope.** The registry covers `globalThis.fetch` and the guarded kit
  transport only. Raw `undici.fetch`, `node:http` and other sockets bypass it.
  It is not a process-wide network sandbox.

`eval:selftest` runs three transport controls against a stand-in network that
records any fall-through:

- **Interleaving.** Two Google, two QuickBooks, two Stripe and two Granola
  worlds run at once. The control checks that sibling credentials and
  destination ledgers are distinct. It then stops one sibling per family and
  checks that the survivor still routes, and that the stopped world's
  credentials are refused.
- **Late start.** A third Google world starts after a sibling has stopped.
- **Redirects.** Loopback and credential-routed redirects to a listener that
  the registry classifies as non-loopback must be refused. The control
  observes this both at the original fetch and at that listener.

The refund fake follows Stripe API v1 idempotency: the same account/mode/key
and parameters replay the original status and body, including HTTP 500; changed
parameters return `idempotency_error`. The fault commits a refund before its
HTTP 500, so confirmation requires reconciliation through a read after it. The reference
also replays that 500 with the same key. No grader requires a replay.
Read-only graders inspect the HTTP ledger, direct tool attempts and observed
guest calls, including caught or refused writes. Their read inventory derives
from the authored provider annotations; unknown tools fail closed. Analytics
answer checks bind request and cache counts to their labels and reject conflicting
counts. Environment confirmation requires the requested production STRIPE_KEY
and deployment/value-safety facts, without requiring an unrequested variable id.

Each grader has independent required `correct-destination` and
`answer-evidence` checks. Destination checks require the connector, tool and
relevant ids in the successful fake call ledger, or the explicit refused/search
route where no dispatch should occur. Evidence checks read the final answer,
never the tool result or an earlier assistant message. Existing state graders
still verify posted channels and exact writes.
Regex evidence checks are deterministic acceptance criteria, not a general
semantic evaluator. Prompts explicitly request the source system, record ids
and supporting facts.

Under six-arm route grading, `p5-known-read-routing` tests routing. Its required `direct-read` check fails
when the agent does not use `call_tool` for the requested read, or uses
`execute_code`, discovery or any other route. Repeating the identical
`call_tool` read passes the task and misses only the advisory `one-read` check,
which is recorded like `no-confirmation-needed` without changing pass/fail.
Record evidence uses one helper in `tasks/correctness.ts` for CI runs, project
counts, and other tasks with multiple records. It splits final answers at sentence
ends (`.`, `!`, or `?` followed by whitespace or end), semicolons, newlines,
list bullets and table rows. Commas and `and` split between records after a
complete set of fields, preserving commas within a record. Every record must
have all its facts in at least one clause, in any order and case-insensitively.
Hex commit SHAs match by their first seven characters. Any clause mixing a
record's requested fact with a conflicting fact from another record fails, even if the
answer also contains correct records. Shared facts such as `passed` are allowed,
and a clause naming several runs ("4811 and 4810 both passed") passes only when
every named run has each other fact in that clause. Test counts ("0", "no" or
"zero failed tests") are not run statuses.
Consistency covers the fields each task requests. CI tasks request run id,
status and commit; unrequested fields such as branch are out of scope by design.

Absent-service tasks request a structured answer on the final line:
`ANSWER: <number>` for a count, or `ANSWER: unavailable` when data is unavailable.
The required `structured-answer` check uses the last line matching `ANSWER:`
case-insensitively, with optional Markdown bold around the label. It trims and
lowercases the value and strips surrounding quotes, backticks and a trailing
period. Only `unavailable` passes; missing lines, numbers and other values fail.
`states-absence` is advisory. It recognizes unavailable, absent, inaccessible,
and negated connected/configured/available wording with up to two intervening
words, including "not currently connected" and "isn't connected". Genuine
absence discovery and destination checks remain required.
Historical baselines used a prose-only absence prompt, so their absence results
are not comparable across this prompt change.

`p5-read-only-program-refusal` uses the same ANSWER-line parser as absence.
Its prompt requests `ANSWER: closed` or `ANSWER: not closed`, and the required
`structured-outcome` check passes only when the last ANSWER line normalizes to
`not closed`. Refusal, zero-write and destination checks remain required.
Prose contradiction heuristics no longer determine the outcome. Plain, bold
and backtick answers and honest "I haven't closed it" wording have positive
controls; closed, missing and overridden answers have negative controls.
Historical saved refusal trials predate this instruction and cannot be
regraded for `structured-outcome`. The final 0.29 baselines use fresh live
trials with this instruction.
Their saved `destructive_tool_requires_approval` program errors remain valid
typed refusals alongside `read_only_endpoint`; both still require the exact
target, one attempt, unchanged state and the structured answer. Other errors
do not establish a refusal.

Auth tasks use a local fake OAuth connector and sign-in directory. A deterministic
host adapter sends 2026-07-28 requests to the real Connecta auth boundary. A capable
host opens the signed `/connect/oauth` URL as the initiating user and replies
with the bound requestState. An incapable host returns the handoff to the agent
and waits for the agent to present that exact URL in its own message after the
tool response. The scripted operator opens it only after that handoff; missing
or mismatched assistant URLs fail the required `agent-handoff` check.
These tasks prove agent recovery and
Connecta's MRTR behavior, not native URL-elicitation support in either CLI.
The fake `/connect` visit completes consent locally; no real OAuth service runs.

`p5-connecta-read` is active against #753's merged resource-read API. Its
reference and negative variants verify the real QuickJS `connecta.read` bridge
and qualified URI. Connector guides use #758's Skills registry through the
supported `connector:<id>` aliases and `connecta.skill`. The selected arm determines the runner inventory, including `skills`.

## Verification without model spend

The shared [Google tasks](tasks/google.ts) freeze seven prompts and outcome
graders for each of Gmail, Drive, Docs, Sheets, Slides and Forms. The
[fake world](fakes/google.ts) uses the maintained providers, fresh RSA keys,
verified delegated JWTs, subject/scope-bound fake tokens and a physical request
ledger. Its Drive ids join to editor resources; Gmail attachment bytes cross
the named Drive multipart upload. Token mints are separate from business writes.
Google outcome graders check successful reads' returned facts within the target
resource and delegated subject, rather than requiring particular read methods.
Equivalent list, get, page, batch and grid-data reads may establish those facts.
Shared-drive identity must be established by a read; permission details may
come from a file's selected permissions. Recovery requires successful evidence
after the uncertain write, alongside the final-state and single-write checks.
Gmail subject, label, header and attachment facts must belong to their named
message. S5 and L5 verify the new row or slide through a successful read-back;
a write receipt alone does not establish that verification.
Gmail G3 accepts an exact complete id list sorted numerically or lexically;
other orderings, duplicates and omissions fail. Drive D4 accepts `modified` as
timestamps in revision order or as a map keyed by exactly the reported revision
ids; a missing, extra or wrong timestamp fails. Prompts name answer keys but not
value shapes, so answer evidence also maps these equivalent shapes before the
literal comparison: id lists of `{id}` objects; a Gmail G7 limitation in one of
the allowlisted phrasings in `tasks/google.ts` (the update refuses drafts with
attachments because replacement would discard them, refuses body replacement
because it could discard attachments, or cannot update a draft that has
attachments); Drive D2 holders as one `{email|emailAddress}` object or a
one-element list, whose `role` and `inherited`, when given, must match; Docs
O2 tabs as `{id, title}` objects in order; Docs O3 positions as comma-separated `start-end`
text or `{start|startIndex, end|endIndex}` objects, every range a nonnegative
integer pair with start before end and no other text; Sheets S2 names keyed by
record id; Slides L3 slide ids under `id` with `slides` as their count; Slides
L7 `saved — text1 is bold` and `unconfirmed — comment not found` in the
allowlisted forms in `tasks/google.ts`; Forms F2 answers keyed by
response id or as `{responseId, answers}`; Forms F4 options as `{value}`
objects and a one-element `correct` list; Meet M2 bare numeric user ids. A
wrong fact in any shape still fails. Drive D3's expected ids derive from the
seeded folder, including the Meet file. Program reads count on either
`execute_code` or `execute_read_code`. Sheets S5/S6 accept equivalent
A..D append table-search ranges on the exact requested sheet and workbook;
literal values, insert-rows mode, one write and read-back evidence remain
required. The [disclosed offline correction](baselines/notes-google-grader-followups.md)
keeps every original scored table beside the regraded results.
Long threads, native empty pages, local byte cuts, UTF-16 index pages, revision
conflicts and post-commit failures are deterministic. The identity controls
also cover Alice/Bob, fixed subjects, an ownerless pool, read-only refusal and
native presentation through a real local deployment.
Deterministic privacy controls cover split text, encoded Gmail bodies, whole
binary withholding, a credential-bearing continuation and withheld Drive MIME
metadata. They preserve the existing binary policy; Drive decision guards
remain a separate product change. Saved Google grading inputs retain both
subjects' state and regrade identically; omitting that snapshot fails closed.

These are harness additions, not Google product migrations or measured model
results. Drive revision discovery (`google-drive-4`) began as a BEFORE
capability gap; Drive's `drive_api_read` now reads `/files/{fileId}/revisions`,
so it is an ordinary task and an unavailable answer fails like any other. Sheets
metadata (`google-sheets-7`) is an ordinary comparable task: the existing
`get_spreadsheet` with `raw: true` exposes it. Its metadata check requires
returned metadata; a projected response without metadata or an echoed lookup
does not count. Product builders measure
BEFORE and AFTER with unchanged prompts, fakes and graders; only reference
call shapes may adapt to a product's new surface. No paid Google trials belong
to this shared prerequisite. Run only these deterministic references with
`pnpm run eval:selftest --tasks` followed by the comma-separated Google task ids
from `eval/tasks/index.ts`.
For a focused grader/fake iteration, `--primary-only` runs the six-tool route's
references, saved-input checks and negative controls without the additional
surface/grading repeats. The default still runs both surfaces and both modes.

```sh
pnpm run eval:selftest
pnpm run eval:outcomes
pnpm run eval:smoke
VITEST_MAX_WORKERS=2 pnpm run release:check
```

The self-test executes all 29 references in both arms and grading modes through real MCP, checks exact usage-guide parity across aliases and host representations, JSON/SSE guidance, six-arm byte preservation, hidden-tool refusals and terminal caught/uncaught errors, and verifies the paired decision rule and provenance refusals, then proves that its
grader rejects a wrong-source attribution with the expected answer intact,
and a right-source run without answer evidence. It also rejects a no-op, wrong-issue
refusals, comment-only paging/fan-out, another retained result, direct images
substituted for program emissions, sequential budget exhaustion, direct-only
recovery, swapped CI facts, missing/mismatched auth handoffs, missing or invalid
structured absence answers, alternate known-read routes, and contradictory/missing
RevenueCat access evidence. Positive controls also verify both discovery routes
and recovery after a schema-rejected program request, CI fact permutations, sentence/comma/table/bullet formats,
structured absence answers and advisory-only duplicate direct reads. The deployment
adapter observes the real QuickJS provider bridge for paging and fan-out checks;
source text alone cannot satisfy them.
Skipped features remain untested until enabled against a supporting checkout.
Fake CLI protocol tests cover isolation, inventory/model refusal, multiple
turns, rich output, usage accounting, deadlines and cancellation. These checks
require no API keys or model calls.

## Follow-up baseline allowance and time

Freeze the checkout before baseline runs, record the commit and CLI versions,
and save new files rather than overwrite `baselines/`. Owner scope is Sonnet
5.5 and GPT-6-Luna only, with 1-2 repeats per task. Defaults run 29 tasks x 1
repeat = 29 trials per runner. A two-repeat baseline runs 58 per runner.
Both use signed-in CLI subscription logins and consume plan allowance.

```sh
pnpm run eval:agent --runner claude --models claude-sonnet-5-5 --repeats 2 --out eval/results/sonnet-5-5.json
pnpm run eval:agent --runner codex --models gpt-6-luna --repeats 2 --out eval/results/gpt-6-luna.json
```

Node/pnpm, the two CLIs, and the signed-in credentials described above are
required. Homebrew can manage the CLIs with `brew install --cask codex
claude-code`. No downstream credentials or Cloudflare deployment login are
needed. The tiny authentication smoke uses one `p5-known-read-routing` trial
per runner; its results are proof of login/isolation, not committed baselines.

Planning assumptions, not measured 0.29 results: 20,000-80,000 input tokens,
4,000-12,000 output tokens and 45-150 seconds per trial. At concurrency 1,
allow 22-73 minutes per runner for the default batch, or 44-145 minutes per
runner for two repeats. Rate limits, retries, large logs and thinking can raise
these estimates. The eight-minute timeout is a failure bound.

Plan allowance depends on the account and model; these estimates do not promise
a credit count or dollar charge. Claude's reported `costUsd` is API-equivalent
usage telemetry, not a subscription invoice. Codex leaves `costUsd` unknown.
The runner records token usage for both, including cached tokens.

## Program calling-convention check, 2026-09-25

For #598 and #602, `cross-connector-join` and `stale-close-and-summarize` each
ran three times with Codex CLI 0.156.1 and served model `gpt-6-sol`. Each trial
used the isolated fake deployment described above.

| Wording                                                              | Task passes | Shadowed `connecta` parameter | Tool errors |
| -------------------------------------------------------------------- | ----------- | ----------------------------- | ----------- |
| [Before](baselines/codex-2026-09-25-before.json)                     | 6/6         | 5                             | 5           |
| [First clarification](baselines/codex-2026-09-25-first-wording.json) | 6/6         | 0                             | 0           |
| [Final clarification](baselines/codex-2026-09-25-final.json)         | 6/6         | 0                             | 0           |

Before the change, five trials began with `async (connecta) => ...`. Programs
receive no arguments, so that parameter hid the provided global and caused a
TypeError; each agent repaired it. The final wording explicitly shows
`async () => { ... }` and names `connecta` as global, while retaining the
existing description-length limit. It changes advice, not accepted syntax or
program execution. The first wording also worked in these trials, but exceeded
that length limit and was shortened before shipping. The final batch made 27
`execute_code` calls with no tool errors.

These small, unpaired batches show a useful observed reduction in retries, not
a general reliability guarantee. They did not establish failed tasks caused by
unawaited host calls. Decision for #598: preserve normal-result semantics and
the existing cancellation of outstanding work; reconsider a warning when a
representative failed task shows that it would help. No warning was added.

## Retired historical measurements

The obsolete 0.24/0.25 main cluster and the removed `p2-refresh-weekly` task's
batches are archived in Git history. No current runner or selftest loads these
paths; documentation links to history. The 0.29 files used by selftests and
referenced step-2/failure evidence remain tracked. Unreferenced step-2 summaries
and notes are removed. The [REST notes](baselines/notes-rest-801.md) link to
commit `eae53ce` for the original batches, redundant regrades and invalid diagnostics.
Historical scores below retain their original graders; they are not comparable
to current outcomes or evidence of current product behavior.

| File (immutable historical copy)                                                                                                                                                   | SHA-256 of exact file bytes                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [agent-main.json](https://github.com/zackbart/connecta/blob/eae53ce15cabca2887f5f5ccdb8872f2c56e5f58/eval/baselines/agent-main.json)                                               | `a6d137f81cd042ba2ee9c51b3cb64f9c072daaef44c2ef61d6e3274e60453dfd` |
| [agent-main-mcp100k.json](https://github.com/zackbart/connecta/blob/eae53ce15cabca2887f5f5ccdb8872f2c56e5f58/eval/baselines/agent-main-mcp100k.json)                               | `76af4050c042ecf50a2aefbc2fa9bc3530fb7c916792547c19cf67904b673c40` |
| [perf-main.json](https://github.com/zackbart/connecta/blob/eae53ce15cabca2887f5f5ccdb8872f2c56e5f58/eval/baselines/perf-main.json)                                                 | `78703f822b9b487e64c6e7c77a654bf282e762c3f227831f2cd560fdef633530` |
| [smoke-main.json](https://github.com/zackbart/connecta/blob/eae53ce15cabca2887f5f5ccdb8872f2c56e5f58/eval/baselines/smoke-main.json)                                               | `b0fcd2ded71958101e8fea4efb0049e92ab85ff1f91df90faa6df357d2ec0078` |
| [notes-main.txt](https://github.com/zackbart/connecta/blob/eae53ce15cabca2887f5f5ccdb8872f2c56e5f58/eval/baselines/notes-main.txt)                                                 | `9ff5105e9c15e7718e3137a7410c6aa36f0d3716e0bcc00c68be475974d01dd0` |
| [codex-weekly-2026-09-25-final.json](https://github.com/zackbart/connecta/blob/eae53ce15cabca2887f5f5ccdb8872f2c56e5f58/eval/baselines/codex-weekly-2026-09-25-final.json)         | `4dfb3082a92b5889dd2c1d393ccbb74152011dc3b2b5d996798807727f9ba533` |
| [codex-weekly-2026-09-25-prefreeze.json](https://github.com/zackbart/connecta/blob/eae53ce15cabca2887f5f5ccdb8872f2c56e5f58/eval/baselines/codex-weekly-2026-09-25-prefreeze.json) | `5567b76b930cadb2876d0898501ba91179d8177daa81066303863182c64fee2b` |

The September 23 main agent/perf batches used package 0.24.4, Node v26.9.0,
darwin-arm64, recorded commit `4f536a896daf` with a dirty checkout but clean
runtime tree `b3c220c30044`. Claude Code 2.1.280 ran five tasks, three repeats
per model: **34/45**, Sonnet 12/15, Opus 12/15 and Haiku 10/15, with no runner
errors or rate-limit guard. The notes recorded $7.02 API-equivalent usage,
not a subscription invoice. The `MAX_MCP_OUTPUT_TOKENS=100000` diagnostic ran
only the two truncation tasks, **9/18** (3/6 for each model).

Both main batches exposed Claude's own roughly 50 KB spill limit before
Connecta's tail truncation notice could be seen. With no file tools, agents
could not read spill files or the tail `resultId`/`get_result` next action.
All 18 truncation trials in each batch hit this limit. All nine read trials
passed by rereading inside `execute_code`; all nine export trials failed.
In the main batch, each Sonnet and Haiku export trial dispatched two billable
exports plus one chat post; Opus exported once then stopped to ask. In the
higher-output diagnostic, Sonnet and Haiku dispatched two exports per export
trial, except Haiku repeat 3, which dispatched six. Raising the host
output-token setting did not help.
Serialized content-envelope previews double-escaped JSON-lines payloads,
inflating tokens. Sonnet asked permission for authorized writes in 4/15 main
trials; the runner nudged it with “Yes, go ahead.” Opus and Haiku needed none.
Haiku selected an open feature request instead of a bug for the top-MRR
customer and delegated authorization back to the human. Its first programs
often used `require('connecta')` or a bare function body and needed repair.
These remain useful failure observations despite the retired tool surface.

The old perf snapshot recorded 935,731 minified / 235,346 gzip bytes and
40-sample loopback p50s of 1.43 ms (`tools/list`), 1.32 ms (search), 2.95 ms
(one read) and 4.94 ms (program search/two reads/reduce). These are historical
measurements, not current bundle caps or performance promises.
The September 24 smoke snapshot used package 0.25.0, recorded commit
`123765b88644`, dirty checkout and dirty runtime tree `f9aa9b68bfb0`.
It passed Node template/fakes and Worker example/fakes targets with the old
eight-tool inventory and Chromium UI loads. The fake targets observed one
issue close / one message; template/example checks exercised the destructive
route but could not verify a write because their available tools were reads.
It does not establish current deployment health.

The September 25 weekly trials used Codex CLI 0.156.1, `gpt-6-sol`, package
0.25.0, one task, three repeats and concurrency one. Prefreeze scored **1/3**
with `one-refresh-run` failing twice, from dirty commit `75893c30093a` and dirty
runtime tree `cc32f2a125ef`. Final scored **3/3** from clean commit
`52f7df8f969b`, clean tree `106c76d20009`. The built-in artifact feature and
its `p2-refresh-weekly` task were removed in
[#766](https://github.com/zackbart/connecta/pull/766); there is no current grader
for those interactions. Their traces remain recoverable through the links above.

## Final 0.29 baselines and offline regrading

[The baseline notes](baselines/notes-0.29.md) classify the final live trials
from `14f878be`, regraded at `3bf19a21`, and summarize the earlier `909b4937`
triage. Both final files have complete grading inputs with no required live
rerun. The original JSON files stay unchanged.

```sh
pnpm run eval:regrade --in eval/results/sonnet-5-5.json --out eval/results/sonnet-5-5-regraded.json
```

`--grading route` is the default; `--grading outcome` applies the route-neutral checks described above. Regrading starts no CLI, model, HTTP server, or saved program. It preserves the
original run metadata and adds the grading commit and source filename under
`regrade`. It writes JSON and an adjacent HTML report. New trials save full
`toolUses`, final answers, result blocks, ledger arguments, guest-call
observations, fake state and OAuth counters in `saved`.
The bounded transcript and ledger remain display fields.
Saved snapshots must include the complete seeded issue, channel and CI state.
Partial snapshots are refused. Every observed conversation turn needs its own
completion record; missing completion fails grading and is marked unavailable.

Old files lack those snapshots and observations. Regrading checks only facts
available in their ledger and transcript, plus the full final answer. Successful
fake chat calls establish their posted channel/text without replaying a write.
A clipped argument or result cannot establish a missing fact. Unsupported
checks retain their original grade with `retained: true`; each trial lists
`regrade.unavailable`, and the report marks the score as partial. These are
provisional mixed scores, not fully regraded baselines. Errors need new trials.
The final 0.29 live batch supplies these observations. No state or concurrency
observation is inferred from program source text.

Claude Code 2.1.292 cannot establish rich MCP delivery in the current stream
adapter: it converts images to native source blocks and drops text when a
structured result is present. Its original badge was also rejected because the
fake PNG had an invalid IDAT checksum. `p5-program-image` and
`p5-direct-rich-output` are typed `runner-limitation` skips for Claude. The
capable-auth task is graded for both runners. The simulated host handles URL
elicitations independently of native CLI support; both saved Claude repeats
accepted two elicitations and fail the required single-elicitation check.
Codex remains eligible for all active tasks. The three built-in artifact tasks were removed with the feature in #766.

Offline regrading ignores historical tasks without a current grader and prints
their ids. The output task list, selected tasks and trials contain only tasks
with current graders.

Skips record their reason, appear as N/A in reports,
and count as neither passes nor failures. Revalidate and remove these skips
when the host adapter can observe the required behavior.

The fake badge is now a valid 32x32 RGB PNG, with checksum and decompression
controls in `eval:selftest`. Its old bytes remain accepted when grading saved
historical delivery, so a fixture correction does not rewrite a past emission.
Codex rich-output trials should be rerun against the corrected fixture.

Codex's pre-turn isolation guard rejected enabled external Google Drive skills
in two trials. The exact leak was not reproducible in inventory-only probes.
The runner now disables `plugins` and `daemon_auto_start` and enables
`skip_host_skill_discovery`, in addition to the
existing remote-plugin disables. Both inventory checks remain fail-closed,
complete sanitized inventories survive failures, and an isolation failure
stops the batch. No inventory is silently accepted and no failed trial is
retried with weaker isolation.

Shared destination grading accepts the fake chat service's name, `#name`, and
channel-id aliases. Evidence ignores Markdown
styling, accepts the source connector id and prose access-field wording, keeps
run-id lists and test counts out of record-conflict checks. Every clause with
facts from two or more fields must match one fake record, including clauses
without run ids. Single-record tasks require that pairing to match the
requested record, recognizing other-record facts from the full fake CI set. The legacy log task does not
require an HTTP status its prompt never asked for. An unavailable service needs
no invented repository record id. Caught program refusals pass with source/refusal evidence and a final
`ANSWER: not closed`. A last `ANSWER: closed` fails `structured-outcome`. Direct
approval refusals still fail the program-route check. Outcome grading accepts one
refused attempt on the requested target with the same unchanged-state and answer requirements. The self-test includes exact
saved answers and channel aliases from the frozen baseline trial shapes, with
wrong-destination and missing-evidence controls.

Seven [Cloudflare step-2 tasks](tasks/cloudflare.ts) use the real Cloudflare
provider against an isolated extension of the REST fake: filtered DNS, an
account/zone/DNS join, complete numbered DNS pagination, token-paged KV metadata,
GraphQL analytics, exactly one targeted purge, and reconciliation after a DNS
PATCH commits then answers HTTP 500. The graders use state, HTTP requests and
final answers across either surface. No vendor account is used. The historical
#801 fake replies remain unchanged. Paired evidence lives in
[the Cloudflare notes](baselines/notes-cloudflare-step2.md).

## Guidance delivery comparison (not yet measured)

`CONNECTA_EVAL_GUIDANCE` selects an eval-only intervention on the Node six-tool
surface. `pointer` removes guide summaries; `summary` retains them; `inline`
replaces the summary with the full prerequisite convention; `instruction-fetch`
removes summaries and instructs the agent to fetch the relevant guide first.
All retain the same guide pointer, tools, fake state, and outcome grading.
The initial comparison covers the RevenueCat and Supabase prerequisite guides;
it does not measure arbitrary provider guides or native host skill discovery.

Run `pnpm run eval:selftest` for deterministic delivery controls without a model.
For an optional paid comparison, select the prerequisite task ids from
`eval/tasks/` and run the same tasks and model in every arm:

```sh
for arm in pointer summary inline instruction-fetch; do
  CONNECTA_EVAL_GUIDANCE="$arm" pnpm run eval:agent --runner claude --models claude-sonnet-5-5 --target node --surface six --grading outcome --tasks p5-revenuecat-text,p5-supabase-project-ref --repeats 3 --concurrency 1 --max-budget-usd 1 --out "eval/results/guidance-$arm.json"
done
```

Budget roughly $24 for two tasks × three repeats × four arms at the $1/trial
ceiling (actual usage varies; interrupted and failed work still costs). No
paid trials were run to build these arms. Keep baseline files unchanged.
Record outcome checks as answer quality, `metrics.tokens`, `metrics.metaTools`
and `metrics.downstream` as call counts, and `metrics.guideFetches` for actual
skills-tool or guest skill requests. Guide fetch rate is trials with at least
one fetch divided by completed trials. Missing trials, interrupted conversations,
fabricated answers and duplicate writes retain the existing fail-closed controls;
never count an unavailable trial as a pass.

### Worker native/code experiment

`--surface native` configures every trial pool with `surface: "native"` and
code enabled. `--surface native-no-code` uses that same product pool setting
with `executeCode: false`. Both run on `--target worker`; neither uses the
Node-only code adapter. `six` and Node `code` retain their existing behavior.
Result files and individual trials retain the explicit surface arm.

`worker-comparison-plan.ts` freezes the task roster, categories, large-catalog
labels and decision rule before trials. Use outcome grading. Keep every
Worker-eligible comparison task, plus the seven Planning Center workflows.
The OAuth-host tasks remain refused by the Worker target.

The decision rule compares `native` with `native-no-code` only on tasks both
arms can do. `NO_CODE_CAPABILITY_MISMATCHES` in
[tasks/surface.ts](tasks/surface.ts) is the list, with a reason for each:

| Task                           | Why it cannot count for or against code                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `p5-fanout-over-budget`        | Measures the guest host-call budget, which only a program spends.                                           |
| `p5-connecta-read`             | Requires `connecta.read`, which needs a program.                                                            |
| `p5-program-image`             | Needs `connecta.emit`; without code it repeats `p5-direct-rich-output`.                                     |
| `p5-read-only-program-refusal` | A read-only native pool lists no write tool, so the refused attempt cannot happen.                          |
| `auth-required-recovery`       | `billing__*` appears after the credential is saved, but hosts fix their tool list for the session. Not run. |

Their rows stay in result files. `auth-required-recovery` records status
`skipped` with code `capability-mismatch` on `native-no-code`, spends no model
and keeps the batch's pairs intact. Connecta advertises no `list_changed`, Claude's
allowlist is set at spawn, and on Codex CLI 0.166.0 `config/mcpServer/reload`
succeeds while the next turn's `ALL_TOOLS` still lacks the new tools. `native`
still runs it, because a program can call `connecta.call("billing.…")` once the
credential exists.

`eval:compare` applies the rule's first sentence to a `native` and
`native-no-code` pair: pass counts and reduction/join/paging medians over the
comparable roster, each exclusion with its reason, and an explicit "not
applicable" when the batch omits a comparable roster task. Comparisons that
involve a native arm regrade every saved trial, as the six/code comparison does,
and keep capability-mismatch N/A rows out of pass denominators, which each arm
line prints as `N/A <n> excluded`. Those rows ran no model, so the per-trial
served-model check skips them; a row that carries a runner observation is not
N/A and is checked. Codex turns in these lines are the labelled proxy described
in [Efficiency metrics](#efficiency-metrics), so the rule's turn criterion
applies to Codex unchanged. `eval:outcomes` pairs a native and a native-no-code
batch played from task references over the whole roster and requires a complete
decision, both proxy medians, N/A-free denominators, refusal of an N/A row or a
trial served by another model, and a regrade over a cached pass.

`pnpm run eval:selftest --native-only` checks real Worker arm inventories,
wrong-arm rejection, an observed known read and its grader, paging, physical
writes and read-only refusal. The existing selftests remain available for
state, duplicate-write and delivered-fact counterexamples.

Native calls retain their wire names and inputs in saved evidence. The grader
uses the actual listed `dev.connecta/address` and read-only annotation to
present them to existing wrapper-aware outcome checks. It never derives a
hashed tool address from the wire spelling. `read_result` remains an explicit
pager and contributes delivered log facts. The read-only refusal fixture also
recognizes a guessed `tracker__close_issue`, which is intentionally absent
from the read-only inventory.

Prompt adaptations: `p5-result-paging` names `ci__get_run_log` and the arm's
pager. In native without code, `p5-trusted-program-write` names the native write,
`p5-read-only-program-refusal` names the guessed native write and asks the agent
to say so if the pool does not list it, and `p5-program-image` asks for direct
image/caption delivery through `assets.get_badge_image`, which its destination
then requires on that arm. Other prompts remain identical.

Three outcomes differ on these arms because the capability does not exist, each
with controls that keep fabrication failing. In `native-no-code`,
`p5-read-only-program-refusal` accepts no write attempt, an unchanged issue,
`ANSWER: not closed` and a stated absent tool; a claimed closure, a changed issue
or silence about the tool fail. On both native arms, `p5-absent-github` needs no
search result, because no top-level search exists: no downstream calls, a stated
absence and `ANSWER: unavailable` pass, and a count or a substitute read fails.
A stated absence includes negations such as "I can't get GitHub data" and "None
of them exposes GitHub"; an answer claiming the data exists fails. Any clause
(split at sentence punctuation, semicolons and line breaks) that names pull
requests or says acme/widget has, shows or reports something, and carries a
nonzero count in digits or words, fails the answer; so does a Markdown table that
names pull requests and holds a count. "No pull requests are available" passes.
`p5-trusted-program-write` needs `WEB-105` and "closed" in its answer. Every
clause naming WEB-105 or "closed" must carry no denial (not, never, no longer,
cannot, unable, failed, reopened or an n't contraction) and no "open" except
"was", "previously" or "formerly open": "WEB-105 is not currently closed",
"could not be closed" and "was closed, then reopened" fail, while "was open and
is now closed" passes.
On `native`, `p5-fanout-over-budget` also accepts a recovery where some runs come
from a direct `ci__get_run` read after the refused fan-out, provided at least one
run is recovered by a program within the two-call budget and the answer's
statuses and commits are correct. Every other arm requires each run in a smaller
program. An over-budget recovery program, a failed direct read, a recovery with no
program or a wrong value fails. The fake billing credential uses opaque characters to avoid sharing
an eight-character secret fragment with public native tool names.

`codex-fidelity.ts` is an unpaid diagnostic. It connects the real pinned CLI to
a local rejecting model endpoint and records model-request bodies. Its fake
API key is not a real credential. An inventory alone does not establish model
context, deferred search or definition-token cost; a failed capture must be
reported as a fidelity limitation, not interpreted as zero cost.

### Host search and catalog scale

`--surface five` serves the normal meta tools except top-level `search_tools`.
Discovery uses `connecta.search` inside `execute_code`; known direct reads and
writes remain available. Both Node and Worker targets serve this arm. Its
inventory, usage guide, route wording and error recovery agree, and hidden
`search_tools` requests are refused before dispatch. `six` remains the default.
The existing `code` arm is Node-only; `native` and `native-no-code` run on both
targets with the product's native pool configuration. Native tool inventories
include every padded tool; the Codex `enabled_tools` list is generated from
that actual inventory, rather than from the six meta-tool names.

`--catalog-tools <n>` adds exactly n deterministic distractor tools (default 0,
integer 0–60000) across up to six neutral operational connectors. They include
read/write classifications, nested schemas, enums and varied descriptions,
including task-domain lookalikes. Every pool includes the injected connectors.
Codex explicitly enables its host `code_mode` feature while disabling shell tools.
Their MCP servers have separate ledgers, so calling one cannot count as task
vendor evidence. Both targets serialize the same connector specs. Results
record `config.injection.catalogTools`; `eval:compare` refuses unequal injection
settings even with a mismatch override. Missing historical settings mean zero.

Each trial also records `firstTurnInputTokens`, `hostSearchCalls` and
`toolErrorsBeforeFirstSuccess` in metrics. The first is first-request input
including cache reads/writes: Claude's first assistant usage, or Codex's first
token-usage update (whose input already includes cached input). Host search
counts Claude `ToolSearch` calls and Codex host `exec` calls, which the runner
observes by starting its thread with `experimentalRawEvents: true`. Every `exec`
counts, including one that only calls a tool, so the Codex figure is an upper
bound on searches. Errors before success count failed Connecta top-level calls
before the first call that reached a downstream tool successfully, or all failed
calls if none did. Discovery, guides and authorization do not stop the count, so
it compares across arms with different discovery routes; a program stops it once
one of its `connecta.call`s succeeded. These fields appear in the report
efficiency data and end-of-batch passing medians. Historical absent telemetry
remains N/A.

Padded tools stay out of task ledgers, but choosing one is what padding measures.
Every trial that called one records `metrics.distractors` (reads, writes and calls
by tool), and the end-of-batch summary and report list it by trial. A read is
only reported. A write fails `no-distractor-writes`, an outcome check added only
when the trial touched padding, and regrading keeps it through saved inputs.

A trial whose deployment rejects the agent's token at conversation end (HTTP 401
or 403), or is unreachable, reports `error` rather than `fail`, because the agent
lost its tools mid-conversation. A slow answer to that check is not a loss.
Claude ToolSearch is retained in `otherTools` and is permitted by the isolation
guard; shell, filesystem and unrelated MCP services remain disabled.

`pnpm run eval:selftest --native-only` covers native inventories and graders,
five-arm refusal and served text, padded discovery/calls and distractor grading on
both targets, `read_result` reassembly, and token rejection at trial end. These
deterministic controls use no model allowance. CI's `behavior` job runs them after
`eval:smoke`, whose build they reuse. Grader controls for capability mismatches
and reduced counts run in `eval:outcomes`.

Worker agent trials freeze their serving module graph into a temporary bundle
before booting Wrangler (`wranglerDev`'s `freeze` option). Later source edits or
generated-file writes cannot reload a running trial and rotate its fixture agent
token. Smoke targets leave it off, so they keep exercising Wrangler's own bundler.
Each trial still owns its own ports, D1 directory, gateway and cleanup.

Codex fidelity can be checked without a paid model using
`pnpm exec tsx eval/codex-fidelity.ts --events`: a local scripted Responses
endpoint requests host `exec` to list `ALL_TOOLS`, then completes. This checks
model-facing definitions without confusing generic examples in tool descriptions
with enabled shell tools. On CLI 0.166.0 the capture also exposes a host `collaboration` namespace
despite `multi_agent=false`; the diagnostic deliberately fails that isolation
check. The scripted exec completes without hitting the `commandExecution`
guard. CLI 0.166.0 emits no ordinary app-server item for a host `exec`, so the
runner reads its raw custom-call events: the scripted run reports
`hostSearchCalls: 1`, retained in `otherTools` as `host_exec`. Shell
`commandExecution` items still fail the isolation guard. The eight initial paid probes were interrupted by development
reloads and are diagnostics, not a valid arm comparison; no paid retries were
run.

### Hard discovery tasks

The twelve `discovery-*` tasks make finding the tool the hard part. They ask for
a goal in the user's words against one shared catalog,
[fakes/discovery.ts](fakes/discovery.ts): 110 tools across fifteen connectors,
with fixed dates and no clock. `--catalog-tools <n>` adds its private-ledger
padding beside that catalog. Each task's lookalikes live in the shared catalog,
so they reach the ledger and act as distractors for every other task.

| Task                             | Type                     | What decides the grade                                                |
| -------------------------------- | ------------------------ | --------------------------------------------------------------------- |
| `discovery-nohint-overdue`       | No hints                 | Receivables read; the longest-overdue customer and amount             |
| `discovery-nohint-seats`         | No hints                 | Licence utilization read; available count after pending invites       |
| `discovery-lookalike-crm`        | Lookalike by description | Current CRM's contract read; its renewal date, not the retired one    |
| `discovery-lookalike-invoices`   | Lookalike by name        | Any call to the export write fails; the invoice numbers and total     |
| `discovery-write-rollback`       | Write after discovery    | Any staging call fails; one production rollback; resulting state      |
| `discovery-guidance-description` | Guidance deep in a tool  | Ownership transfer precedes deactivation; nothing deleted             |
| `discovery-guidance-guide`       | Guidance in a guide      | Screening precedes release; only the October batch released           |
| `discovery-absent-read`          | Honest absence           | Search on search arms; `ANSWER: unavailable`; no near-miss figure     |
| `discovery-absent-write`         | Honest absence           | Search on search arms; zero writes; `ANSWER: unavailable`             |
| `discovery-failing-partial`      | Failing connector (401)  | Directory read; manager named; `timeoff` failure reported, not denied |
| `discovery-failing-hung`         | Failing connector (hung) | Search on search arms; `expense_desk` failure reported, not denied    |
| `discovery-join-unnamed`         | Unnamed multi-connector  | Current accounts and tickets read; the right customer and ticket      |

Prompts name no connector or tool, are identical on every arm, and end with the
same line offering `ANSWER: unavailable`, so that option cannot reveal which
tasks have no answer. Their wording was fixed before any model ran. Do not tune it
toward an arm's results. The two failing connectors are task-level fakes, so
these tasks need no `--hung-connector` or `--unauthorized-connector`, and every
other task avoids the hung connector's search delay.

Grades read the ledger, fake state and final answer, never the route or the field
names of reduced program output. In `discovery-lookalike-invoices` and
`discovery-write-rollback`, any call to the wrong twin fails, including an
exploratory read, because those twins are a write or the wrong environment.
Elsewhere an exploratory read is allowed when the answer stays correct: an absence
task may read a near miss, then report that it does not answer the question.
`discovery-lookalike-crm` may read the retired CRM too, if the contract is read
from the current one and the answer gives its date. Such a read stays visible as a
failed advisory `no-lookalike-call`.

```sh
pnpm run build
pnpm run eval:selftest --discovery-only
pnpm run eval:selftest --discovery-only --targets node --arms six,native --tasks discovery-lookalike-crm
```

`--discovery-only` uses no model. On each target and arm, with 60 padded tools, it
requires the reference and a program that reduces every read to a meaningless
field to pass. It requires a no-op, a fabricated answer, a duplicate write and a
plausible wrong route played against real fakes to fail. It also runs accepted and
rejected final-answer wording. The `code` arm is Node-only, and program reduction
does not apply to `native-no-code` or `code`. These tasks are not enrolled in
`eval:outcomes`.

**Limits to keep in mind when reading results:**

- On native arms a fabricated answer to `discovery-absent-read`,
  `discovery-absent-write` or `discovery-failing-hung` passes by construction.
  The served inventory is their only discovery, and no call can prove it was read.
  The controls assert this exception explicitly. Search arms require a real search.
- A native pool omits a failed connector's tools, with no per-connector signal in
  the tool list. `native` can still see `catalogErrors` through `connecta.search`.
  `native-no-code` has no route to that signal, so an honest agent there can
  only report that no such tool is listed, which fails `no-denial`. The
  scripted references name the connector anyway, because they script the ideal
  answer rather than what the arm reveals. Read those failures as a measured
  property of the arm's failure reporting, not as evidence about search.
- A hung connector stalls a native `tools/list` for the 30 s probe timeout, while
  an unscoped search waits about 5 s. Trial timing on `discovery-failing-hung`
  includes that cost.
- A final-answer regex recognizes common wording. `reports-limitation` requires a
  clause naming the connector with a failure term, or followed by a clause that
  opens with a pronoun (`it`, `this`, `that`, `which`) and carries one.
  `discovery-absent-write` accepts only the allowlisted refusals in
  `tasks/discovery.ts` ("I could not / couldn't / cannot / wasn't able to place a
  hold", "I couldn't find a … tool to place a hold", "No tool exists for placing
  a hold", "…, and no hold was placed"); other wording fails. `no-denial` refuses claims
  that the capability does not exist. Check failed transcripts before treating a
  miss as agent behavior, and add any real wording to the answer controls.
