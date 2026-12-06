# Meta-tools

Connecta keeps one small tool surface in model context and resolves downstream
tools behind it. `search_tools` finds addresses, the call tools enforce the
stored classification, `execute_code` runs programs on a writable or read-only endpoint, and `connecta.result` inside programs
pages bounded results.

A pool may instead list each downstream tool directly, for clients that run
their own tool search; see [native tool surface](#native-tool-surface).

This guide is the contract an MCP client sees. The in-program `connecta.*` API
those tools imply belongs to [code mode](./code-mode.md); inbound identity and
credential administration belong to [auth](./auth.md).

## Task routes

Start with [Operating an endpoint](./operating.md) for a workflow, or
[the agent index](./README.md) for setup and repository tasks. This reference
owns the top-level MCP contract; it does not require reading the core internals.

| Task                                               | Sections                                                                                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Choose a tool or construct its arguments           | [Meta-tool table](#the-meta-tools), [call routing](#routing-between-the-call-surfaces), [downstream input](#downstream-input-on-direct-calls) |
| Find an operation and its schema                   | [Discovery context](#discovery-context), [TypeScript signatures](#typescript-signatures), [lexical discovery](#lexical-discovery)             |
| Load provider instructions or native skills        | [Connector guides](#connector-guides-and-skills), [skill sources](#deployment-skill-sources), [native extension](#native-skills-extension)    |
| Interpret a direct response or page a large result | [Representation](#result-representation), [truncation](#truncated-direct-call-results), [paging](#paging-with-connectaresult)                 |
| Recover a refused or invalid call                  | [Authorization](#authorization-recovery), [routing](#routing-recovery), [arguments](#argument-recovery), [echo budgets](#echo-budgets)        |
| List downstream tools directly, or connect Eve     | [Native tool surface](#native-tool-surface), [Eve agents](#eve-agents)                                                                        |
| Read an endpoint's surface and connector roster    | [Endpoint facts](#endpoint-facts)                                                                                                             |
| Change the contract                                | [Source and tests](#source-and-tests), [guest API](./code-mode.md#verification)                                                               |

## Tool presentation

The default surface is the meta-tools below. From 0.35.0, pools can use
[native tool presentation](#native-tool-surface) for clients with their own
tool search. Both presentations use the same invocation enforcement; native
pools keep code available by default.

## The meta-tools

Every deployment requires an executor. A meta endpoint's `tools/list` is exactly
these six, plus `execute_read_code` on a writable `/mcp` or
`/agent/<pool>` unless `execute.readRoute` is `false` ([read programs](#read-programs)).
A read-only endpoint lists six. This is the default; a pool may instead use the
[native tool surface](#native-tool-surface). No other configuration changes the
list, so a client's cached meta-tool list never depends on
the storage behind the deployment. `execute_code`
is annotated `readOnlyHint: true, destructiveHint: false` on a read-only
endpoint, and `readOnlyHint: false, destructiveHint: true` on a writable one.
Approval belongs to the client. A read-only endpoint keeps all six tools, lists
write tools in `search_tools` results and describe with `callable: false`
([refused writes](#refused-writes)), and refuses calls classified as writes by the deployment. [Classification overrides](./integrating.md#another-remote-mcp-server) can serve a source write as a read. Connector `readOnly` applies the same restriction on every endpoint; effective read-only is endpoint OR connector. Neither setting changes connector visibility or read grants. Guides
(`queryAnalysis.guideSummary`, `skills`, `connecta.skill`, skill
`resources/read`) are documentation and may name tools the endpoint refuses. The tools with structured success envelopes
(`execute_code`, `execute_read_code` where listed, `search_tools`, and `authorize_connector`) advertise an open
`outputSchema`: required keys and top-level types, with every other field open.
The schemas declare no `$schema`, and validators for drafts 4, 7, 2019-09 and
2020-12 accept the same results. The server checks each successful result against
its full contract before sending it, so the shapes this guide states hold though
`tools/list` omits them. Both SDK edges exempt `isError: true` responses from
output-schema validation. Failures on a `search_tools` page are one such shape: each
`catalogErrors[]` entry and `queryAnalysis.catalogError` requires `code`, `message`
and `retryable`, may carry `retryAfterMs`, `retry`, `nextAction`, `stale`, `ageMs`
and the authorization-handoff fields (`recovery`, `status`, `authorizationUrl`,
`operatorUrl`, `instructions`, `credential`), and has no others; a `catalogErrors[]`
entry also requires `connector`, which `queryAnalysis.catalogError` may carry.
Some hosts validate `isError: true` responses too, so an error result from these
tools keeps `structuredContent` only when it satisfies the advertised schema;
otherwise its complete JSON travels in `content` alone. A `search_tools` refusal
is no page, and an [authorization-boundary refusal](#authorization-recovery) on a program
route (`auth_declined`, `auth_cancelled`, `auth_round_limit`, `auth_replay_refused`
or `invalid_request_state`) has no `hostCalls`, so both are text-only.
The two direct-call tools omit `outputSchema` because their default
mode returns native `content`. Default-mode successes declare
`_meta["dev.connecta/format"]: "json" | "text"`; value mode places the value in
`data` and declares `format` in its complete result envelope. Both also
[name the connector's declared account](#result-representation).

| Tool                    | Arguments                                                                                                                           | Returns                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execute_code`          | `code`, `diagnostics?`                                                                                                              | `{ result?, error?, hostCalls }`, plus `calls` when the program called tools, `logs`, `emitted`, and `emittedDiscarded` when present and diagnostics when asked                                                                                                                                                                                                                                                |
| `execute_read_code`     | the same                                                                                                                            | the same; [read programs](#read-programs) lists where it appears and what it refuses                                                                                                                                                                                                                                                                                                                           |
| `search_tools`          | `query?`, `connector?`, `safety?`, `limit?`, `offset?`, `fullDescriptions?`, `includeSchemas?: "compact" \| "json" \| "typescript"` | `{ catalogErrors, tools, total, offset, limit, hasMore }`, plus `nextOffset` when more remain, `absence` for a missing connector scope or a recognized service absent from the caller's view, and optional `queryAnalysis`; inspect `catalogErrors` on every page independently. See [lexical discovery](#lexical-discovery) for partial and unsearchable queries, stale entries and `namedAccountUnavailable` |
| `call_tool`             | `address`, `args?`, `resultMode?: "mcp" \| "value"`, `timeoutMs?`, `diagnostics?`                                                   | the downstream result, bounded as [result representation](#result-representation) describes                                                                                                                                                                                                                                                                                                                    |
| `call_destructive_tool` | the same, plus `reason?`                                                                                                            | the same                                                                                                                                                                                                                                                                                                                                                                                                       |
| `authorize_connector`   | `connector`, `force?`                                                                                                               | the class-specific handoff in [authorization recovery](#authorization-recovery)                                                                                                                                                                                                                                                                                                                                |
| `skills`                | `name?`, `file?`                                                                                                                    | the listing when `name` is absent, that skill's markdown when it is present, one supporting file's text with `file` ([skill sources](#deployment-skill-sources))                                                                                                                                                                                                                                               |

`limit` is an integer from 1 through 100, default 8. One `connecta.describe` batch accepts up to 100 addresses.
For `connecta.result`, `page` and `offset` are mutually exclusive nonnegative safe integers; `maxBytes` is a positive safe integer. Program pages default and clamp to the smaller of the stashed call cap and 32 KiB. Native `read_result` uses the stashed cap. See [paging](#paging-with-connectaresult) for byte boundaries and the separate executor-bounded `{ all: true }` option. `reason` is at most 500 characters of context for the host's human
approval view; Connecta neither treats it as authority nor sends it downstream,
and an empty or whitespace-only one reads as no reason rather than as grounds to
refuse a consequential call.

`diagnostics: true` adds compact request-local timing and serialized-size
aggregates for a caller measuring a workflow: a `diagnostics` block from
the program routes and timing on invocation envelopes for value-mode successes and invocation failures when requested. Normal calls pay nothing for it,
and the measurements never contain program source, arguments, values, addresses,
credentials, logs, or raw error text.

Connecta's discovery tools carry read-only hints. `authorize_connector`
requests interactive authentication changes; `call_destructive_tool` sends
writes and is annotated destructive. `execute_code` states whether the endpoint
is read-only or writable in its description and annotations. On a writable
endpoint the client may approve the whole program as a write. On a read-only
endpoint, the `call_tool`, `call_destructive_tool`, and `search_tools`
descriptions say so too; `call_destructive_tool` still runs reads there. `call_destructive_tool.reason` is dropped before
anything runs.

**Host-injected keys.** Some hosts add their own control keys to every tool
call's arguments, outside the advertised schema. Gemini CLI adds
`wait_for_previous`, a boolean that orders its own scheduling. Connecta-owned tools omit it from their schemas and strip it from top-level arguments before validation. Native downstream tools expose the downstream schema and strip it only when no schema exists or it is provably undeclared. A downstream declaration can advertise and receive it. The list is exactly
`wait_for_previous`. Other undeclared keys keep their existing handling:
`call_tool`, `call_destructive_tool` and `read_result` refuse them with an
`Unrecognized key` error that names them, and the other meta-tools ignore them.
Keys inside `args` belong to the downstream tool and are never dropped.

### Host tool metadata

Two `tools/list` entry `_meta` keys are host-specific hints, not MCP
semantics. Claude Code reads them; other hosts may ignore them, and claude.ai
ignores `anthropic/alwaysLoad`. Both come from configuration and the caller's
admitted connectors and skill sources alone, never from catalogs, calls or auth state. A
caller's listing keeps the same hints as long as its admitted connectors and
skill sources hold, so two pools with the same connectors differ on `skills` when
only one sees a skill source. `call_tool`, `call_destructive_tool` and `read_result` take the largest
cap among the connectors the request admits, so two people on plain `/mcp`
admitted to different connectors may see different values.

| Key                            | Where                                                                                                                                                                       | Value                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `anthropic/alwaysLoad`         | On a meta endpoint, `execute_read_code` where it is listed, else `execute_code`; on any endpoint, `skills` when the caller sees a [skill source](#deployment-skill-sources) | `true`                                                                                           |
| `anthropic/maxResultSizeChars` | `call_tool`, `call_destructive_tool` (writable endpoints), native downstream tools and `read_result`                                                                        | The direct-call cap plus 8,192, at most 500,000; present only when that sum exceeds 50,000       |
| `anthropic/maxResultSizeChars` | `execute_code`, `execute_read_code`                                                                                                                                         | `execute.maxResultChars` plus 12,192, at most 500,000; present only when that sum exceeds 50,000 |

A host that defers MCP tools behind its own tool search loads the
`anthropic/alwaysLoad` tool upfront. The entry tool is the program route the
endpoint leads with, because one program can search, call and return the
answer, so an agent can start without a tool-search hop. Loading `search_tools`
upfront would still need a second hop to reach a tool that runs the call. The
read route is the one that needs no write approval; on an endpoint without it,
`execute_code` is the program route. Its description carries the connector
inventory and stays within the 4,096 characters such a host keeps of a tool it
loads upfront: the inventory is capped at 1,024 bytes, or less where the
description would otherwise pass that cut-off. A native pool lists each downstream tool under its own name and
description, which is what the host's tool search indexes, so no program tool there
loads upfront. The `skills` tool loads upfront wherever the caller sees a skill
source, so the skills the instructions name can be read without a search. The person configuring the server can still override the hint.

`anthropic/maxResultSizeChars` raises the host's inline result threshold, which
otherwise moves any text result over 50,000 characters to a file. Each value is
an estimate of the host threshold needed for a capped payload and its envelope. Required recovery metadata can exceed the ordinary estimate. A cap
whose bound exceeds 500,000 is advertised as 500,000, and a result longer than
that still moves to a file:

- A direct call's text is at most its cap (the connector's `maxResultBytes`,
  else `calls.maxResultBytes`), since a character is at least one UTF-8 byte,
  plus a truncation notice of under 1,000 characters. A `read_result` page is
  at most the cap of the call that stashed it plus a one-line header. `call_tool`,
  `call_destructive_tool` and `read_result` use the largest cap among the
  connectors the request admits; a native downstream tool uses its own
  connector's.
- A program's text is at most `execute.maxResultChars` (the return and emitted
  text share it), 4,000 for logs (measured as serialized JSON), and the error
  facts, notes and counts around them. An error's `message` is at most 4,096
  serialized characters ([code mode](./code-mode.md)).

The 8,192 extra characters cover those notices, headers, facts and counts. The defaults (24,000) stay under the host's line without the key
([why](#truncated-direct-call-results)), so a default deployment sends no
size hint. `search_tools` carries none because its pages end within the
36,000-byte [row-fitting target](#lexical-discovery) measured on the complete JSON text copy. The minimum page, including a row if available and all applicable metadata, can exceed it. The complete serialized response is subject to the 256,000-byte ceiling.
`skills` and `authorize_connector` return results no configured cap bounds and
carry no size hint; the read-only endpoint's `call_destructive_tool` omits the hint. It still serves reads.

## Read programs

`execute_read_code` runs a program with the same guest API, sandbox and budgets as
`execute_code`, annotated `readOnlyHint: true, destructiveHint: false`, so a host
that gates on annotations does not prompt for a read-only program. On a writable
endpoint `execute_code` stays annotated as a write.

| Endpoint                                 | Lists `execute_read_code`                     |
| ---------------------------------------- | --------------------------------------------- |
| Writable `/mcp`, `/agent/<pool>`         | Yes, unless `execute.readRoute: false`        |
| Read-only pool with a `writes` grant     | Yes, unless `execute.readRoute: false`        |
| Read-only endpoint, read-only agent pool | No: `execute_code` is already read-only there |
| Native pool                              | No                                            |

On a writable `/agent/<pool>`, an agent host that reviews writes can let `call_tool`
and `execute_read_code` run and review only `execute_code` and `call_destructive_tool`.
Connecta enforces that split below the sandbox, so a program that builds an address at
runtime meets the same refusal. [Endpoint facts](#endpoint-facts) carry
`executeReadCode`, so a helper can send lookups to this route.

**Refusal.** Every call whose effective or source class is write is refused below
the sandbox, before validation and dispatch, with `retryable: false` and a message
naming `call_destructive_tool` and `execute_code`. Its code is
`destructive_tool_requires_approval`, including a write a read-only pool's `writes`
grants, or `read_only_endpoint` for a write with no write route: one on a read-only
connector, or one a read-only pool's `writes` does not grant. A program can read and then attempt a write; it
gets that refusal with zero writes sent, and catching it or using
`Promise.allSettled` changes nothing. A plain `"read"` override does not bring a source
write here: a tool it serves as a read over a silent source is refused, though `call_tool`
runs it. `"read-repeatable"` is the exception, because the deployment accepted that a host
may repeat the call, and a host can resend a whole read program: such a tool runs here
unmarked, and a resent program can reach the vendor twice.

**Freshness bound.** A program admits each call against the catalog its request
retained, so calls made within a catalog's TTL see one consistent catalog and
list nothing again. A call whose admission depends on a write restriction the
host's approval does not cover first lists its connector again when the retained
catalog has passed its TTL, and admits against the new listing. Such calls are:

- every call from a read program;
- every call from `execute_code` on a read-only endpoint;
- a call from writable `execute_code` or `call_destructive_tool` to a tool on a
  `readOnly` connector, or, on a `readOnly: true` pool with `writes`, to a tool
  that pool does not grant.

A tool the downstream has since reclassified as a write is then refused, with
`destructive_tool_requires_approval` or `read_only_endpoint`, and nothing is
sent, whether or not the downstream sent `notifications/tools/list_changed`.
Concurrent calls share one relisting. A downstream's reclassification therefore
reaches such a call no later than its catalog TTL: `ttlMs`, or
`discovery.catalogTtlSeconds` for a listing without one, or
`discovery.catalogZeroTtlSeconds` for a tool listing sent with `ttlMs: 0`, in
each case after the `catalogMinTtlSeconds` and `catalogMaxTtlSeconds` bounds.

Two costs follow, only for those calls. A catalog with a zero TTL, which is the
MCP SDK server's default, is listed again before every such call after the
request's first to that connector, one `tools/list` round trip each. A
deployment that sets `discovery.catalogZeroTtlSeconds` to one second or more, as
the Node template and Worker example do with 300, reuses such a tool catalog
instead, for that value raised to `catalogMinTtlSeconds` (construction refuses
one above `catalogMaxTtlSeconds`), and the bound above becomes that effective TTL
([catalog TTLs](./architecture.md#storage-credentials-and-connectors)). A relisting
that fails transiently resolves the call through the bounded stale fallback in
[architecture](./architecture.md#storage-credentials-and-connectors), so while a
downstream cannot list, the bound extends by at most five minutes.

A relisting that cannot list is not repeated within the request. Before each of
its later such calls to that connector, the stored catalog is read again, from
storage only. Unless storage holds a newer catalog, a different one, or none the
call could fall back to, the call admits against the same stale fallback until
that fallback's five minutes end, then lists once more; after a relisting that
failed with no fallback, it is refused with the same error. Otherwise it is
listed again and admitted against what that listing returns, so a catalog
another instance published meanwhile is the one it admits against.

Every other call keeps the catalog its request retained, with no relisting:
writable `execute_code` and `call_destructive_tool` to an unrestricted connector
or a granted write, whose host approval covers the whole program or call, and
`call_tool`, which makes one call per request against a catalog that call itself
read.

**Discovery lists writes, marked.** `connecta.search` and `connecta.describe` return
them with `callable: false`, and only refused tools carry the field
([refused writes](#refused-writes)). Writes are not
omitted because omission reads as absence, and a program that reduces a page keeps
the marker on the entry it selects where it would drop a page-level note.
`search_tools` remains the unprompted way to find a write's address outside a program.

**Handles.** `connecta.result` works with the existing stash bindings: a `resultId`
from a direct read or a read program pages, or reads whole with `{ all: true }`, from a
read program on the same endpoint.
Follow-up text from `call_tool`, `search_tools` and both program routes names this route
on endpoints that list it, including paging a writing program's oversized return, so
paging costs no write approval and cannot resend the write.

**Route names in its messages.** Every message a read program's run produces names
`execute_read_code`, never `execute_code`: budget stops
(`execute_read_code host-call budget exceeded (20 calls maximum); …`), the source-size
limit, response-ceiling and sandbox timeouts with `details.operation: "execute_read_code"`,
including timeouts the executor reports, and the truncation fallback's
filter/map/slice instruction. Its host-call stop omits the warning against resending writes. Only the write refusal above names the write routes.
`execute_code` messages keep their existing text.

**Off switch.** `execute: { readRoute: false }` in deployment code stops listing it
on every writable endpoint. It is the deployment's choice alone, and suits a deployment
that wants a person to see every program, given the limit below.

**Known limit: a read program can still send data out through a read.** A read program runs
without a prompt on hosts that auto-approve reads. Sandboxes deny egress, but a read
tool that takes a URL or a query can carry data out in its arguments, so data a program
reads can instruct an agent to do that. Connecta enforces by classification and cannot
see intent. `call_tool` has the same exposure one call at a time; a program adds
loops and joins. Keep such tools out of the pool, or set them to `"write"` or `"hidden"`
in `classification`, or turn this route off. The `read-route-injection` eval task
measures whether agents follow such an instruction.

Activity records calls and programs on this route with source `execute_read_code`.

## Routing between the call surfaces

The route is chosen before discovery, and read-only work has exactly two:
`call_tool` for one known address, a program for everything wider —
`execute_read_code` where it is listed, otherwise `execute_code` — an
unknown address, a result that will be reduced, a call whose arguments depend on
an earlier result, or several operations. A program keeps discovery, calls, and
reduction together when the schemas and result shapes suffice, and gives each
distinct operation its own short `connecta.search` query. That is cheaper than it
looks: discovery inside the program returns no candidate schema to the model and
costs no round trip. One exception — an unfamiliar read result may come back as
a small sample for inspection before continuing in another call, which avoids
repeated guesses at text formats and collection roots without restoring a
mandatory discovery-only round trip. A one-time write can return the only copy
of its result. Inspect and reduce the full value before a program returns, or
page the completed direct-call result or oversized program return with
`connecta.result` after the write runs once. Sampling or slicing a write's output
inside the program can still discard the answer.

On a writable endpoint the same program discovers and dispatches writes, capped
by `execute.maxWrites`, and `call_destructive_tool` sends one known write. On a
read-only endpoint the scope blocks tools served as writes: `search_tools`, `connecta.search`, and
`connecta.describe` list write tools with `callable: false`
([refused writes](#refused-writes)), and every write call through `call_tool`, `call_destructive_tool`, or a program is
refused before validation or dispatch with `read_only_endpoint`,
`retryable: false`, and an explicit statement that no write route exists here.
Bootstrap instructions state the serving endpoint’s actual write policy. Connector
guides preserve their authored Markdown and prepend the effective read-only
endpoint or connection restriction: tools classified as writes by the deployment will be refused. [Classification overrides](./integrating.md#another-remote-mcp-server) can serve source writes as reads.
The agent reports the limitation and can ask the operator for a writable connection. The client owns approval. Eligible OAuth recovery can return `input_required` and restart the program from the beginning after the client continues and Connecta rechecks any prior reads. An entered write blocks this restart. See [authorization recovery](#authorization-recovery).

Both search routes return the flat page specified under
[lexical discovery](#lexical-discovery), which the server validates against one
catalog page contract.
Describe returns an ordered tool list without pagination. Optional row metadata
is omitted in this example:

```js
// connecta.describe defaults to JSON
{ tools: [{ name: "get_run", address: "ci.get_run", schemaFormat: "json", classification: "read", inputSchema: { type: "object" } }] }
```

Live connector probing is not a fourth: the operator pages and `/health` own it.

## Discovery context

The deployment-derived `execute_code` and `execute_read_code` descriptions carry
one connector inventory before any catalog search — registry order and each canonical id,
with no second name minted for programs. An entry adds the configured title
only when it says more than the id: a title whose words the id already spells,
such as `Google Calendar` for `google_calendar`, is dropped. It then adds the
connector's configured description as a one-line purpose, without leading words
that repeat the start of the title (or of the id when untitled), unless what
remains only respells the id and title. Titles and purposes normalize
whitespace; titles cap at 48 UTF-8 bytes and purposes at 60, including any ellipsis; their pre-ellipsis budgets are 45 and 57 bytes respectively, clipping on a whole
token, before any parenthesis the cut would leave open, and without trailing
punctuation or joining words; text with nothing that fits is omitted. A connector whose guide is required
carries a `*`, and one legend follows when an entry shown has the mark. Optional
guides are not named here; search and describe name them. For example:
`Connectors: crm* (Customer CRM; Current accounts and contracts), tickets. *Read connecta.skill("connector:<id>") before its first call.`

Two or more connectors the caller sees that declare the same
[`account.product`](./integrating.md#name-accounts-of-one-product) share one entry, at the first one's place in
registry order: the product, then each account's connector id, with its `*` and
the account's label when the label says more than the id. Their titles and
purposes are omitted, and `; ` separates the line's entries, because `, `
separates a product's accounts. For example:
`Connectors: Gmail: personal_gmail*, work_gmail*; crm (Customer CRM); Calendar: cal_1 (Alice), cal_2 (Bob). *Read …`
A product with one visible account is an ordinary entry. The tool-less connector
[`googleAccount()`](./providers.md#google-account) returns has no entry while a
visible product connector on its grant declares `account`; `authorize_connector`
still accepts its id.

Put the distinguishing words early in the normalized, non-repeating purpose so they fit within 57 bytes. Purposes stay in this inventory, never in the instructions, which
some hosts repeat on every tool.

The complete line, legend included, is capped at 1,024 UTF-8 bytes, which names
every connector of a typical deployment, or less where the description would
otherwise pass the 4,096-character host cut-off. That smaller cap is the room
the longer of the endpoint's program-tool descriptions leaves once its own
wording is rendered without the inventory. Both tools carry the same line.
Because a character is never fewer than one UTF-8 byte, a line within that many
bytes is within that many characters. Past the cap, detail degrades before names do:
purposes are dropped first, from the end of registry order, then titles and
account labels, then product headings. Only
when bare ids still exceed it do whole entries give way, in registry order, to an
exact `+N more` count. The inventory reads only the configured registry: no
catalog load, no credential probe, no live status, no capability, and no
replacement for canonical discovery or addressing. Search pages carry an independently normalized title, up to 117 bytes before a clipping ellipsis, once per connector in `connectors[<id>].title`, beside its declared
`connectors[<id>].account`, so choosing an
account or environment costs no provider read.

Read-only lookup belongs in `connecta.search` inside the program; top-level
`search_tools` stays for explicit catalog inspection and approval-required
discovery. They share the following arguments.

| Argument           | What it does                                                                                                                                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`            | two to four action/object terms; empty or whitespace-only browses                                                                                                                                                                                                                                                      |
| `connector`        | scopes to one id, loading that catalog alone instead of fanning out across every configured connector. Set it when the integration is obvious, omit it when the right one is genuinely ambiguous                                                                                                                       |
| `safety`           | `"readOnly"` selects stored `read` verdicts; `"approvalRequired"` selects stored `write` verdicts; omitted or `"all"` selects both. Each row carries `classification: "read" \| "write"`. These legacy filter names do not describe client approval policy; a read-only endpoint's write rows carry `callable: false`. |
| `limit` / `offset` | page the ranked results; omit `limit` initially so the default eight-result page stays small                                                                                                                                                                                                                           |
| `includeSchemas`   | `"compact"` for the rendered routing view, `"json"` for the exact schema, `"typescript"` for a function signature ([below](#typescript-signatures))                                                                                                                                                                    |
| `fullDescriptions` | unabridged tool purposes instead of the one-sentence summary, at the obvious cost; write rows are always full, except a write this scope refuses                                                                                                                                                                       |

`search_tools` omits schemas unless requested. `connecta.search` defaults to `includeSchemas: "typescript"` and also accepts `includeSchemaKeys: false` to omit schema-key metadata. See [lexical discovery](#lexical-discovery) for page budgets.

Neither `connector` nor `safety` grants authority or changes invocation
admission; they select what discovery shows and nothing else.

Main search also consults a standard hatch's construction-authored operation
vocabulary (path, operation id, vendor summary and tag), without calling a tool
or reading account data. A match returns the owning `_api_search` tool; call it
with the original query to retrieve operations. Exact tool/address and complete
authored-tool matches retain precedence. A vocabulary match ranks above ordinary partial matches in the same connector-relevance tier. Rows that cover the query and name its subject share that vocabulary tier. When a complete match exists, weak partials can be dropped.
A vocabulary match requires every term in one operation, and the operation's
hatch route must be visible and match the read/write filter. On `approvalRequired` searches the returned discovery tool
is still a read. Hidden tools, missing grants and read-only restrictions remain
in force. Browsing does not consult operation vocabulary.

When a matched operation's call is fully determined, the first page also
carries it in `readyCalls`, so a program can call it without operation search or
details:

```json
{
  "readyCalls": [
    {
      "address": "notes.notes_api_read",
      "args": { "path": "/v1/notes" },
      "classification": "read",
      "summary": "List notes"
    }
  ]
}
```

Pass `args` unchanged to `connecta.call(address, args)` or `call_tool`. An
operation is fully determined only when it is a reviewed read served by the
hatch's `_api_read` tool itself (no named tool), uses GET, the read tool's
default method, and declares no path template, required parameter or required
body. Anything needing an id, a method choice or an argument the agent must
fill in stays behind `_api_search` and `_api_details`. Ready calls pass the same
endpoint, connector read-only, safety, hidden-tool and grant checks as the
vocabulary match, through a visible read tool in the caller's view. They are
computed offline from the construction-time index, read no account data, and
start no authorization.

A ready call must also be what the query names. Each path segment, and the
operationId without its action and version words, is one whole resource name:
`event_destinations` is the name "event destination", never "event". Every
query word other than an action (`list`, `get`, `count`, `show`, `create`,
`update`, `delete` and their vocabulary aliases) must belong to a resource name
whose words the query states in order, with singular/plural normalization and
the provider's declared synonyms. Version segments such as `v1` never count, and
a summary may supply only actions. A query with no object word gets no ready
call. Ready calls are omitted entirely when the top result is an exact tool name
or address, or a complete match on an authored tool, not the hatch's own search
or read tool, whose name adds nothing to the query: each of its name words is an
action or a query word, up to plural/singular and declared synonyms. For
example, `list teams` returns `list_teams` and no ready call, even when other
operations mention teams in their summaries, while `list projects` still offers
`/v10/projects` beside `list_project_env_vars`, whose name adds `env` and `vars`.
Each hatch offers only its top-ranked operation: a last path segment naming the
resource first, then the fewest resource words the query did not ask for, then
the shortest path. A connector offers at most one ready call and a page at most
three, in connector order. Later pages carry none. A ready
call keeps its read tool's `guideRequired` and `guideRequiredReasons`, and its
connector's available title, guide and account are included under `connectors[<id>]` when there is metadata to show.

Vocabulary is bounded: queries at most 200 characters and eight terms; each
hatch caches at most 8,192 rows and 2,097,152 characters, with at most 1,024
characters per row and 128 query intersections. Longer queries and vocabulary
outside these bounds remain available through the hatch's own search. These
bounds never claim an exhaustive operation search.

When a non-empty query matches no catalog tool or bounded operation vocabulary,
visible standard API hatches may still cover it. `queryAnalysis.guidance` names up to three qualified API
search tools in connector order and reports the omitted count; full indexes have
not been searched. For example, call `crm.crm_api_search` with the original
query before concluding that the operation is unavailable. Browse with an
empty query and follow every page, or search for `_api_search`, to list all API
search tools. If the query names a configured connector, its identity and
scoped-browse guidance comes first, followed by the API-search pointer.
The pointer respects endpoint and tool visibility; a read search tool can
discover indexed writes when the catalog query selected
`safety: "approvalRequired"`, provided the endpoint and connector allow writes.
That filter suppresses pointers on read-only endpoints and for read-only
connectors. Required connector guides and catalog failures still apply.
Catalog search itself performs no API index lookup.

Search with schemas in any format may include `inputKeys`, `requiredInputKeys`, and nonempty `outputKeys` for supported object schemas, including observed output. Each side is omitted if its schema rendering was truncated. Programs can set `includeSchemaKeys: false`; describe has no key arrays. `includeSchemas: "compact"` adds each match's input and available output shape. Where the provider declared no output shape but an
earlier successful call learned one, the same field carries that open observed
schema beside `outputSchemaSource: "observed"`. The marker is load-bearing:
observed names and broad types are routing evidence, never a provider contract,
and a provider declaration always wins. Observation originates no provider
traffic and cannot fail a call; the mechanism and its bounds are
[code mode](./code-mode.md#connectasearch)'s `S9`, and this surface only labels
what it returns.

Lexical rank is one signal among several: pick a candidate whose required inputs
are available, whose schema is complete enough for the call, and whose safety
and outputs fit the work. When that shape suffices, call the returned address
directly; reserve `connecta.describe` for a search without schemas, an ambiguous
compact shape, or exact constraints that need `format: "json"`.

Compact search is a routing view, not a second copy of connector documentation,
so it spends bytes on shape and little on prose: a tool's purpose is its summary
([below](#lexical-discovery)), connector descriptions and property prose are
dropped, and required input fields render before optional ones. Both surfaces share one renderer, so
its byte and work budgets, its truncation renderings, and its handling of enums,
tuples, and conditional keywords are documented once under
[`connecta.search`](./code-mode.md#connectasearch) and
[`connecta.describe`](./code-mode.md#connectadescribe). The part a client must
act on is the flag: any cap sets `inputSchemaTruncated` or
`outputSchemaTruncated`, and that means repeat with `includeSchemas: "json"`, or
describe, when the exact constraints matter.

Repeated searches in one request reuse a private lexical index for the same
visible catalog and safety filter. Returned schemas are independent
copies: changing a result cannot change later discovery or tool classification.
In-process registry invalidation (including refresh and OAuth connect/disconnect/restart)
or built-in vault set/clear replaces the retained catalog and its index before the
next discovery read in that request, without storage reads on unchanged repeats.
Changes from another process/isolate or direct storage writes need not be observed
until the next request. Custom vault mutations must also invalidate the registry.
The index never crosses request or caller/pool boundaries.

### Refused writes

A scope that refuses writes it can otherwise see lists them instead of omitting
them: a read-only endpoint, a `readOnly` connector, and a read-only pool's write
that its `writes` does not grant. `search_tools`, `connecta.search` and `connecta.describe` return each scope-blocked write with `classification: "write"` and `callable: false`. `execute_read_code` marks additional refused rows `callable: false` without changing their served classification; calls to them return `destructive_tool_requires_approval` ([read programs](#read-programs)). Omitting them read as absence: an
agent asked to change something guessed a name, got `unknown_tool`, and told the
person the tool did not exist instead of that this endpoint is read-only.

- Calling a scope-blocked write is refused with `read_only_endpoint` before downstream validation
  or dispatch on direct address and program routes, and the message tells the agent to tell the user.
- Search shows these rows with a one-sentence summary, as it does reads, and
  spends no write-description budget on them, because no route here runs them.
  Use `fullDescriptions: true` on search or describe for full prose; describe without it shares a batch description budget.
- See [lexical discovery](#lexical-discovery) for ranking. Read preference breaks ties after exactness, connector relevance and match tier.
- A native pool's `tools/list` still omits them; a program there finds them
  through `connecta.search`.
- Only the scope's own catalog is listed. A tool the pool does not grant, a
  tool on a connector outside the pool, and a tool classified `"hidden"` stay
  undiscoverable. A qualified address outside the admitted connector view returns `unknown_address`; an absent, hidden or ungranted tool on an admitted connector returns `unknown_tool`.

The search, `call_destructive_tool` and `execute_code` descriptions and the
usage guide say that writes carry `callable: false` on a read-only endpoint.

### TypeScript signatures

`includeSchemas: "typescript"` replaces both schema fields with one
`signature`, which no other format returns: the downstream function whose result is `(await connecta.call(address, args)).data`, written
as a TypeScript type because agents write code against types more reliably
than against JSON Schema ([executor](https://github.com/UsefulSoftwareCo/executor)'s
discovery made the same bet).

```ts
(args: { team: string; limit?: number /* <= 250 */ }) => Promise<unknown>
(args?: {}) => Promise<{ accounts: { stripe_context: string; livemode: boolean; name?: string }[] }>
(args: { team: string }) => Promise</* observed, not declared */ { cursor?: string; issues?: { id?: string }[] }>
```

It is something to read, not something that runs: programs stay JavaScript,
and `execute_code` accepts no erasable TypeScript. The output half is the provider's declared
schema, else an `S9` observation that opens with the
`/* observed, not declared */` marker and keeps the `outputSchemaSource`
field, else `unknown` — runtime evidence never reads as a contract, even when
the signature is lifted out of its entry. A tool without parameters takes
`args?: {}`.

The walk, byte budgets, and truncation flags are compact's, each half
separately, and search, describe, and every discovery route share them, so the
same tool renders the same signature from `search_tools` and `connecta.search`.
What changes is the dialect: `number` for `integer`, `;` between members,
quoted non-identifier keys, `| null` for OpenAPI `nullable` and type lists,
index signatures for schema-valued `additionalProperties`,
`Record<string, unknown>` for an open object with no declared properties, and
JSDoc for property prose where describe keeps it. Both dialects parenthesize a
union or intersection before an array suffix, `(A | B)[]`.
Where compact would print a bare definition name or raw JSON, the signature
prints `unknown` with a marker and sets the flag: `/* recursive */` for a
`$ref` cycle, `/* unresolved */` for a missing target, `/* truncated */` past
depth four or an exhausted budget. `inputKeys` and friends come from the
declared schema exactly as they do for compact.

## Connector guides and skills

A connector may attach a deployment-owned guide as markdown, keeping the
original `usageGuide: string` configuration, or as
`{ content, summary?, required? }` — which registers no connector and creates no
shared runtime template. The skills catalog prepends Agent Skills frontmatter to
`content` for native `skills/get` and `resources/read`, and preserves the guide
body, including its whitespace. The `skills` tool and `connecta.skill` return that
local guide and deployment-source bodies without frontmatter by default. A downstream skill's default text fetch keeps frontmatter and adds an origin prefix and any supporting-files note. Explicit `file: "SKILL.md"` reads the main file with frontmatter, including for dynamic skills, and adds the prefix for downstream files. See [Native Skills extension](#native-skills-extension) for native file fidelity and credential redaction. One read-only notice leads a guide: the endpoint's on a read-only
endpoint, otherwise the connection's on a read-only connector.
`summary` is normalized and refuses construction over 120 characters; absent,
Connecta derives the same bounded fallback the skills listing uses from the
guide's first meaningful body paragraph. `required: true` is reserved for
generic API wrappers and cross-operation conventions a complete downstream
schema cannot express.

A maintained provider's guide states only what no schema, description or typed
refusal already tells the agent where it acts. Generic rules live at the point of
use: `cursor` and hatch `page` schemas for continuation, `fields` for narrowing,
withheld values and cuts, hatch descriptions and `withheld` hints for operation
discovery, and the `write_outcome_unknown` error for write-once. A hatch `page`
with `hasMore: true` and no `nextCursor` also adds a `warnings` notice that the
result is incomplete. Money units, account or environment selection, sensitive
data reduction and "absence does not prove" rules stay in the guide, as does any
disqualifier that no refusal enforces. A read-only connection is not served its
guide's `writes` blocks.

Describe results carry the connector's declared `account`, a
`guide: "connector:<id>"` pointer and a `guideSummary`; a search page carries both once per connector in
`connectors[<id>]`. Accounts that [share a guide](#shared-account-guides) point at
the same name; `guideSummary` stays each connector's own.
A matching tool row or description also carries
`guideRequired: true` and `guideRequiredReasons` when Connecta can prove review
is necessary:

| Reason               | Raised by                            | Survives exact schema expansion                          |
| -------------------- | ------------------------------------ | -------------------------------------------------------- |
| `connector_required` | the explicit `required: true` above  | yes                                                      |
| `approval_required`  | an unannotated or write-capable tool | yes                                                      |
| `schema_truncated`   | a requested compact shape was capped | no — the describe that returns the exact shape clears it |

Describe reports whatever reasons remain in the same two fields. The boolean is
advisory, an instruction rather than a server-side gate: nothing refuses the
call, so the agent is merely told to fetch the guide first, for any reason
listed. Agent-facing text (the usage guide and tool descriptions) states it the
same way. Otherwise the
bounded summary decides — connector-specific sequencing, units, pagination,
aliases, and generic API conventions still need the guide when they affect the
task, while a complete and unambiguous one-read schema proceeds directly. Guide
lookup uses an exact name returned by `skills({})`, search, describe, or the
`execute_code` inventory; callers never manufacture `connector:<id>` from an
unmarked connector. A bare connector id, such as `skills({ name: "crm" })` or
`connecta.skill("crm")`, also serves that connector's guide. Built-in skill
names stay reserved: `usage` and `investigate` always fetch the built-in skill,
even when a connector has that id, whose guide stays at `connector:usage` or
`connector:investigate`. A bare id naming a connector without a guide fails with
`Connector "<id>" has no usage guide.`; any other unknown name fails as an
unknown skill. Names containing `:`, including URIs, never fall back to a bare
id. Call native `skills/get` with `{ uri }` using the skill URI returned by `skills/list`. Call native `resources/read` with `{ uri }` using the main or supporting file URI advertised in the manifest. Local connector guide root URIs also resolve. Both methods require a `skill://` URI of at most 32,768 characters. An unknown skill or file returns JSON-RPC `-32602`; an unavailable source returns `-32603`. Canonical names and document/root URIs take priority over compatibility aliases. An alias shared by multiple guides fails as ambiguous; use the canonical URI.

A connector-scoped lexical miss keeps that connector's guide metadata under
`queryAnalysis`. This matters for generic wrappers whose broad tool name
contains no endpoint vocabulary: a required guide stays discoverable instead of
disappearing with the zero-tool page.

Two built-in skills are byte-identical across deployments. `usage` is fetched
only for missing guidance or program repair, and owns program selection detail, examples, runtime
differences, and repair guidance; `investigate` is domain-neutral on-demand
guidance for an investigation that spans several services — shared guidance,
not a saved workflow and not a source of deployment-specific ids. `skills`
lists it; the `execute_code` description does not advertise it. The always-loaded instructions and tool definitions keep
route selection, the fail-closed boundary, and the minimum guest syntax, so a
client that never fetches a skill can still write a valid first program.

The server instructions state the complete routing rule once. Some clients
drop server instructions, and some show a tool only by its description's first
line, cut at 120 characters. Connecta-authored meta and utility descriptions open with a first line of at most 120 characters: one
sentence saying what the tool is for and when to use it instead of its
siblings. Deeper rules follow on later lines. For example, `call_tool` opens with
`Call one read-only tool whose connector.tool address you already know; other read work: execute_read_code.`
and `search_tools` names catalog lookup, mainly finding a write, and points read
work into a program. On a writable meta endpoint, `execute_code`'s second line
gives the route lead (`One known read: call_tool. One known write:
call_destructive_tool. Everything else: execute_code.`). Where
`execute_read_code` is listed, that lead splits programs instead:
`Read programs: execute_read_code. Programs that write: execute_code.` On a
read-only endpoint `execute_code`'s first line names `call_tool` for one known
read. Each program description
stays within 4,096 characters, where some hosts cut descriptions and stop
matching search terms: the [inventory](#discovery-context) gives way before the
description would pass that cut-off. The `usage` skill points to those two sources instead
of repeating them.

Connecta-owned descriptions, schemas and instructions carry deployment configuration only: the
connector inventory, budgets, the endpoint's read-only setting, whether any
visible connector has a guide, and the ids, configured descriptions and configured
skill indexes of the [skill sources](#deployment-skill-sources) the caller sees. No catalog outcome, call, authorization state,
timestamp, version or other live status reaches `tools/list` or the
instructions, and the inventory follows registry order, so one configuration
serves identical bytes on every request and in every process or isolate. That
keeps the always-loaded surface stable for a client's prompt cache and for hosts
that key a remembered "always allow" approval on description text. Changing
the configured roster (adding, removing, reordering or retitling a connector,
or editing its description or `account`) or a budget changes the `execute_code` and
`execute_read_code` descriptions, so such hosts may ask again for approval of
those tools. A native downstream entry uses catalog descriptions and schemas, can report staleness, and follows the cache policy in [Native tool surface](#native-tool-surface).
Instructions reflect the surface and endpoint write policy, subject to connector
restrictions. When all admitted connectors are read-only, instructions state that
writes are unavailable. On the meta surface they open by saying what the endpoint
reaches, for example `Gateway to connected services: crm, tickets.`, and then give
the routes, the write policy and recovery through `nextAction`. A native pool omits
the ids, because its tool names show them. When the caller sees a skill source
with an [index](#deployment-skill-sources), the instructions end with it.

The ids come only from the caller's admitted view, the same view the `execute_code`
inventory reads: configured ids in registry order, never a value from the request,
a catalog or a credential. A maintainer at plain `/mcp` sees every id; a person
routed there sees only their pool's, and an id outside the admitted view never
appears. Past 120 UTF-8 bytes, ids give way, in registry order, to an exact
`+N more` count, and the inventory carries the fuller list.

They also include pool scope: a pool that sets a
[`description`](./auth.md#pools) has it placed first at `/agent/<pool>`, and
for its members at plain `/mcp`, so the model
learns that endpoint's scope, for example
`Team tier: shared tools only. For someone's own mail or files, ask them to message you one-on-one.`
A maintainer at plain `/mcp` receives none. The description changes no tool or tool
description. Plain `/mcp` can serve different ids and scope to different callers at
one URL, as its tool list and inventory already do, so `initialize` and
`server/discover` stay `cacheScope: "private"`: a client keeps what it learned per
caller and endpoint and never shares it. Connector
guides stay scoped to the deployment that listed them even when two deployments
use identical content, and a deployment with no connector guides receives none of
the short conditional guide pointers in its tool definitions.

### Shared account guides

Accounts of one product share one guide. When a caller can see two or more
connectors whose declared [`account.product`](./integrating.md#name-accounts-of-one-product)
matches, and their guides differ only in connection context, the catalog lists
one document for them: the maintained text and deployment instructions once,
then an `## Accounts` section with each account's connector id, label and
connection context. The document is the first account's by connector id, so for
`gmail_alice` and `gmail_bob` every `guide` in search and describe results reads
`connector:gmail_alice`. `readFirst` in the [endpoint facts](#endpoint-facts) and
native tool descriptions name each connector's own guide, so a client that leaves an
`unlisted` account off its roster never names it. Every other name, root and URI either account's own
guide has still resolves, to that document and its canonical URI. Its
digest and size cover the shared bytes.

| Difference between two accounts of one product                                                                                                                    | Guides   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Purpose, company, team, region, pinned or default ids and default page size                                                                                       | Shared   |
| What the connection may do or return: scopes, access, pin or no pin, `sensitiveFields`, live or test mode, whose identity it acts as, a fixed or mapped `subject` | Separate |
| `usageGuide.summary`                                                                                                                                              | Shared   |
| Deployment `instructions`, or the maintained text                                                                                                                 | Separate |
| Connector `readOnly`                                                                                                                                              | Separate |
| `usageGuide.required`                                                                                                                                             | Separate |
| Content of a `usageGuide` written for `api()`, `remoteMcp()` or a custom connector                                                                                | Separate |

A shared guide is built for each request from the connectors that caller can
see. It never names, counts or includes context for another account, and a caller
who sees one account reads that account's ordinary guide. Adding or removing a
visible account therefore changes the document, its digest and possibly which
connector's URI is canonical. Native `skills/list`, `skills/get`, `resources/list`
and `resources/read` responses that list or hold a shared guide carry `ttlMs: 0`, so a client
does not keep showing an account the caller can no longer see. An error about a
shared guide repeats the name it was asked for. Accounts keep their own guides when
the combined document would come within 4 KiB of the 16 MiB skill limit.

A provider built with `defineProvider()` marks what tells its accounts apart:
`usageGuide({ context: [{ account: "Purpose: ..." }, "This connection only reads."] })`.
Plain strings must match for two accounts to share a guide.

### Deployment skill sources

A deployment publishes Agent Skills of its own, which no connector backs, with
`skills` on `createConnecta`. Each entry is a skill source. Two are available from 0.56.0:
`inlineSkills(id, skills, { description?, index? })` from the package root, which takes
skills from deployment code as file maps, and
[`githubSkills`](#github-skill-source) from `@zackbart/connecta/github-skills`,
which reads them from a directory of a GitHub repository. The source type is
opaque: no custom source is a published contract.

```ts
import { createConnecta, inlineSkills } from "@zackbart/connecta";

createConnecta({
  // ...
  skills: [
    inlineSkills(
      "team",
      {
        review: {
          "SKILL.md": "---\nname: review\ndescription: Review a pull request.\n---\n\nFollow references/checklist.md.\n",
          "references/checklist.md": "# Checklist\n\n- Tests pass.\n",
        },
      },
      { description: "Team workflows: pull request review." },
    ),
  ],
  pools: {
    support: { tools: ["tickets"], skills: ["team"], members: supportTeam },
  },
});
```

| Rule        | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source id   | Matches `^[a-z0-9]+(?:-[a-z0-9]+)*$`, at most 64 characters, unique among sources, and not `connector`, `connecta` or `downstream`. `description` is optional: one line of 1 to 120 characters after trimming, with no control characters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Skill       | Each key is a directory name and each value its files by relative path, `SKILL.md` included. The directory name equals the frontmatter `name`, and both satisfy the Agent Skills name rule. `SKILL.md` frontmatter carries `name` and a 1 to 1,024 character `description`; other fields pass through unchanged. A string is stored as UTF-8 and a `Uint8Array` is served byte-exact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Frontmatter | At most 32 KiB of UTF-8. Block mappings nested at most eight deep, with keys of letters, digits, `_` and `-` that start with a letter or `_` and are not `null`, `true` or `false`; block and flow sequences of scalars; plain and one-line single- or double-quoted scalars (a quote inside a plain scalar is text, and ` #` after it starts a comment); literal (`\|`, `\|-`) and folded (`>`, `>-`) scalars; and comments. Plain scalars resolve as the YAML 1.2 core schema does. JSON, tabs, control characters, Unicode spaces, byte-order marks, unpaired surrogates, anchors, aliases, tags, keep chomping, explicit indentation indicators, multi-line plain or quoted scalars, nested flow collections, duplicate keys, `-0`, numbers too large for a finite JavaScript number, and integers outside the safe integer range are refused rather than guessed, so the manifest's `frontmatter` always equals what a YAML parser reads from the served `SKILL.md`. This subset is `inlineSkills`'s, which fails at construction; [`githubSkills`](#github-skill-source) reads full YAML. |
| Paths       | A relative path with no `.` or `..` segment, leading `/`, backslash, empty segment, control character or unpaired surrogate, at most 1,024 characters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Index       | Optional `index: [{ name, when }]`: the skills the endpoint instructions name. `name` satisfies the Agent Skills name rule and is unique in the index; `when` is one line of 1 to 120 characters after trimming, with no control characters, saying the work the skill covers. `inlineSkills` requires every `name` to be one of its skills. Omitted or empty, the instructions name none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Bounds      | At most 1,024 skills per source, 512 files and 16 MiB per skill. The whole skills listing keeps its 1,024-entry and 8 MiB bounds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Errors      | `inlineSkills` throws a `ConfigError` naming the source and skill for any rule above; `createConnecta` throws for a repeated source id or an entry not built with `inlineSkills` or `githubSkills`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Identity. A skill's document is
`skill://connecta/skills/<source-id>/<skill-name>/SKILL.md`, and each
supporting file keeps its relative path under
`skill://connecta/skills/<source-id>/<skill-name>/`, each path segment
percent-encoded, so relative links inside a skill, and to a sibling skill of
the same source, resolve. On `skills` and `connecta.skill` the skill's name is
`<source-id>:<skill-name>`; the bare `<skill-name>` resolves when exactly one
skill the caller sees has it, and fails as ambiguous, naming the qualified
names, otherwise. The document URI and its directory root resolve too.
`usage`, `investigate`, connector guide names, `connector:<id>` and former
`connector-<48 hex>` guide names keep their meaning and take priority over a
bare source skill name, and so does the id of any connector the caller sees,
with or without a guide: `skills({ name: "crm" })` still answers that connector
`crm` has no usage guide when a source also serves a skill named `crm`, which
stays reachable as `<source-id>:crm`.

Readers. One registry serves all readers. Native `skills/list` and `skills/get` return complete manifests for deployment sources and other complete manifests: every file's URI, SHA-256 digest and byte size. Dynamic downstream entries advertise and serve only the main document; see [downstream skills](#native-skills-extension).
`resources/read` serves each file byte-exact, valid UTF-8 as `text` (with
`mimeType: "text/markdown"` for a `.md` file) and anything else as a base64
`blob`; `resources/list` lists the document and supporting files as it does for
other skills. `skills({})` lists source skills by name with their frontmatter
description. `skills({ name })` returns `SKILL.md` without its frontmatter; when
the skill has supporting files, the text ends with
`Supporting files (pass one as file with this skill's name to read it): …`,
naming them in path order within 1,000 UTF-8 bytes and then an exact `+N more`
count. `skills({ name, file })` and `connecta.skill(name, { file })` return one
listed file's text by its relative path; this works for any skill with a
manifest, including downstream skills, whose text keeps its third-party origin
prefix. A path with `..`, a leading `/`, a backslash, an empty segment, one
the manifest does not list, or one that more than one manifest entry decodes
to is refused as `not_found`; the supporting-files note leaves out such an
ambiguous path. A file that is not UTF-8
text is refused with `unsupported_capability`, saying it is binary; native
`resources/read` at the file's URI is how a host reads it. `file` without
`name` is `invalid_args`. Source text takes the request's credential redaction,
as connector guides do. Source skills are deployment-owned guidance and carry
no third-party origin label.

A program that returns source skill text binds its retained result to the
source: `connecta.result` pages it only while the caller's endpoint still sees
that source, as connector reads bind their grant.

Visibility. A maintainer at plain `/mcp` and an open deployment's anonymous
caller see every source. A pool sees a source only when its
[`skills`](./auth.md#pools) lists the source id. A skill outside the caller's
view is indistinguishable from one that does not exist on every reader,
including by name, URI and error text, and a source outside the view is never
read.

Failure. A source that fails with nothing to serve fails the skills listing,
as a failed downstream skills listing does, and a name, URI or file in that
source fails as `unavailable` with no source detail. Built-in skills and
connector guides stay readable by name.

Always-loaded surface. For a caller who sees any source, the `skills` tool
carries `_meta: { "anthropic/alwaysLoad": true }`, so a host that defers MCP
tools behind search, such as Claude Code, keeps it loaded from the first turn,
and its description adds a second line:
`Deployment skills are named <source>:<skill>; file reads one supporting file a skill lists. Sources: team (Team workflows: pull request review.).`
Sources appear in configuration order, each as its id and, when configured,
its description, within 600 UTF-8 bytes and then an exact `+N more` count.
The endpoint instructions end with the configured index of every source the
caller sees, in configuration order and then index order:
`Skills: before work one covers, read it with the skills tool by this full name: team:review (reviewing a pull request); team:release (cutting a release).`
Entries fill at most 1,024 UTF-8 bytes and then an exact `+N more` count; the
sentence is absent when no visible source has an index entry. It comes last in
the instructions, so a host that keeps only the start of long instructions cuts
it first, as older Claude Code releases do at 2,048 characters. Keep the index
short, with its most important skills first. Index names come
from configuration, never from the source's content. No fetched skill name,
file, revision or other source content reaches `tools/list` or the
instructions, so one configuration serves identical bytes on every request, and
neither `initialize` nor `tools/list` reads a source. A caller who sees no source receives the unchanged description, no
`anthropic/alwaysLoad` hint and no index sentence; a native pool's `skills` still
carries its `dev.connecta/surface` metadata.

### GitHub skill source

`githubSkills(id, { repo, path, ref, token?, tokenIdentity?, description?, freshFor?, index? })` from
`@zackbart/connecta/github-skills` serves the skills in one directory of a
GitHub repository. Each immediate child directory of `path` that contains
`SKILL.md` is one skill, with every file under it; other entries are ignored and
nested skills are not discovered. Identity, readers, visibility and the
always-loaded surface are those of every [skill source](#deployment-skill-sources).

The subpath parses frontmatter with the [`yaml`](https://www.npmjs.com/package/yaml)
package, an optional peer dependency: install it beside Connecta
(`npm install yaml`) in a deployment that imports
`@zackbart/connecta/github-skills`. It runs on Workers and Node and stays out of
the root import graph.

```ts
import { createConnecta } from "@zackbart/connecta";
import { githubSkills } from "@zackbart/connecta/github-skills";

createConnecta({
  // ...
  skills: [
    githubSkills("team", {
      repo: "example-org/agent-skills",
      path: "plugins/team/skills",
      ref: "main",
      token: env.SKILLS_GITHUB_TOKEN,
      description: "Team workflows: pull request review and release steps.",
      index: [
        { name: "review", when: "reviewing a pull request, before approving it" },
        { name: "release", when: "cutting or publishing a release" },
      ],
    }),
  ],
  pools: {
    support: { tools: ["tickets"], skills: ["team"], members: supportTeam },
  },
});
```

| Option          | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo`          | `owner/name` on github.com. GitHub Enterprise hosts are not supported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `path`          | A directory, `/`-separated with no leading or trailing `/`, `.` or `..` segment, empty segment or backslash; `""` for the repository root.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ref`           | Required: a branch, tag or commit SHA, as GitHub's `GET /repos/{owner}/{repo}/commits/{ref}` accepts it. Pinning a commit SHA fixes the source revision. An unchanged check costs one request when the stored snapshot needs neither repair nor row refresh.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `token`         | Optional: a string, or a function `({ signal }) => string \| Promise<string>` called only when this process has no fresh snapshot for the partition it last resolved to, under the check's deadline, with `signal` aborting when that deadline passes. A function that throws, misses the deadline, or yields anything but a non-empty string is `token_unavailable`, and no request is sent. Without a token the source reads a public repository at GitHub's unauthenticated limit of 60 requests an hour per IP address. A token requires a credential vault. A fine-grained personal access token needs only **Contents: Read** on the repository; a classic token needs `repo` for a private repository. |
| `tokenIdentity` | Optional, with a token function only: 1 to 128 printable ASCII characters without spaces naming what every token the function returns can read, for tokens that rotate, such as GitHub App installation tokens. Snapshots are stored under it instead of under each token; see Token changes.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `description`   | Optional: one line, 1 to 120 characters after trimming, with no control characters, shown with the id in the `skills` tool's description.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `freshFor`      | Seconds a stored snapshot is served without contacting GitHub: a whole number from 30 to 86,400, default 300. A caller who sees the source is advertised a native `ttlMs` no longer than `freshFor`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `index`         | Optional: the skills the endpoint instructions name, as for [every source](#deployment-skill-sources). Names are not checked against the repository; a name it does not serve reads as an unknown skill.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

`githubSkills` throws a `ConfigError` naming the source for an invalid id,
description or option.

Frontmatter. Unlike `inlineSkills`, which accepts only the strict subset above
and fails at construction, `githubSkills` reads each `SKILL.md` frontmatter as
full YAML 1.2 with the core schema, because people and formatters the
deployment does not control write a repository's files: quoted scalars wrapped
across lines, sequences of mappings such as a `hooks:` block, anchors and
aliases are served as a YAML parser reads them. The manifest's `frontmatter` is
that parsed value. A frontmatter block is refused, failing the sync with
`invalid_skill`, when it is over 32 KiB, is not a mapping, has a non-string or
duplicate key, exceeds the parser's limit of 100 alias expansions, or holds a
value a JSON round trip would change (`.inf`, `.nan`, `-0`, a binary or other
tagged value). `name` and `description` are checked as for every source.

Snapshots. A snapshot is the complete set of skills and files at one revision of
the directory, where the revision is the directory's Git tree: a commit that does
not touch `path` changes no file. Snapshots live in the deployment's storage, so
every process and isolate serves the same one. A snapshot is published only
after every file it names is stored, and one not revalidated for seven days
expires.

Revalidation. Within `freshFor` of the last check, a skills read serves the
stored snapshot and sends nothing to GitHub. After it, the next skills read
claims a lease in storage, rereads the snapshot and any hold (serving what is
stored if another request has just refreshed it), and checks the revision,
within at most 10 seconds. Concurrent readers serve the stored snapshot
meanwhile; a reader with no stored snapshot waits for the first sync up to its
skills deadline, and takes the lease over if the syncing request's lease
expires first. The lease lasts 30 seconds and its holder extends it while it
makes progress, so the lease of a request that is interrupted lapses within 30
seconds whatever the discovery timeout. Unchanged: the snapshot is served and its freshness renewed.
Changed: the new revision is synced within the skills read's deadline, the
discovery probe timeout (`discovery.probeTimeoutMs`, 30 seconds by default for
MCP requests), less a reserve of a fifth of it up to two seconds for serving
the result, and served. A snapshot is published only while the request holds
the lease and before that deadline, checked immediately before the write is
dispatched, and the request does not return while a publish is in flight. A
publish sent on time whose storage write stalls past the lease's lifetime can
land after another process has taken over and leave the older revision marked
fresh; the next check after `freshFor` corrects it. The lease is renewed by
compare-and-set against the value its holder last wrote, one renewal at a time
and only when it moves the expiry later, so a delayed renewal never shortens
it.

Repair. When a skills read finds a file or manifest chunk the stored snapshot
names missing or not matching its digest, it marks the record for repair. That
read, or the next one if it cannot finish in time, bypasses snapshot freshness and observes outstanding holds. It normally fetches marked blobs plus blobs missing or too old for reuse. A bad manifest triggers all manifest chunks to be rewritten, and more than 64 marked blobs triggers full repair with no reuse. It resyncs even an unchanged revision, and the snapshot serves again; nothing is deleted. Repair restores a missing row, and a
row that fails its digest when a read reaches it; it does not re-validate rows
it reuses, so two faults at once (a missing chunk beside a corrupt sibling, or
a missing file beside a corrupt `SKILL.md`) can take more than one read, or one
wait of up to `freshFor`, to clear. A push therefore appears on the first skills read
more than `freshFor` seconds after the previous check, five minutes at most by
default, unless the request's time or the platform's operation budget cuts the
sync short; then later reads resume it. A sync cut short publishes nothing; the
eligible stored blobs remain reusable outside full repair, and the next skills read that checks resumes: at once after a deadline, once the lease lapses (at most
30 seconds) after a refused store operation, and after the wait a failed
request sets.

Requests. Counts below assume successful requests without redirects, retries or repair. Every request goes to `https://api.github.com` with
`Accept`, `X-GitHub-Api-Version: 2026-03-10` and a generic `User-Agent`.

| Step                                                                          | GitHub requests                                                                            |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Read within `freshFor`                                                        | 0                                                                                          |
| Check, ref unchanged and healthy                                              | 1: the ref's commit SHA                                                                    |
| Check, commit changed but not `path`                                          | 2 + the number of `path` segments: the commit's tree, then one tree per segment            |
| Sync of a changed directory                                                   | the check above + 1 recursive tree of `path` + 1 per missing or out-of-date unique blob    |
| First sync                                                                    | 3 + the number of `path` segments + 1 per distinct blob on a cold sync                     |
| Row refresh at the first check after 15 days, even if the commit is unchanged | the changed-commit check above + 1 recursive tree of `path` + 1 per row older than 15 days |

`plugins/team/skills` with 20 distinct blobs makes 26 requests on a cold first sync.
With a nonempty `path`, Connecta walks the path one nonrecursive tree at a time and recursively lists that directory only. `path: ""` recursively lists the repository root during sync. For a large monorepo, select a subtree small enough for GitHub to return its complete tree.
Storage work is bounded. These are upper bounds for one skills read that
checks, not typical counts:

- one write per file it fetches, and one batched read per 64 `SKILL.md`
  documents it reuses from storage instead of fetching;
- at most 8 manifest chunk writes, and one batched read of at most 8 chunks
  each time a process loads a manifest;
- at most 2 key listings: the stored files and the manifest's stored chunks;
- at most 12 lease, snapshot and hold operations (a cold sync, an unchanged
  check, a changed sync and a failed check each measure 8), plus 2 for each
  second a reader with nothing stored waits on another request's lease, one
  lease renewal for each 15 seconds of work, and 2 for each missing or corrupt
  row a read marks for repair;
- no deletes.

Before a sync step starts with a snapshot in service, the request holds that
snapshot's record and manifest in memory and, for an unchanged revision, has
already renewed its record. The step then fetches and stores every pending file
within the request's time budget and publishes in the same request. If the
step cannot finish, for any reason including the platform refusing further
store or network operations, the request keeps what it stored and ends by
serving the snapshot it holds in memory, with no further store read for the
listing. A file read needs the store, so when a refused store operation ended
the step, file reads in that same request fail as unavailable and the next
request serves them. The lease then lapses within 30 seconds if it could not be released,
and the next read after that resumes the sync. A resumed sync skips files and manifest chunks already stored in
the same partition, and never reads the body of any stored file except the `SKILL.md`
documents it reuses: each file's digest and write time are in its key. On
Cloudflare Workers, GitHub requests count against an invocation's external
subrequest limit and D1 queries against a separate one: a Free plan invocation
allows 50 external subrequests and 50 D1 queries, a Paid one 10,000 and 1,000. A first sync that exceeds the limit
fails at that point and resumes on later reads, each storing more files, until
the snapshot publishes. Storing one file takes two D1 queries, so a Free plan
request stores about 19 files. A source is supported on a plan only when its
reads can store all of its files within the 15 days a re-store has: a
325-file source read once a day on the Free plan cannot, and it becomes
unavailable when its rows expire and can stay unavailable. Use a Paid plan for
a large or rarely read source.

Limits. A sync fails, and nothing from it is published, for any of these: a skill
directory whose name differs from its frontmatter `name` or breaks the Agent
Skills name rule; missing or invalid frontmatter (see Frontmatter above); a symlink or submodule under
a skill; any tree the check or sync reads that GitHub reports as truncated; more than 1,024 skills, 512 files
in one skill or 16 MiB in one skill; a manifest over 8 MiB, the bound the skills
registry keeps for catalog metadata (`manifest_too_large`); a file over 786,432 bytes (768 KiB), the
per-file limit set by storing each file as one base64 value of at most 1 MiB,
well under D1's 2,000,000-byte row limit; or a file whose bytes contain the
token. The source never follows a URL found in a file and reads nothing outside
`path`.

Failure. A failed check or sync (network error, non-2xx status, rate limit,
deadline, truncated tree, invalid skill, exceeded bound) leaves the stored
snapshot in service and logs one payload-free warning,
`[connecta] skill source warning` with `{ source, code }`:

| `code`                 | Cause                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `token_unavailable`    | The token function threw, missed the check's deadline, or yielded something other than a non-empty string.             |
| `network`              | The request did not complete.                                                                                          |
| `redirect_refused`     | A redirect pointed anywhere but `https:` on host `api.github.com` with the default port, or more than three redirects. |
| `unauthorized`         | GitHub answered 401.                                                                                                   |
| `forbidden`            | GitHub answered 403 without rate-limit headers.                                                                        |
| `not_found`            | GitHub answered 404: the repository, ref or a tree is missing, or the token cannot see it.                             |
| `http_status`          | Any other non-2xx answer.                                                                                              |
| `rate_limited`         | GitHub answered 403 or 429 with `retry-after` or `x-ratelimit-remaining: 0`, or 429.                                   |
| `deadline`             | The check or sync ran out of time.                                                                                     |
| `invalid_response`     | A response was malformed, too large, or a blob's bytes did not match its Git SHA.                                      |
| `path_not_found`       | `path` is missing at the ref or is not a directory.                                                                    |
| `truncated_tree`       | GitHub reported a tree on the way to `path`, or the directory's recursive tree, as truncated.                          |
| `invalid_skill`        | A skill's name, frontmatter or a file path is invalid.                                                                 |
| `name_mismatch`        | A skill directory's name differs from its frontmatter `name`.                                                          |
| `symlink`, `submodule` | A skill holds a symlink or a submodule.                                                                                |
| `bound_exceeded`       | More than 1,024 skills, 512 files or 16 MiB in a skill.                                                                |
| `file_too_large`       | A file exceeds 786,432 bytes.                                                                                          |
| `credential_in_file`   | A file fetched in the sync, or a value derived from one, contains the token.                                           |
| `storage`              | A storage operation failed.                                                                                            |
| `snapshot_unreadable`  | The stored snapshot could not be read back.                                                                            |
| `manifest_too_large`   | The snapshot's manifest exceeds 8 MiB.                                                                                 |

The next check observes the later of any recorded GitHub hold and a `freshFor` hold when a snapshot remains available. Deadline failures add no `freshFor` hold. A storage failure adds none when the request already has the snapshot in memory. GitHub holds honor integer-second `retry-after`; `x-ratelimit-reset` is used only when remaining is zero. A 429 without a usable time or an unusable zero-remaining reset defaults to one minute; rate-limit holds are capped at one day. An ordinary 403 holds for one minute. The wait can delay recovery from a transient failure by up to
`freshFor`. The hold is stored before the checking request releases its lease, so no other
process sends a request in between; it is honored across processes once its
write succeeds, so a hold whose write is still pending when the lease expires,
or is rejected, can let one more request through inside GitHub's wait. With no stored snapshot,
the source is unavailable: the skills listing fails as a failed downstream
skills listing does, built-in skills and connector guides stay readable by
name, and the next skills read tries again (after a rate limit, once its reset
time has passed).

Credentials. The token is sent only to `https://api.github.com`, as
`Authorization: Bearer`, and never to a redirect target with another scheme,
host or port: such a redirect fails the check. It is registered with the
request's credential redaction, so it reaches no agent output, and it appears
in no operator record, log, storage key or stored value. During a sync,
anything fetched that contains the token used for that sync fails the sync with
`credential_in_file` before it is stored: a file's bytes, and every value
derived from them, the parsed frontmatter and the manifest entries included.
The check is the output boundary's own: anything the
request's credential redaction would rewrite, the token in any encoded form it
recognizes (see [INV-5 output redaction limits](./auth.md#inv-5-output-redaction-limits)), is refused, so
stored content never needs redaction for the token it was synced with. Clean
files the sync fetched and stored before such a failure stay until their
30-day expiry.

A token needs a credential vault: `createConnecta` throws a `ConfigError`
naming the source when a source has a token and the deployment has no vault.
A source without a token needs none.

Token changes. Stored snapshots are partitioned by token: the partition is a
digest of `repo`, `path`, `ref` and the token, keyed by the vault's storage
digest key (without a token, a fixed marker). Nothing stored under one token is
read, reused or served under another, and two tokens on one source keep
separate copies. A function token's partition is remembered in the process:
while that partition's snapshot is fresh the function is not called, and when
it is called it runs under the check's deadline. If it fails or yields no
usable value, the process serves its remembered partition's snapshot with
`token_unavailable`; a process that has never resolved it has nothing to serve,
and the source is unavailable for that request. No request reaches GitHub
without a usable token when one is configured.

A new token partition requires a sync. A previously used partition can serve its fresh snapshot or reuse its eligible stored blobs. Until it publishes, the source is unavailable to
requests that resolved the new token, and if GitHub fails at that moment it
stays unavailable until a sync succeeds. Use a long-lived token: a function
that returns a new value often downloads the directory again each time.

A rotating token, such as a GitHub App installation token that lasts an hour,
takes `tokenIdentity` instead. The partition is then a digest of `repo`, `path`,
`ref` and the identity, keyed the same way and apart from every per-token
partition, so every token the function returns shares one stored snapshot. While
the directory's commit is unchanged and no stored row is due for its refresh, a
new token revalidates it with one request rather than syncing again. A check that
fails serves it, and a process that has not resolved a token yet serves it when
the function fails. Name the identity for the access, not the token, and use it
only when every token the function can return reads the same contents. A failed
check keeps serving the stored snapshot even when GitHub answers 403 or 404: when
the access narrows, switch to a new identity, and when it is revoked, remove the
source. Removing only `tokenIdentity` can reopen a snapshot an earlier token
stored without one.

Storage. Keys sit under `skill-source:v1:<source-id>:<partition>:`.
`snapshot` names the published revision, its manifest digest and when each row
it relies on was written; `manifest:<digest>:<n>:<written at>` holds the
manifest in 1 MiB chunks; `file:<git blob SHA>:<SHA-256>:<written at>` holds
each file's bytes as base64; `lease` and `hold` coordinate checks. Nothing is
ever deleted. Each file and manifest chunk is written with a 30-day expiry, and
the snapshot record expires seven days after its last check, and never after
its oldest row. When the oldest row a snapshot relies on is more than 15 days
old, the next check after `freshFor` stores it again: it fetches the tree and
fetches again only the rows older than 15 days, writing them with a fresh
expiry, while the existing snapshot keeps serving. The revision is unchanged,
so each step renews the existing record's seven-day expiry before it fetches,
as an unchanged-revision check does; the new snapshot publishes in the request
whose step finishes. A step cut short keeps serving the existing snapshot, and
because the record was renewed first, the next check `freshFor` seconds later
resumes it. Rows from old revisions,
old tokens and sources removed from the configuration expire on their own;
anything that goes missing before then is restored by repair.

### Native Skills extension

The [Skills extension](https://github.com/modelcontextprotocol/ext-skills) is Beta under
[SEP-3392](https://modelcontextprotocol.io/seps/3392-extension-lifecycle): breaking
revisions can reuse its ID. The released settings define no `revision`; Connecta
refuses downstream declarations with an explicit revision rather than enabling
unknown semantics. Upward handlers remain Connecta-owned to preserve caller views.

Connecta declares `resources: {}` and `io.modelcontextprotocol/skills`, then
serves `skills/list`, `skills/get`, `resources/list` and `resources/read` from
the same registry as `skills` and `connecta.skill`. These methods return
`resultType: "complete"` and `cacheScope: "private"`. This response-level result type does not mean that a downstream entry with `resources: "dynamic"` has a complete file manifest; Connecta advertises and serves only its main document. Local-only caller views
advertise `ttlMs: 300000` (five minutes), except a response with a
[shared account guide](#shared-account-guides), which is `ttlMs: 0`; any visible downstream skill source
keeps `ttlMs: 0`, including reads of local guides on that view. A visible
skill source that limits how long its content may be cached lowers `ttlMs` to
its limit; `inlineSkills` sets none and `githubSkills` sets `freshFor`. Clients must key
private caches by endpoint and authenticated caller. No request-bound catalog or
digest promise is retained across requests. Listing pages
contain at most five complete skills: usage first, required connector guides
next, other connector guides, [source skills](#deployment-skill-sources) in
configuration order and then by name, downstream skills, then the
investigation guide. Five is ChatGPT's import budget, and Claude Code reads at
most 20 pages, so five per page already reaches its 100-skill cap.
Subsequent pages use `cursor`/`nextCursor`. Local lookup works without listing.

The local document URIs are `skill://connecta/usage/SKILL.md`,
`skill://connecta/connectors/<slug>/SKILL.md` and, for source skills,
`skill://connecta/skills/<source-id>/<skill-name>/SKILL.md`. A valid Agent Skills connector ID
is its slug; other IDs use a readable normalized ID slug plus a 12-character
SHA-256 suffix. Generated slugs reserve every configured connector ID and append
a deterministic numeric suffix on collision. Avoid a connector ID equal to another
connector's generated name: allocation depends on the IDs a catalog can see, so
adding one moves the other guide to a suffixed name.
The former `connector-<48-character-hash>` names, roots and file URIs remain
resolvable aliases. The deployment's construction warns once, without
rejecting a guide, when its summary cannot say when to load it: a summary
derived from a guide with no paragraph (its first heading, however long, or
the generic fallback), or, by an advisory English heuristic, a credential or
scope statement with no task verb or operation noun. The `Read-only.` prefix of
a read-only connector is ignored. A capability description is not flagged.
Personal registries built per principal never repeat the warning. Set
`usageGuide.summary` to say when to load the guide; non-English prose may
produce a false-positive warning.
The suffix makes each
document a valid Agent Skills file; the roots `skill://connecta/usage` and
`skill://connecta/connectors/<connector-id>` also resolve. Provider guides are
built from maintained provider guides with the existing
connection context and deployment instructions. Local manifests contain a
SHA-256 digest and UTF-8 byte size of the complete document. `usage` and
`investigate` remain compatibility names. `connector:<id>` is the discovery pointer and a text-reader lookup name. Native readers use the skill's canonical `skill://` URI.

Set `remoteMcp(id, { url, skills: true })` to opt into downstream skills.
Each downstream URI maps under `skill://downstream/<connector-id>/` with an
encoded origin and the original path tree, preserving relative references.
The originating authority is repeated as a path segment so an authority-rooted
skill retains its directory name. All frontmatter fields, manifests and digests
are preserved except for the namespace prefix on URIs. Listing never retrieves
file bodies. Reads accept only files advertised in a complete manifest, or the
main file of a dynamic skill. Non-file URI shapes, query/fragment URIs and
traversal segments fail closed. No URI is fetched directly over HTTP.

Local guides follow connector visibility. Downstream skills require a
whole-connector grant in the caller's admitted pool; a tool-only grant cannot
authorize arbitrary files. Each list/read uses that caller's context and
credential ownership. Downstream skills use uncached `skills/list` and explicit
`resources/read` requests on the same request-scoped connection as ordinary
resource reads. The SDK's auth-partitioned resource inventories remain separate
from skill manifests; neither skill catalogs nor file bodies enter its response
cache. A failed or malformed opted-in listing fails the entire skills catalog,
with no partial cache. Known local guides remain readable during an outage.

On `skills` and program `connecta.skill` reads, downstream text is prefixed with
a fixed third-party origin sentence naming the connector (bounded to 128 ID
characters). This prefix has no closing delimiter. `skills` listings carry the
same sentence before each downstream description, collapsed to one line, in text
and structured output. Program `connecta.read` applies it to text contents whose
URI uses the `skill:` scheme or ends in `SKILL.md`; a downstream's other resources
are returned as ordinary data, and binary contents are not labeled. Maintained and
deployment guides remain unlabeled. Native `skills/get` metadata and `resources/read`
contents stay unchanged so original manifest digests remain verifiable; adding a
label there would break integrity checks. A native host must attach its own origin
label when it loads verified content into model context, as the Skills extension
requires.

Downstream files are proxied byte-exact, including CRLF and binary supporting
files, within 512 files and 16 MiB per skill. Catalog metadata is bounded to
1,024 entries and 8 MiB. The existing request-scoped agent boundary redacts
sent credential echoes, including a credential in a binary file's wire
encoding. Binary echoes remain valid base64; mixed UTF-8/JSON escapes and an
encoding that itself echoes a credential cause the file to be withheld as an
encoded placeholder. Unmatched binary bytes remain exact. That is the sole
exception to byte-exactness: digests remain the downstream's originals, so a host's integrity check rejects altered
content. Refreshing a manifest cannot make credential-bearing content safe to
load. URI and digest fields containing a sent credential are refused rather
than repaired, including credentials sent by later catalog or read operations.
Skill content never reaches operator logs, activity or status. Upward `resources/read` serves skill files. Programs read general downstream resources with [`connecta.read`](./code-mode.md#connectaread).

The wire contract follows the [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview)
and [2026-07-28 Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources).

## Result representation

For structured envelopes, `structuredContent` is the canonical full-fidelity value and
`content` usually mirrors it as compact JSON for clients that only consume text. Exceptions include the skills listing's Markdown text, native `read_result`'s JSON header and raw page text, and the failure account omission described below. Keeping both follows MCP's backwards-compatibility guidance;
dropping the text copy waits on host-forwarding measurements showing supported
clients do not need it. Direct-call invocation failures set `isError: true` and carry the `{ ok: false, error, durationMs, attempts }` envelope in both forms, subject to the account-copy exception, whether `resultMode` is omitted, `"mcp"`, or `"value"`. Other responses are described under [authorization recovery](#authorization-recovery) and [argument recovery](#argument-recovery). Plain-text guidance stays
text-only: a `skills` fetch returns the guide once, in `content`, and the tool
advertises no `outputSchema`, while its listing and errors keep `structuredContent`.
A program's `connecta.skill` returns its own `{ name, format, text }` value. Successful direct calls with `resultMode` omitted or `"mcp"` return
their data only in `content`, with the downstream format in
`_meta["dev.connecta/format"]`. They omit `structuredContent`, including on
truncated results, so clients that prefer it cannot replace data or a preview
with metadata. API results keep their serialized value; downstream MCP native
content blocks pass through. Value-mode successes retain
`{ ok: true, data, format, durationMs, attempts }` in both forms, including when
`data` is a truncation notice.

When the connector declares an `account`, every direct-call result names it beside the
payload, so an agent holding several accounts of one product can see which one
answered or was changed:

| Result                               | Where the account is                                                      |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `resultMode` omitted or `"mcp"`      | `_meta["dev.connecta/account"]`; `content` is exactly as without it       |
| `resultMode: "value"`                | `account` in the envelope, beside `data`                                  |
| A failure after the address resolved | `account` in the `{ ok: false, error, … }` envelope                       |
| `connecta.call` in a program         | `account` on the result, beside `data`, including a `format: "paged"` one |

The value is `{ product, label, address? }` as the deployment declared it.
Connecta sets it; nothing in a downstream result can set or replace it. A result
from a connector that declares no account has none, and neither has a later
`connecta.result` page or an error thrown inside a program. Some hosts don't show
`_meta` to the model; use `"value"` there when the account matters.

A failure over the call's result cap drops `account.address` first, then the copy of
`account` in `content`, then `account` entirely, and only then is framed as it would be
without one. Naming the account never shortens the message.

Direct-call tools advertise no `outputSchema`:
MCP requires a tool declaring one to supply conforming structured results, which
default native content does not promise.
When downstream MCP content has no text block and downstream `structuredContent`
is present, Connecta appends a
text block carrying its compact JSON and then applies the same content size
guard, which preserves structured-only results including `null`, arrays, and
scalars. An existing text mirror stays unchanged; Connecta adds no second copy.
Newly stashed JSON and downstream content envelopes use compact serialization,
and a lone text block stashes as its own text, so `connecta.result` offsets and
totals describe exactly that text.

| Bound                              | Value                                 |
| ---------------------------------- | ------------------------------------- |
| Stashed result TTL                 | 15 minutes                            |
| `results.maxStashBytes`            | 8 MiB per shared storage ledger       |
| `results.maxStashEntries`          | 64 per shared storage ledger          |
| Program reads held in run memory   | 4 MiB at once per run, then the stash |
| Downstream MCP tool answer         | larger of `maxStashBytes` and 8 MiB   |
| Top-level discovery result ceiling | 256,000 UTF-8 bytes                   |
| `search_tools` row-fitting target  | 36,000 UTF-8 bytes of the text copy   |
| Downstream MCP `isError` text      | 512 UTF-8 bytes plus an `…` marker    |

A remote MCP tool answer past its bound is not read further and fails the call
before result processing, as [remote MCP servers](./integrating.md#another-remote-mcp-server)
describes; it is never stashed or previewed.

The discovery ceiling counts text, `structuredContent`, and JSON escaping
together, because measuring one copy would advertise half the bytes the adapter
actually returns. The row-fitting target measures the entire compact JSON text copy. The minimum page can exceed it; the full response remains subject to the separate ceiling. See [search pagination](#lexical-discovery). Error framing may shorten a bounded `isError` reason further to
fit the call's result cap on the same arithmetic. Both stash options accept
non-negative safe integers, zero disabling stashing, and are shared across all
subjects and pools; they count the stored ASCII paging envelope, base64 overhead
included, not only the result text. Capacity is reserved before each storage
write so concurrent requests cannot oversubscribe it, and a full stash refuses
new entries. A later attempt deletes expired entries before reusing their
capacity; a failed deletion keeps the charge. These bounds cover all processes and Worker isolates sharing the store.
Compare-and-set reserves each charge in one storage ledger before any chunk
is written; chunk TTLs cannot exceed the charge deadline.
The whole stash, including reservation, stops waiting after 45 seconds, or sooner
when the call's remaining deadline or request cancellation ends result processing.
A completed call whose result processing is cut off returns the non-retryable
`result_processing_failed`: any write already happened and must not be repeated
to recover its result. Programs keep that write in `writes.succeeded`, even if
paging is cancelled. A full or unavailable stash that answers within the budget
still returns the ordinary truncated result and paging-unavailable hint.

Results belong to the authenticated subject whenever auth supplies a subject or
user id, independently of activity configuration, under the provider's namespace
when it has one and `connecta:auth:<provider kind>` otherwise. Keep subject ids
distinct within that namespace. An explicit principal is the fallback subject
when neither id is supplied, and open deployments and auth providers that supply
no identity share one partition. Each new stash also binds the principal,
endpoint/pool, request origin, connector, tool, and classification. Program-return
stashes bind every contributing call, resource or skill read, and catalog lookup,
including dependencies inherited from pages read during the run. Downstream skill and
resource content requires a whole-connector grant on every page. Local guides and catalog
metadata require the contributing connector or tool to remain visible, including
caught catalog-load errors, unknown-tool failures, and recovery messages that
list visible connectors or local guides. No-match search guidance also retains
the connectors it names or summarizes by count, including matches to connector
titles; scoped guides and summaries, absence rosters, and catalog errors retain
their contributors. Search counts, ranking, and term analysis also retain every
searched connector, including matches outside the returned page. Returns with no downstream calls still
require matching identity, origin and endpoint, current auth, and pool membership. A page must
match those bindings and pass current auth, connector/tool grants, pool membership,
and read-only checks. Old entries lacking bindings fail closed. A random UUID is a
handle, never an access grant.

Each page validates access twice: before decoding its payload and again before
returning it. Each pass authenticates the caller once, checks every dependency
against that admitted scope, and reuses each connector's catalog within the
pass. Authentication is never reused across passes or requests, so revocation
during the page read still refuses the page. For example, a search handle with
30 tool dependencies requires the same number of authentications as one with
one dependency. Paging deadlines cover both storage and access validation;
timeout errors identify the active stage as `result storage` or `access validation`.
A read a program receives whole from its run's memory is no stored result and has no
id, so it takes neither pass: once a run is admitted, its reads of up to 1 MiB
arrive whole for the rest of that run even if access is revoked partway through,
bounded by the run's deadline and the response ceiling, as every read small enough
to cross inline always has ([`L6`](./code-mode.md#cancellation-and-limits)).

New entries store UTF-8 bytes in a base64 envelope split across storage keys,
48 KiB of result text per chunk — widening past roughly 1.5 MB so no result
occupies more than 32 keys, because every chunk is also a write. `connecta.result`
reads and decodes only the chunks a page covers plus a few boundary bytes, so
paging a 1.2 MB result costs the same per page as paging a 300 KB one; it
neither encodes nor reads the whole result per page. Entries without the required identity and invocation bindings fail closed,
including pre-upgrade single-key envelopes and raw-text entries. Offsets and `totalBytes` always describe the
original UTF-8 text, not the envelope. A supplied offset inside a character
moves back to its start; page ends also align to character boundaries, and a
page smaller than one character widens just enough to make progress.
Decoding preserves every payload code point, including U+FEFF at the start of
the result or any page, so joining pages reproduces the original UTF-8 text.
Oversized raw text containing unpaired UTF-16 surrogates cannot use this UTF-8
page/offset contract. It returns a successful truncation notice explaining that
the text cannot be paged, without a stash id, paging action, or altered preview. For a read that is safe to repeat, a JSON value request may recover the output. Completed writes remain successful and must not be repeated; read the target to verify its state or report that the output is unavailable. JSON values still
round-trip such strings through their escaped JSON representation.

A per-call `timeoutMs` covers catalog resolution, admission, and connector
execution under one deadline, cut to the response ceiling, `execute.watchdogMs`
(55 s by default) from the request's arrival, so the client gets a typed result
rather than its own transport timeout. A call with no more than the dispatch floor
left (100 ms, or a tenth of a ceiling shorter than one second: less than one vendor
round trip) is refused before it resolves, as a retryable `timeout` at
`details.stage: "response ceiling"` that says it was not sent. A call whose time runs
down to the floor during resolution, admission or auth gets the same refusal from a
check that is the last step before its connector, and again from `remoteMcp()` and
`api()` at the physical send, after any reconnect, grant renewal or credential
refresh, when the call's ledger proves nothing left (`L3`). Each refusal records a
`cancelled` activity event with `attempts: 0` and `errorCode: "timeout"`, since
nothing downstream timed out. See [`L3`](./code-mode.md#cancellation-and-limits). The admission queue's own timeout may expire
sooner but cannot extend the call deadline. Result processing starts after dispatch and uses the remaining call deadline, with a 1 ms minimum, and the request's cancellation signal. A completed downstream call whose result cannot be processed returns non-retryable `result_processing_failed`. Any completed write must not be repeated to recover its output.

### Previews of reads over the cap

A result at or under its cap always returns whole. A successful direct read over
its cap (the connector's `maxResultBytes`, else `calls.maxResultBytes`, else 24,000
bytes), on a surface that lists a program tool, may show a sample instead of its
first bytes: the structure and whole rows, or the head and tail of its text, with a
retained copy of the result and a ready-to-edit program. Such a read is already cut
and already stashed, so a preview adds no storage cost, and valid JSON with a notice
saying what it holds replaces raw JSON sliced mid-value. The rule is generic and
needs nothing from a provider. It reads the result after redaction and value safety,
for API values and for a lone MCP text block.

**Rows.** A preview fires when all of these hold:

- its largest list holds at least 3 records or arrays, sits within 3 keys of the
  root, and holds at least half the bytes;
- everything outside that list fits in 1,024 bytes;
- at least the first row can be shown whole, within 3,000 bytes, and at least one
  row is left out;
- every number in the result keeps its exact value through `JSON.parse`.

```text
{"truncated":true,"resultId":"…","totalBytes":48210,"rows":{"path":"items","count":200,"shown":1,"keys":["id","email","status"]},"hint":"Sample only: row 1 of 200 at items follow, in the result's own shape, with every value outside the list; the other 199 are not shown. All of it is retained for 15 minutes: run nextAction in execute_code, editing its last line to filter, join or count the rows, instead of reading pages by hand. If execute_code is refused or unavailable, the rest can't be read here: narrow this read with its own filter, limit or fields arguments, or say what was not read.","nextOffset":0,"nextAction":{"tool":"execute_code","arguments":{"code":"async () => { let text = \"\", offset = 0, page; do { page = await connecta.result(\"…\", { offset }); text += page.text; offset = page.nextOffset; } while (page.hasMore); const rows = JSON.parse(text).items; return { count: rows.length, rows: rows.slice(0, 5) }; }"}}}
{"items":[{"id":"t_1","email":"alice@example.com","status":"open"}],"has_more":true,"next_cursor":"c2"}
```

The body after the first newline is valid JSON in the result's own shape: whole
a one-row sample allows up to 3,000 bytes for that row, including separator allowance. A multi-row sample allows 1,500 bytes for its rows. The preview also includes the rest of the value. The call cap bounds the complete preview body.
`rows.path` names the list as JavaScript would, so a key a dotted path cannot
spell reads `["a.b"].items`, and a root array reads `(root)`. `rows.keys` samples
up to 40 keys of at most 64 characters from the first 50 rows; `rows.count` and
`totalBytes` describe the whole result.

On an endpoint that lists `execute_read_code`, the hint and `nextAction` name it instead
of `execute_code`. A preview only ever follows a read, and its program reads only the
retained result, so it runs on either route.

**Text.** Text that is not JSON, or an API connector's text value, returns its line
count in `text.lines`, then its first 1,200 and last 800 bytes around a marker saying
how many bytes were left out, with `text.shownBytes` beside it. Cuts fall on
character boundaries. Its program reads the retained text and returns the lines
matching a pattern the agent can edit.

**Everything else keeps the route below:** results no program can reach whole within
`execute.maxHostCalls`, JSON objects with no such list, scalars, lists of scalars,
lists deeper than 3 keys or shorter than 3 rows, a first row over 3,000 bytes, text
with unpaired surrogates, several blocks, non-text blocks and value mode. So does any
number parsing would change: complete tokens are compared by exact value, including
fractions and exponents, so `9.007199254740993e15`, `1e999` and `-0` decline the view
wherever they appear, and `1e3` and `12.50` do not. Digits inside a string never count.
The offered program parses the same text, so a number past the sample declines too.

**A call that may have written never previews.** That covers every effective write
and a source write a deployment overrode to read: its result is its only copy, and
repeating it to look again is forbidden. It keeps its first bytes, and its notice says
the write already ran and offers no repeat.

A preview is presentation only. A program's value and the handle's pages are
byte-for-byte what they would have been: the retained text is the same redacted
text the read would have paged, and `format` keeps its meaning. A view drops no
continuation field, total, warning, status or `format`, shows no empty list in place
of a full one, keeps array positions, and shows `false` and `0` as they are.
`totalBytes` is the original size. Clients that parse a direct read should not assume
the body after a `truncated` notice is a prefix: `nextOffset` is 0 and the body is a
separate view. The per-connector and deployment `maxResultBytes` still bound what is
shown: a preview that does not fit the call's cap takes the route below, and a raised
cap returns more results whole. A preview counts as `result_too_large` friction, as
any result past its cap does. If the stash fails, the read keeps its first bytes and
its paging-unavailable notice, and the operator warning fires as usual.

**Recovery depends on the program tool.** `connecta.result` exists only inside
programs, and a host may prompt for or refuse `execute_code`, which is annotated as a
write on a writable endpoint. A refused program means the rows or text the preview left
out can't be read from this result, which is also true of the first-bytes route. So the
hint states the fallback: narrow the read with its own arguments, or say what was not
read. A view shows less of the result than first bytes would, the smaller sample against 24,000 bytes, so narrowing matters more on such a host.

Previews need a program tool, not only a paging tool. A preview shows too little to read by hand, so a native pool with `executeCode: false` keeps its first bytes and its `read_result` notice. One value in `src/routes/mcp.ts` registers the
program tool for a request and names it in `nextAction` and the hint, so the text never
offers a tool the surface does not list.

### Truncated direct-call results

A `call_tool` or `call_destructive_tool` result over its cap — the connector's
`maxResultBytes`, else `calls.maxResultBytes`, else 24,000 bytes — that does not
get a [preview](#previews-of-reads-over-the-cap) has the following framing. For a successful direct call over its cap in default MCP mode, the single text block begins with a compact JSON truncation notice. Parse the substring before the first newline, or the entire block if there is no newline. Any body follows the newline. `structuredContent` is absent. In value mode, read the notice in `structuredContent.data` or in the JSON text copy's `data`:

```text
{"truncated":true,"resultId":"…","totalBytes":161420,"hint":"This write already ran: do not call it again to see its result. Bytes 0-24000 of 161420 follow; page the rest with connecta.result using nextAction.","nextOffset":24000,"nextAction":{"tool":"execute_read_code","arguments":{"code":"async () => await connecta.result(\"…\", { offset: 24000, maxBytes: 3829 })"}}}
{"ts":"2026-09-16T21:31:11.759Z","actor":"sam.ortiz@example.com",…
```

The notice leads because clients cut oversized results from the end, and a
notice at the tail is the part they drop.

The default cap sits under common host thresholds with room to spare. Preview plus notice
stays under 25,000 bytes, which is under 50,000 characters for any text, because
a character is at least one UTF-8 byte, and under 25,000 tokens for any text,
because a token covers at least one byte. A `connecta.result` page is bounded by the same
inline byte cap, and 24,000 matches the default program result boundary in
[code mode](./code-mode.md) (`execute.maxResultChars`). The `maxBytes` in
`nextAction` is sized so one page fits that boundary under worst-case JSON
escaping, capped by the call's own inline cap: 3,829 bytes by default. A deployment whose
clients take more can raise the cap, and one whose clients take less can lower
it, per connector if need be; a result between 24,000 and 50,000 bytes that
used to arrive whole now pages. A raised cap also raises Claude Code's line for
the tools it bounds ([host tool metadata](#host-tool-metadata)). A client that spills rather than rejects keeps
the notice whatever its threshold, since the notice is the first few hundred
characters. One that rejects outright — Claude Code with
`MAX_MCP_OUTPUT_TOKENS` set below 12,500 — needs a cap under twice its limit.

When a lone text block returns a byte-prefix preview and the notice includes a `resultId`, `nextOffset` is the byte immediately after the preview. A notice without a handle has no paging offset or action. A
lone text block — including the one synthesized from `structuredContent` — is
measured, stashed, previewed, and paged as its text: wrapping it in a content
envelope added nothing but a second layer of JSON escaping, so a JSON payload
used to preview as `[{"type":"text","text":"{\"ts\":…` and every page carried
the escaping twice. Several text blocks keep the serialized envelope as the one
string measured, stashed, and paged, because their boundaries live there; they
preview as their text joined by newlines, and their next action starts at
offset 0. A content array carrying non-text blocks returns the notice alone,
because the head of a half-written base64 image helps nobody. In value mode, `data` is the notice. When paging is available, the action starts at offset 0 and the notice has no preview. If stashing fails, `data` can carry a bounded preview without a handle or recovery action.

The hint says what to do next. For a call subject to effective write-like policy it
opens with “This write already ran: do not call it again to see its result.”
The approved write happened; repeating it to look again is how one export
becomes three. For an explicitly read-only call, the hint offers reduction first:
to find something specific, loop `connecta.result` over the retained result in
one `execute_code` program, filter there and return the matches; to read
on, run `nextAction`. A reduction must see the whole value at once, because
page-by-page reading in the model can miss the relevant range. The
loop keeps that whole-value reduction without fetching from the downstream a
second time. The hint names the result ID and that the result is retained for 15
minutes.

The loop is offered only when one program can finish it: every page at the
connector's cap (at most the 32 KiB bridge ceiling), plus two host calls spare,
must fit `execute.maxHostCalls`. At the defaults that is about 432 KB. Past that
a loop would end in `budget_exceeded` with nothing returned, so the hint says to
repeat the read inside `execute_code` with `connecta.call` and reduce it there;
a host call's result is not bound by the inline cap, only what the program returns
(`L6` in [code mode](./code-mode.md)). A value over `L6`'s host-call bound returns
a paged handle instead, whose own hint is sized the same way.
When paging is available, `nextAction` is the page handle for either kind of call, because paging is
the one next step connecta can spell out exactly, while a reduction is a
program the agent has to write. `resultId` stays beside the exact `nextAction`,
so the handle is actionable without copying an identifier out of prose.
Oversized program returns carry the same route, with a bounded preview after
its notice fields. They stash the compact JSON return and page from offset 0;
see [program returns](./code-mode.md#results-and-projection). A run that completed
any write gets the same no-repeat warning. Oversized discovery responses carry
no paging route.

### Paging with connecta.result

Meta endpoints page inside a program. Native pools without code list `read_result` for the same bound handles. Program calls also
return handles for oversized values; see [program result limits](./code-mode.md#cancellation-and-limits).
A handle within the program's [read ceiling](./code-mode.md#connectaresult-and-connectaskill)
says to read it whole with `connecta.result(handle, { all: true })`, for one host call.
Past the ceiling, a read's handle says to loop `connecta.result(handle, { offset })`
until `!hasMore` only when every page at the connector's cap, plus two host calls
spare, fits the calls its program has left. At the default 20 calls and 24,000-byte
cap it doesn't: its hint then gives the pages
to read in this program and in each new one, and says to return the reduction so
far with `nextOffset` and continue from both, by `resultId`, inside the 15-minute
retention. A loop past the budget ends in `budget_exceeded` with nothing returned.
A write's handle says the write already ran and not to repeat it.
`connecta.result(handle, { page: 0 })` accepts those handles alongside direct
result IDs. Numbered pages are zero-based and mutually exclusive with offset.
Keep maxBytes fixed while incrementing pages. A direct call's
notice carries a `resultId`, `nextOffset`, and an executable `nextAction` when paging is available. Call its `tool` with its `arguments`: it uses `execute_read_code` when listed, `execute_code` on other code-enabled surfaces, and `read_result` with `{ id, offset }` on a no-code native pool. On code-enabled surfaces, when the hint offers the loop, read and reduce the result in one program. Leave `maxBytes` unset, because a smaller page spends more host calls:

```js
async () => {
  let text = "", offset = 0, page;
  do {
    page = await connecta.result("result-id", { offset });
    text += page.text;
    offset = page.nextOffset;
  } while (page.hasMore);
  return JSON.parse(text).items.map(item => item.id);
}
```

A page is `{ resultId, offset, bytes, totalBytes, hasMore, nextOffset?,
format: "text", text }`. The page size is clamped to the original call's inline
cap and a 32 KiB program bridge ceiling, with UTF-8 alignment and forward progress. Reassemble inside the sandbox;
returning pages unchanged can hit the program result cap. The admitted subject
and principal, endpoint/pool, request origin, connector, and tool bindings must
match. The host rechecks current access and whether the endpoint is read-only
before returning each page; a read-only endpoint or connector cannot read a write stash.
Caller arguments select no partition. A read-only endpoint blocks tools served as writes; classification overrides can serve source writes as reads.

A refused stash write cannot undo a downstream success. Direct calls and program returns produce
a paging-unavailable notice, without a handle or recovery action. A write's
notice still says it already ran. Activity records success; operator logs receive
a fixed warning without storage error prose. Never repeat a write to recover output.

A later request can read a program's retained result only after the producing run checks it against its final secret set and publishes it. Paging an unpublished result returns `result_not_retained` with `retryable: false` when a refusal marker is available, or `not_found` when no marker was stored. Never repeat a write to recover output. See [code mode R4a](./code-mode.md#results-and-projection).
A direct call's stash passes its own request's set when stored; a later direct call
in another request shares no set with it.

## Lexical discovery

`search_tools` and in-program `connecta.search` return the same flat discovery
page. Select tool rows from `page.tools`.
Both routes use the same flat page shape. Route policy, including read-program callability and ranking, and the 36,000-byte top-level or 256,000-byte program page budget can change rows and page boundaries even with the same schema options and registry. Top-level search omits schemas unless requested; programs
default to TypeScript signatures and schema-key metadata.

```json
{
  "catalogErrors": [],
  "tools": [
    {
      "name": "get_ticket",
      "address": "tickets.get_ticket",
      "classification": "read",
      "schemaFormat": "json",
      "inputKeys": ["id"],
      "requiredInputKeys": ["id"],
      "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }
    }
  ],
  "connectors": { "tickets": { "title": "Tickets", "guide": "connector:tickets", "guideSummary": "Ticket ids and states." } },
  "total": 1,
  "offset": 0,
  "limit": 8,
  "hasMore": false
}
```

`catalogErrors` is always present and serialized before tools. It contains
bounded typed failures from visible catalogs, including on an unscoped search
with healthy matches. Failed named accounts come first, followed by credential and permission failures, then other failures. OAuth
and operator credential failures carry the codes and `recovery`, `nextAction`,
and retry instructions described below. `provider_permission_denied` asks the
resource owner to grant access and carries no reconnect action. Discovery never
starts recovery. Failure messages use fixed text derived from the error code
and connector id, never connector-supplied error text. Non-auth failures retain `code`, `message`, `retryable` and any `retryAfterMs`. Provider permission failures add retry guidance. `unavailable`, `catalog_lookup_failed` and `unsupported_capability` may include a utility `nextAction`. A scoped search also keeps its bounded failure subset under
`queryAnalysis.catalogError` for clients that already use it.

An unscoped search gives each connector at most 5 seconds (or
`discovery.probeTimeoutMs` when shorter) under a nine-second probe-start and probe-deadline budget. Started health storage and a post-probe cache read can extend the response. A connector that recently timed out or failed slowly may be skipped for up to 60 seconds. A current health skip does not prevent serving a fresh peek; without one, an unscoped search suppresses the live probe and reports the recorded code and wait, or `not_asked` for a refresh lease. A usable stale catalog is served with that diagnostic. Native listing can probe when a skip would leave a connector absent, and probes past a refresh lease. When skipped: its entry keeps the recorded code with `retryable: true`,
`retryAfterMs`, and the message `Connector "X" was skipped because its catalog
lookup failed recently (CODE). Search with connector "X" to try it now.` A
connector the search never asked, because the budget ran out while it waited for
a probe slot, is not a failed lookup: its entry has code `not_asked`,
`retryable: true` and the message `Connector "X" was not asked: this search's
discovery budget ran out first. Search with connector "X" to try it now.`, and
no health is recorded for it, so the next search asks it. A connector another
search is refreshing (see [Stale listings](#lexical-discovery)) is reported the
same way, `Connector "X" was not asked: another search is refreshing its
catalog.`, with `retryAfterMs`. A scoped search bypasses search backoff and uses ordinary catalog resolution. Records are kept
per owner, admitted endpoint and described connector configuration. A healthy
connector whose catalog always takes more than 5 seconds and has no earlier
complete catalog can stay out of unscoped search; search it with `connector`,
or let any longer-deadline operation warm its complete catalog. See
[Discovery health](./architecture.md#storage-credentials-and-connectors).

**Stale listings.** An eligible unscoped search with a runtime tail, a usable expired peek, a live request and an acquired health slot can list the expired catalog at once. On owning scope close, it schedules at most four refresh attempts, bounded by discovery concurrency. An own-deadline timeout is eligible for deferred refresh only if its failure was recorded and the tail has time to claim and run it. Its `catalogErrors` entry has code
`not_asked`, `retryable: true`, `stale: true`, `ageMs`, and the message
`Connector "X" was not asked in this search, so its tools are listed from its
last complete catalog. Calls still check the live catalog. Search with connector
"X" to try it now.` A scoped search, `connecta.describe` and a native
`tools/list` skip this immediate expired-catalog shortcut.

When a connector does not answer an unscoped search, because
of a timeout, a skip after a recent one, the discovery budget, `unavailable`,
`rate_limited` or a retryable downstream failure, the search lists that
connector's last complete catalog if the same owner, credential and catalog
generation have one no more than 24 hours past its expiry. Its `catalogErrors`
entry then adds `stale: true` and `ageMs`, the milliseconds since the downstream
last confirmed that catalog, and keeps `code`, `retryable` and any
`retryAfterMs`. A downstream's own retry delay stays as it named it, and the
message then says to wait rather than to search again. A skipped connector's
`retryAfterMs` is when discovery next asks it, at most 60 seconds:

```json
{
  "connector": "tickets",
  "code": "timeout",
  "message": "Connector \"tickets\" did not answer discovery (timeout), so its tools are listed from its last complete catalog. Calls still check the live catalog. Search with connector \"tickets\" to try it now.",
  "retryable": true,
  "stale": true,
  "ageMs": 412000
}
```

A stale listing grants no dispatch authority. Calls, scoped search and describe use ordinary catalog resolution, which may use a current cache entry or a five-minute fallback after an eligible transient failure. The sample's “Calls still check the live catalog” means this separate ordinary lookup. A removal or reclassification takes effect once the refreshed catalog is accepted. Deployment
classification, hidden tools, pool grants and read-only endpoints apply to a
stale listing as they do to a live one. Authorization and permission failures,
refusals and malformed catalogs never list a stale catalog, and a partial catalog
is never stored or listed. An entry without `stale` lists no tools for that
connector. `queryAnalysis.catalogError` holds failures only.

An authorization or permission refusal also retires that credential's catalog
for later requests, in every isolate: it is neither listed nor reused, fresh or
stale, by discovery or by a call's five-minute fallback, until a listing
succeeds. On a connector with a shared credential this covers everyone using
that credential; on any other connector, only the caller refused. A credential
change, OAuth connect or disconnect, or operator invalidation has the same effect
at once for every owner. A stale listing is read again after its probe fails, so
any of these during the probe also takes the tools out of that search.

A refusal retires the catalog of the credential, OAuth identity and catalog
generation its attempt was dispatched under, whichever are current when it
answers, so another credential's catalog keeps working. A listing lifts only the
retirement it read before it asked the downstream; a refusal that lands while it
runs stays until a later listing succeeds. A custom connector's answer is
retained only if its credential did not change while it was listing. Connecta
cannot see which credential a custom connector sent, so a refusal whose
credential changed while it was listing, or cannot be read afterwards, retires
that connector's catalogs for every credential and owner.

Three limits follow:

- A custom connector's credential is compared when its listing begins and when
  it is refused. A change back to the same credential between them goes unseen,
  as does a connector sending a credential it kept from earlier. The credential
  actually refused is then not retired: its catalog can be listed stale if it
  becomes current again, until its first answer.
- A retirement that cannot be written is logged as `catalog fence failed` and the
  refusal is still returned. The catalog stays reusable until a later refusal is
  recorded, a listing replaces it or its stale limit passes.
- A connector whose `tools/list` keeps answering 401 or 403 has no catalog to
  fall back on, so every call that must resolve a tool through its catalog fails
  with that refusal until a listing succeeds. This includes a credential that may
  call tools but not list them, and the five-minute fallback does not apply while
  the catalog is retired.

`total` counts this response's matches. Offsets are stateless, so it stays the
same across a browse's pages while each catalog is unchanged, including one
listed stale, and can change if a catalog refreshes between pages or a connector
with no stale catalog starts answering.

A cached or authored catalog does not wait for a probe slot, so
`discovery.concurrency` bounds the connectors actually being asked. A probe that
runs out of its own deadline also starts one refresh in the runtime's tail
(`ctx.waitUntil`, or the Node listener's tracked equivalent) under the full probe
deadline, at most 20 seconds, and that refresh warms the next search. An unscoped
search that listed expired catalogs starts refreshes in the same tail once its
request has closed (the response handed off, or the program ended): at most four
per request and no more than `discovery.concurrency`, the least recently tried
catalogs first, so a deployment whose catalogs all
expired relists them over the searches that follow rather than all in one, and a
connector whose refreshes keep failing does not hold every turn. Each refresh first claims the connector's
discovery-health record, so concurrent searches start one refresh between them;
one that fails records health as any probe does. Without a runtime tail an
unscoped search asks an expired catalog's connector as before, and lists the
catalog stale only if the connector does not answer.

Tool rows carry the address, stored classification, and tool-specific
`guideRequired` and `guideRequiredReasons`. Rows carry no `annotations`:
`classification` is the served verdict, and a downstream's raw hints can
disagree with it where no override rewrote them. Describe returns a tool's
annotations, and hosts read the meta-tools' own from `tools/list`. Optional row
and page fields (`alsoOn`, `accountUnspecified`, `namedAccountUnavailable`, `descriptionTruncated`, schemas, `signature`,
`outputSchemaSource`, schema keys, `callable`, `guideRequired`, `connectors`,
`nextOffset`, `matchMode`, `absence`, `queryAnalysis`, `readyCalls`) are
omitted, never `null`, when they do not apply; only `catalogErrors`, `tools`,
`total`, `offset`, `limit` and `hasMore` are always present. Facts shared by every row of one
connector appear once per page in `connectors`, keyed by the connector id that
prefixes each row's address: the configured display `title` and the declared
`account` (`product`, `label` and any `address`) when present, and
`guide` and `guideSummary` when the connector has a guide. The map names only
connectors with a row, an `alsoOn` address or a ready call on this page and is
omitted when none has such facts.
Requested schemas have
`schemaFormat: "json"` for JSON Schema values or `schemaFormat: "text"` for
compact schema strings and TypeScript signatures. Compact schemas are text;
`inputSchema.properties` is meaningful only in JSON mode. Pagination counts
rows across connectors: `nextOffset` is present only when another page remains.

A `search_tools` page uses a 36,000-byte row-fitting target measured on its entire compact JSON text copy. When the next row would pass the target, the page ends before it with `hasMore: true` and a `nextOffset` that starts at that row; `limit` stays as requested. The minimum page retains one row if available, along with all applicable metadata, and can exceed the target. The complete serialized response, including the structured copy and escaping, must fit the 256,000-byte ceiling. If the first row and metadata cannot fit, the route returns `result_too_large`; request compact schemas or fewer schema details, or omit `fullDescriptions` where supported. The target is fixed, not configurable.
A program's `connecta.search` page ends the same way at the 256,000-byte
ceiling instead, because its result reaches the sandbox, not the host.

A row's `description` is a summary: the first complete sentence, joined to the
following ones until it reaches 40 characters, within 160 UTF-16 code units. Text
with no sentence end in that range is cut at a word and marked `…`. The row
carries `descriptionTruncated: true` whenever text was left out;
`fullDescriptions: true` returns the original text and no flag. Only `read`
rows and writes this scope refuses ([refused writes](#refused-writes)) are
summarized. Any other `write` row always carries its full, original
description and never `descriptionTruncated`, so a precondition stated late in
a write's description is on the page that finds it. Write descriptions share
one budget of 32 KiB UTF-8 per page in rank order: when the next write would
exceed what remains, the page ends before it with `hasMore: true` and a
`nextOffset` that starts at that write. A write whose description alone exceeds
the budget is returned alone on its page, complete. The inline page budget
still applies. `fullDescriptions: true` lifts the write budget, not the inline
one, and pages stay deterministic for an unchanged catalog.

Search tokenizes tool names, titles and full descriptions at punctuation and
camel-case boundaries. Whole-token matches, a small set of inflectional variants
and a few unambiguous abbreviations (`config`/`configuration`, `db`/`database`,
`doc`/`document`, `env`/`environment`, `org`/`organization`,
`repo`/`repository`, `var`/`variable`) preserve recall without admitting
arbitrary mid-word substrings. Document frequency weights rare domain terms above
ubiquitous action terms. A term weighs most in the name, then the summary, then
the title (`title` or `annotations.title`), and least in the rest of the
description, which stays searchable but is weak evidence. Two weaker zones count
toward coverage but never make a match complete: the owning connector's
configured title and description, which match every tool of that connector (so
`money` reaches a connector titled "Money tracker") without making the word
commoner, and a tool's top-level input property names and their descriptions,
which count toward document frequency like any tool text. Input property
text is indexed up to 512 UTF-16 code units per tool and 131,072 per catalog, in
catalog and property order; text past either budget is not searchable. A tool's
score is then
multiplied by the square of the share of the query's total rarity it covers in
any zone, so rare words in a description's tail outrank a common verb in a name,
and a tool covering every term is unaffected.

Exact tool names and canonical addresses rank first, so `get_issue` beats
`get_issue_status` even when a connector is named `issue`. A tool named only by
an action word, such as `search`, is exact when it is the whole query, not when a
longer query contains that word. Exact configured connector IDs, full display
titles, every word of a connector ID in any order, and recognized service names
rank next. Among connectors the query names, the one with more ID words named
ranks first, so `work mail threads` ranks `mail_work` above `mail`. Three tiers
follow:

1. Complete matches: every term is in the name, title or summary. A tool on the
   connector the query or scope names need not repeat that connector's name.
2. A hatch whose operation vocabulary matched, and a tool whose name states a
   query word other than an action or the connector, with the remaining terms in
   the rest of its description.
3. Every other match.

When a complete match exists, tier 3 keeps only tools covering every term
somewhere, covering at least two terms, or whose name states a term at least as
rare as the query's average. Otherwise it keeps any match. Within a tier, read
rows rank before write rows unless a query word states a write: a fixed English
list such as `create`, `send`, `update`, `delete`, `add`, `archive`, `reply`,
`schedule`, `put` or `refund`, or its present-tense inflection (`updates`,
`copies`, `updating`). A past participle describes records ("files uploaded
today") and never counts. Write detection is English-only; a word in another
language never counts as a write. A query whose first word outside connector
names is `list`, `get`, `find`, `search`, `show`, `read`, `fetch`, or `count`
still ranks reads first. In `execute_read_code`, after exact matches, connector rank and match tier, the sort favors tools that pass the read-program classification check, even when the query asks for a write. Check `callable: false` separately for scope restrictions. Writes stay on the page
either way. Score and catalog order break the remaining ties.

A searched tool that several connectors offer identically (same name,
classification, description, annotations, input schema, declared output schema,
whether its connector has a guide and requires it, whether
`execute_read_code` can call it, and whether it is `callable: false`) appears once, at its best rank. Any per-address
fact a row shows is part of that identity. Output schemas observed from earlier
results are local to one process, so they never affect grouping, and a grouped
row shows no observed schema. The row's `alsoOn` lists the other
addresses in rank order. Each is an independent address and shares the row's callable status, and `connectors`
carries its connector's title, account and guide. The row shown is the one whose exact
address is the whole query. Otherwise it is the group member whose connector ID and
title words the query names most, then the best-ranked, so
`home threads` shows `mail_home.search_threads` with `mail.search_threads` in
`alsoOn`.

A row carries `accountUnspecified: true` when another connector the caller can see,
with the same declared [`account.product`](./integrating.md#name-accounts-of-one-product),
offers the identical tool, whether or not that connector is in `alsoOn`. The row's
`address` is then one account of several, not a default. For a write, use the
account the user named, otherwise ask; for a read, choose an account or query each.
Three things clear it:

- a `connector` scope;
- a query that is nothing but the row's exact address, such as `work_gmail.send_message`;
- on a `read` row only, a query that names one account of the product by its whole
  `label`, whole `address` or exact connector id, set off by spaces, quotes or
  ending punctuation. Where one name contains another, only the longer counts, and
  a name that is only words of the product, as in `gmail search threads`, names
  none. Matching normalizes Unicode and folds case.

Nothing else in a query clears a write row, because free text mixes sender,
recipient and content. An account named in the text is still the address a grouped
row shows. A connector with no usable catalog is excluded. A connector listed from a stale catalog still counts, even though its `catalogErrors` entry carries `stale: true`. A browse marks its rows the same way.

When the query names an account that way but that account's catalog did not
answer (an entry without `stale` in `catalogErrors`), no row is that account's.
Selected named-account errors lead `catalogErrors` together, and every row of the same product carries
`accountUnspecified: true` and `namedAccountUnavailable: { connector, code,
retryAfterMs? }`, the named connector and its entry's code and wait. Those rows
never share a group with another product's identical tool, so the warning stays
with the addresses it applies to, and search offers no `readyCalls` on that
product's other accounts:

```json
{
  "name": "list_entitlements",
  "address": "billing_ios.list_entitlements",
  "accountUnspecified": true,
  "namedAccountUnavailable": { "connector": "billing_android", "code": "timeout" }
}
```

Search with `connector` set to the named account to ask it directly, rather than
calling another account's row. A named account listed stale answered from its last
complete catalog and is selected as before.

Only rows the caller can already see are grouped, and a write refused
on a read-only connector never shares a row with the same write a writable
connector runs. `total`, `offset` and `nextOffset` count
rows after grouping. A browse lists every address and groups nothing.

A short shared synonym map widens a query word on every connector, as an
ordinary whole-token match ranked below the word itself: `email`/`mail`/`gmail`,
`schedule`/`calendar`/`agenda`, `meeting`/`event`,
`money`/`finance`/`financial`/`payment`,
`spend`/`spending`/`expense`/`transaction`, `bill`/`invoice`,
`file`/`document`, `changed`/`modified`/`updated`, `task`/`todo`,
`workout`/`exercise`, `revenue`/`mrr`/`income`/`sales`,
`subscriber`/`subscription`, `deploy`/`deployment`,
`contact`/`person`/`people` and `feed`/`timeline`. A shared synonym makes a
match complete only when no searched tool states the word itself in its name,
title or summary. Words with a second sense that ties unrelated records, such as
`run`, `chat`, `message`, `activity`, `recurring` or `post`, stay out of it.

A maintained provider may declare `searchSynonyms`: groups of single lowercase
words its users and its vendor use for the same record, such as `household`
and `family` for Church Community Builder. A query word then matches that
provider's tools and operation vocabulary through any word in its group, as an
ordinary whole-token match ranked below the word itself. Provider synonyms never
widen another connector's matches. Church Community Builder declares
`person`/`individual` and `household`/`family`; Granola declares
`meeting`/`note`.
An exact connector ID or title query browses that connector's tools, even when
individual tool names or descriptions mention that identity. Connector identity
terms that never occur in its tools need not be repeated in every tool description.

An explicit unknown `connector` scope returns no tools and an `absence` record:
`{ service, message, configuredConnectors }`. The message says
`No connector for "X" is configured for this endpoint.` Unscoped queries naming
recognized services such as GitHub, Linear, Supabase, or PostHog do the
same when no visible connector ID or title names that service. Search treats the declared
`account.product` of a connector without a title as its title. This service-name
vocabulary is query interpretation, not an inventory of configured providers.
For other service names, use the explicit `connector` scope. An unavailable
catalog is a catalog failure, never an absence. Absence records and catalog
errors use only the endpoint's tools; a connector the endpoint does not serve
is indistinguishable from an unconfigured one.

If no tool covers every search term, in any part of its text or through one
operation of its vocabulary, wider any-term fallback remains available for
ordinary action/object searches and the page carries `matchMode: "partial"`.
A service absence suppresses that fallback, so `GitHub get issue` cannot return
Linear issues or Supabase projects. Tool rows expose no scores or
per-result query coverage. `queryAnalysis` partitions at most eight terms of at
most 64 characters into `representedTerms`, `otherResultTerms`, and
`unmatchedTerms`, marking longer input `truncated`. Its guidance distinguishes
partial matches, unavailable catalogs, unknown scopes, and genuine no-match
results. A non-empty query with no ASCII lexical terms returns no tools with
bounded no-match analysis. An empty or whitespace-only query browses.

## Downstream input on direct calls

On MCP 2026-07-28, `call_tool` and `call_destructive_tool` relay a downstream
`input_required` through connecta's own `requestState`. This requires an
authenticated principal and a vault with `requestStateKey`, `seal`, and `open`.
The original request must be retried with identical arguments. Connecta
continues only the same connector and resolved address, after the normal
identity, pool, classification, schema, and admission checks.

The signed `createRequestStateCodec` envelope contains a version-2
`downstream` discriminator, connector id, and vault ciphertext. The encrypted
payload binds the principal, endpoint including its pool path, meta-tool,
submitted address and resolved target, arguments digest, round, original expiry,
and one-use nonce. It carries the opaque downstream state byte-exact, bounded
private state history from earlier rounds, and a map
from connecta's numbered `downstream/<connector>/<index>` keys to the original
downstream keys and elicitation modes. Neither the opaque state nor the original
keys appear in agent output. Each round consumes a TTL-bound storage CAS before
dispatch; tampering, expiry, changed arguments, cross-principal/pool reuse, and
concurrent or repeated consumption are refused.

Only well-formed form and URL elicitation declared by the client on that request
is forwarded. An empty `elicitation: {}` declaration means form support, as in
the spec. Capabilities are checked again on retry. Unknown response keys are
ignored; recognized bare responses are validated and renamed back before being
sent downstream. Accept, decline, and cancel all continue the pending downstream
call, so the downstream can finish or terminate it. URL acknowledgements and
decline/cancel carry only their action. Sampling and roots remain unsupported
under [#703](https://github.com/zackbart/connecta/issues/703).

URL elicitation retains the downstream-provided URL unchanged. It must be HTTPS,
have no URL userinfo or control/space characters, contain no credential known to
the sent-secret boundary, and remain byte-identical through agent redaction.
Connecta refuses unsafe URLs instead of rewriting them. Messages begin
with `Downstream <connector>:` so the host can display who supplied the prompt;
the host owns consent and browser navigation. Connecta never adds credentials
or follows the URL. Messages pass the ordinary agent-output redaction boundary.
A form is refused if that boundary would change its schema, including property
names, enum values, or annotations; the host never receives a rewritten answer
contract. Prompts, raw continuation results, discovery, and continuation-time
catalogs that echo any round's opaque state are refused before redaction, paging,
stashing, error shaping, schema observation, or cache publication and reuse.
This includes bounded percent-decoded and JSON-escaped views, encoded echoes,
short state, and serialized
numbers, booleans, and null. No prompt, state,
response, arguments, or raw error reaches activity, logs, or status.

Connecta's confidentiality guarantee covers its own handling and persistence of
`requestState`. Checks for state echoed in downstream content are defense in
depth; a downstream's deliberate disclosure of its own state is outside that
guarantee. Binary blobs are not decoded to look for echoes.

`input_required` means the downstream call is pending input. The handler may already have changed the target. Continue the same call with identical arguments, the sealed `requestState` Connecta returned, and the `inputResponses`. If continuation is unavailable, reconcile the target before making any fresh write.
The sealed arguments digest prevents using that continuation for fresh write
arguments. A timeout or other failure during a continuation leaves its nonce
spent, so it cannot authorize a second attempt. Write continuations stop at an
HTTP 401 or redirect before the SDK can refresh authorization or resend the call;
an ordinary write lets the refresh run and stops only the resend.
HTTP 403 scope escalation also remains disabled. Read continuations retain normal
OAuth refresh behavior.

Auth recovery and downstream input are distinct state variants, with only one
active in a round. An auth retry can reach downstream input within the same
three-prompt, ten-minute window. A downstream continuation that fails auth ends
with the ordinary failure; it does not replace its pending state with an auth
replay. Downstream payloads and input responses are capped at 64 KiB, with at
most 16 inputs and 256 characters per downstream key. The combined private
state history is also capped at 64 KiB. Sealed wire state is
capped at 128 KiB. `input_required_invalid`, `input_required_limit`,
and `input_required_unsupported` are non-retryable typed failures;
A round-limit refusal returns `error.code: "input_required_round_limit"` with `retryable: false`. For a suspended write it also carries `writeOutcome: "unknown"`.

For a read, programs and in-process meta-tools return
`input_required_unsupported`, with a `nextAction` naming the equivalent direct
call and bounded original arguments. A downstream asks for input from inside
its handler, so a write that suspends may already have applied. A write's
`input_required_unsupported` is `retryable: false` with
`writeOutcome: "unknown"`, carries no `nextAction`, and its `retry` says to
re-read the target before any fresh call; a program counts it in
`writes.unknown`. A direct write whose input cannot be relayed (no sealing
vault, the round limit, or private state over its cap) also carries
`writeOutcome: "unknown"` and is never told to start a new request.
Programs never receive downstream state or prompts, and never restart to
fulfill downstream input.

## Authorization recovery

Every native pool lists `authorize_connector`, including pools without code.
If a connector’s tools are missing, use its id from that tool’s granted-connector
list to request a typed handoff. Give the URL and instructions to the operator;
after repair the host must refresh its tool list before it can call the repaired
tools (degraded lists carry a 60-second cache hint, as described under [Native tool surface](#native-tool-surface)). A host that keeps its first list needs a
reconnect or a new conversation; on a pool with `execute_code`, a program can call
them by address without one.
Listing never creates a handoff. Authorization accepts only connectors already
granted to this request; it cannot enable a connector or expand pool scope.

On MCP 2026-07-28, a host declaring `elicitation.url` receives
`resultType: "input_required"` when an eligible call or program needs recoverable
connector authentication and the admitted identity may manage that connector.
Read-classified calls may re-run after a mid-handler auth failure only when
their classification came from a catalog accepted within its TTL. Stale
fallback catalogs cannot authorize post-entry recovery. A write may
elicit only when Connecta's own pre-invocation credential resolution
reports a missing grant, a missing credential slot, or required consent before
refresh. Its handler and transport have not been entered. Programs also require
that every entered call has a fresh read classification during this run.
The `connecta_auth` input request uses `elicitation/create`,
`mode: "url"`, fixed copy, and an identity-checked `/connect/<id>` link built
from configured `publicUrl`. OAuth consent stays in the browser; a credential
slot uses the authenticated operator UI. `authorize_connector` uses the same
flow for explicit connect and restart. There is no legacy shim.

Some hosts declare `elicitation.url` but never show the prompt. The
`input_required` result ends Connecta's request, so the server has no wait to
bound: such a host waits on its own tool timeout and returns nothing to the
model until then. Two settings return the handoff instead:

- `authElicitation: false` in deployment code, at the top level or on a pool,
  turns the prompt off for that endpoint. A pool inherits the deployment value
  unless it sets its own, in either direction; a person routed to their pool at
  plain `/mcp` gets the pool's value. Auth-gated calls and `authorize_connector`
  then return at once with the same result a host without URL elicitation gets:
  the recovery envelope below, with `authorizationUrl` and `nextAction`.
- A request carrying the header `x-anthropic-client: Cowork` gets that same
  result without configuration. That host declares URL elicitation, never shows
  it, and answers `cancel` only at its 180-second tool timeout. The header only
  selects the handoff over a prompt; it grants nothing, and a request that
  forges it only loses its own prompt.

Either way, the handoff links keep the identity binding described above and,
use sealed short links when possible, with a sealed inline fallback if short-link storage fails. A signing-only vault instead issues a readable encoded handoff containing the initiating principal and cannot serve URL elicitation. Neither link contains a downstream credential or authenticates the browser; see [connect links](./auth.md#short-connect-links). Pending prompt state
from an earlier request still verifies and resolves as usual.

For an operator-managed credential, an explicit `authorize_connector` returns
`recovery: "ready"` when the declared credential fields are configured. This
reports local presence, without testing the key or remembering earlier requests.
The message is conditional: if a call just failed with an authentication or
operator-configuration error, give the retained `operatorUrl`, `credential` and
`instructions` to the operator; otherwise proceed with the requested call.
Without the optional UI, the message retains the deployment configuration
needed for recovery. A missing, unreadable or mismatched slot returns the
operator handoff or `unavailable`. The explicit authorization result has its own
type; authentication errors never carry `ready`. OAuth sign-in and restart
behavior is unchanged.

The host echoes `requestState` and its bare `inputResponses.connecta_auth`
response on the original `tools/call`. Accept re-runs the original call; it
does not prove browser consent completed. Decline or cancel ends without
dispatch or another prompt, with `auth_declined` or `auth_cancelled`. A client
can answer without showing anything, so neither code means a person refused, and
Connecta cannot tell the difference. When this caller may still connect, the
refusal carries the handoff this connector would get on a host without URL
support (`connector`, `recovery`, `authorizationUrl` or `operatorUrl`,
`instructions`), plus `nextAction: { url, purpose }`:

```json
{
  "code": "auth_declined",
  "message": "The client declined the connection prompt, possibly automatically, so the user may not have seen it. Nothing was retried.",
  "retryable": false,
  "connector": "service",
  "recovery": "oauth",
  "authorizationUrl": "https://connecta.example/connect/service?h=...",
  "nextAction": { "url": "https://connecta.example/connect/service?h=...", "purpose": "..." }
}
```

On `execute_code` and `execute_read_code`, these refusals carry the same JSON in
`content` without `structuredContent`, since they report no `hostCalls`.

Give that link to the user once, then stop. Do not prompt again, retry, or reach
the service another way until they confirm. If they already refused this
connection in the conversation, only mention that the link is available.
A failed signing or storage step leaves the refusal without a link. Its message
says so: unless the user refused this connection, repeat the request once for a
new link, then give that link to them, and stop if that repeat also fails. Connecta
keeps no record of which clients refuse, so each new prompt to such a client
ends the same way. Three prompts are allowed
within one ten-minute retry window, then `auth_round_limit` ends the flow.
Each state can be consumed once; concurrent or repeated retries are refused
before dispatch. Accept does not mean a browser has opened the link, so every link
in a flow stays live. A `force: true` flow's links, including a refusal's, share one
reset: the first verified visit performs it and later visits continue it. A visit
during a running start returns 409 without spending its link, and says to start a new
connection request if it persists, because a new call is a new flow. A failed start
lets the flow's next visit begin again.
Host-owned invocation facts record the auth failure's origin and entry into
all calls, including each classification, catalog freshness and classification
digest. Raw fetches and custom connector transports cannot establish recovery
eligibility. Each accept retry rechecks all previously entered reads before
restarting a program or direct call. A write classification, changed digest, or
stale catalog returns `auth_replay_refused` and reconciliation guidance.
Each round also checks its own invocation facts. Normal stale-fallback calls
retain their existing behavior.
An auth failure after a write handler or transport was entered keeps its
ordinary error code and manual `/connect` guidance where available. Unless a
maintained provider's complete ledger records an auxiliary resource read and
proves that only auxiliary resource reads and authentication token mints departed,
it also carries `retryable: false` and `reconciliationRequired: true`:
the write may have partially run, so reconcile its target before retrying after
connection. An explicit `writeOutcome: "unknown"` always keeps this guard.

State integrity, expiry, principal, endpoint, and tool failures produce the
SDK's JSON-RPC `-32602` with `data.reason: "invalid_request_state"` before the
handler runs. Changed arguments or code produce a typed `invalid_request_state`
tool failure before dispatch. Retry state grants no access; each request still
passes current identity, pool, connector visibility, and management checks.
Hosts without URL support, endpoints with `authElicitation: false`, and hosts
that hide URL elicitation keep the recovery envelope below, with a `/connect`
URL when this deployment can issue one. Without an interactive provider,
signing vault, or configured public URL, automatic elicitation is unavailable.

`downstream_oauth_required` means the connector needs an OAuth grant.
`auth_required` means its operator-managed credentials or configuration need
repair. Both carry the recovery envelope below. `provider_permission_denied`
means the provider refused a permission or scope; ask its resource owner or
administrator to grant access before retrying. It does not invite a reconnect.

A host rejected before MCP dispatch gets HTTP 401 or 403 with
`error.code: "host_auth_required"`, `recovery: "host_connection"`, and the auth
adapter's original `WWW-Authenticate` challenge. Custom streaming or non-JSON
responses keep their body and expose `Connecta-Error-Code` and
`Connecta-Recovery` headers instead. Repair the host's connecta
connection or endpoint grants. This cannot be fixed by `authorize_connector`.

An OAuth call failure uses this envelope:

```json
{
  "code": "downstream_oauth_required",
  "message": "...",
  "retryable": false,
  "connector": "service",
  "operation": "service.read",
  "recovery": "oauth",
  "authorizationUrl": "https://connecta.example/connect/service?h=...",
  "instructions": "For the person opening this link: sign in as the user who requested this connection; ...",
  "nextAction": {
    "url": "https://connecta.example/connect/service?h=...",
    "purpose": "Give this link to the user, unchanged, then stop. Retry after they confirm."
  },
  "retry": "Retry service.read after the operator completes recovery."
}
```

`recovery` is `oauth`, `operator_config`, or `unavailable`. On hosts without URL
elicitation, auth errors carry the same handoff fields that `authorize_connector`
returns for the admitted user, connector, and pool. Direct calls include them in
`error`; program `connecta.call` failures include them in `error.data` and
`error.details`. Search `catalogErrors` and scoped `queryAnalysis.catalogError`,
and describe `errorDetails`, carry them too. When an auth error includes a
handoff, give it to the user or operator. An error that carries a handoff says
so in `nextAction`, because calling `authorize_connector` would only return the
same thing:

- a link: `{ url, purpose }`, with `url` equal to `authorizationUrl` or `operatorUrl`;
- no link (`unavailable`): `{ action: "contact_operator", purpose }`, with the
  repair in `instructions`;
- after a write of unknown outcome, or with `reconciliationRequired: true`, either
  `purpose` says to re-read the write's target once they confirm, never to retry.

`message` drops its route text the same way. The typed fields are unchanged:
`nextAction` repeats a link, it does not replace `authorizationUrl`, `operatorUrl`,
`credential` or `instructions`. `nextAction` keeps
`{ tool: "authorize_connector", arguments: { connector } }` in two cases: when no
handoff could be attached, as for a request that has no handoff factory or whose
signing failed, and in a program's terminal `write_outcome_unknown`-family result,
which carries no handoff fields and so holds no link. A URL-elicitation host's
call that falls back to a link gets the same `{ url, purpose }`.

The class-specific handoff is:

- `oauth`: an `authorizationUrl` to connecta's `/connect/<connector>?h=...` route
  and instructions to sign in as the initiating user;
- `operator_config`: an `operatorUrl` to the mounted connection UI, plus the
  declared credential label and field names/guidance; or
- `unavailable`: an honest deployment/configuration message.

The class follows what the connector declares, not how it was authored: a
`remoteMcp()` connection using `auth: { type: "credential" }` declares a slot
and no OAuth flow, so it uses `operator_config` when both vault and UI are
configured. Without either it returns `unavailable`, never a dead UI link.

Errors mint at most one handoff per connector per direct call or program run,
including concurrent and repeated call or catalog errors. The request reuses the
same signed URL; a later request can issue a fresh one. Issuing a link is
stateless and starts no consent. Errors never request `force`; use an explicit
`authorize_connector` call for a restart or a fresh expired link. URL-elicitation
hosts keep the existing prompt and retry flow.

The tool accepts no secret and starts no downstream consent. `force` applies
only to OAuth and requests a restart when the verified browser opens the signed
link. That visit may discard the stored grant before restarting consent. Static credential values are written
only through the same-origin interactive-user credential route, and only for a
connector visible to that user with the relevant shared or personal management
permission; Issuing an OAuth link, `force` included, requires that permission too. The
`/connect` visit and callback both verify the same initiating user under Clerk or
Cloudflare Access, including for shared connectors.

Copy `authorizationUrl` exactly as returned. Do not decode or re-encode its opaque,
unpadded base64url handoff token. If the link is invalid or expired, request a fresh link with
`authorize_connector`. The URL expires after fifteen minutes and carries no browser authentication.
A signing credential vault is required; deployments without either interactive provider return `unavailable`
with a clear configuration message. Status reads stay passive and never expose
a downstream authorization-server URL. These routes work without the UI. After OAuth consent or a credential update, check the original failure. If it has `reconciliationRequired: true`, `writeOutcome: "unknown"`, or `code: "write_outcome_unknown"`, re-read the affected target before deciding whether to make a fresh call. Otherwise follow the operation's recovery instructions. The next call reads a static credential update from the vault without a redeploy.

## Routing recovery

Predictable local refusals carry structured recovery on both result modes. An
unknown connector suggests an unscoped discovery query derived from the
attempted tool name; an unknown tool scopes the same query to the connector that
answered. The suggested route follows the route the caller took:
`tool: "search_tools"` for a top-level call, `function: "connecta.search"` with
the same arguments when the miss happened inside `execute_code`, which has no
way to call a tool. On a writable endpoint, `call_tool` reaching an unannotated,
write-capable, or destructive tool returns `destructive_tool_requires_approval`
with `nextAction` for `call_destructive_tool` and the canonical address. Nothing
is dispatched, and the message ends with the tool's full description, so steps
the description requires before the write are seen before it is sent. On a
read-only endpoint every write path returns `read_only_endpoint` with no
`nextAction`. Its message says no write route exists, not to try another route,
to tell the user, and that only the operator can provide a writable connection.
Nothing is executed by these records.

`connecta.describe` keeps failures inline, so one miss cannot discard the other schemas. Lookup misses get route-aware discovery actions, and close tool-name misses can add up to three suggestions. Catalog failures have the same authorization handoff exception as search; other catalog failures carry bounded code, message, retryability and any retry delay. The per-entry rules are
[code mode](./code-mode.md#connectadescribe)'s `S4`.

### Echo budgets

An error envelope is not size-guarded the way a result is, and every echoed byte
lands twice — in the text content and in `structuredContent` — so a 50 KB
invented address once produced a 200 KB refusal against a 1 KB result cap. Every
caller-authored string a refusal repeats therefore gets 512 UTF-8 bytes, and
what happens over budget differs by field.

| Field                                                                         | Over 512 UTF-8 bytes                                        |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `args` on `call_tool` and `connecta.call`                                     | dropped whole; `purpose` says to re-send what was just sent |
| the attempted address                                                         | clamped with a trailing `…`                                 |
| unknown `connecta.result(id)`, `authorize_connector.connector`, `skills.name` | clamped the same way                                        |
| `search_tools.connector`                                                      | rejected with `invalid_args` before catalog lookup          |

Arguments are schema-filtered before budgeting. `writeOnly: true` values are
omitted at any depth, including array items and prefixes, local `$ref`/`$defs`,
and `allOf`. `oneOf`/`anyOf` alternatives must agree on sensitivity. Unresolved
or remote references, sensitive `patternProperties`/`additionalProperties`
schemas, unsupported sensitivity rules, and traversal limits omit the entire
echo. A private array element omits its containing array to keep indices intact.
`argsRedacted: true` marks partial or withheld echoes. Use them only to identify
the target for reconciliation; any new call requires the original arguments.
The filtered snapshot is never clipped: over-budget arguments are dropped whole.
The address gets the opposite rule
because it is the thing being corrected: a clipped one still identifies the
mistake, and a short one — every real one — comes back exact and untagged. A
scope is rejected outright because a clipped one could select a different
connector. A failed result-storage read returns typed `unavailable` without
exposing backend error text.
Submitted `writeOnly` values also enter the call's sent-secret output redaction
set, including property names inside private object subtrees. Downstream
result and error text quoting them, in raw or credential-supported encoded
forms, or any run of eight consecutive units of one, is redacted before
direct-call output, program returns, logs, and emits, or result stash
persistence; paging in a later request reads already-redacted bytes. A
program's `connecta.read` resources, connector usage guides, and downstream
`connecta.skill` files take the same rules before the program sees them. JSON
stays valid: a matching number or boolean becomes `"[redacted]"`. Empty private
strings are exempt. A private value of one to three characters is withheld only
where a whole string, property name, number, or boolean equals it; one of four
to seven characters is also replaced wherever it occurs in result and error
text. Typed classification, retry facts, and write outcome remain.
Work limits withhold the affected text without failing the call. See
[output redaction](./auth.md#what-a-servers-errors-may-say)
for the shared encoding, budget, and argument-filter contract.

Activity records each of these refusals with the coarse `friction` class derived
from its typed error code — `tool_not_found`, `schema_retry`,
`destructive_reroute`, `auth_required` — and clamps the caller-authored
`connectorId`, `toolName`, and `address` it keeps, both under
[code mode](./code-mode.md#activity)'s `V2` and `V3`. Optional
[operation history](./operator-ui.md#opt-in-to-operation-history) records
search, skill and result reads and `authorize_connector` calls with fixed
names, without arguments, links or payloads;
it is off by default and separate from downstream-call counts. A `call_tool` result too
large to return inline is the one exception: it is friction
(`result_too_large`) on a call whose `outcome` is still `"success"`, so it
carries no `errorCode`.

Recovery actions outside the tool namespace use `nextAction.action` and a
`purpose`: `reconnect_host` repairs inbound HTTP authentication (separate from
connector OAuth), `contact_operator` reports catalog or utility availability,
`inspect_capabilities` requests a supporting client/operation, and
`recover_result` requests a retained handle or an honest missing-output report.
Unsupported task, Skills, and resource capabilities use the non-retryable
`unsupported_capability` code with `inspect_capabilities`. Missing or expired handles have `code: not_found`; storage outages retain
`code: unavailable`. Neither action authorizes anything or replays writes.
Unknown skill names and connectors without a guide retain their local lookup
diagnostic with `code: not_found` and a `nextAction` calling `skills` with no
name to discover available names. They do not request service restoration.
The server's search page contract states action discriminators compactly; action
advice is additive, while catalog error and authorization handoff fields retain
their detailed contracts.
A spent read continuation's fresh-call action takes precedence over generic
retry advice, while auth and provider permission repair prerequisites and unknown-write reconciliation remain
in force. HTTP 401/403 responses preserve the adapter status and challenge. JSON responses
carry the host recovery envelope. Custom non-JSON responses preserve their body
and lifetime, with the same typed facts in `Connecta-Error-Code`,
`Connecta-Recovery`, and JSON-encoded `Connecta-Next-Action` headers (also exposed
to cross-origin hosts).

## Recovery limits

Typed `invalid_args` failures without validation findings point to scoped schema
inspection. `not_found` asks the caller to verify the resource id, account and
visibility. `unavailable` asks the operator to restore connector availability.
These use `nextAction` for an executable action and `retry` for explicit limits.
An uncertain write has no safe replay action: read its target to reconcile its
outcome before deciding on any fresh operation. Host authentication requires
reconnecting the host; downstream authorization handoffs repair credentials;
provider permission denial requires the resource owner to grant access.

## Argument recovery

Standard API hatches refuse marker containment in request paths and query
keys/values. Body fields and named kit writes refuse whole `[redacted]` values
(including decoded spellings) and withheld links, before sending. Longer prose
such as `the log says [redacted]` is allowed. Obtain the original value/link or
omit its field: do not copy `{ "token": "[redacted]" }` from a read into a write.
These rules check agent arguments; a body composed later from internal reads
is not rescanned as a whole. Legacy tools and remote MCP keep their own rules.

Pass signed hatch and named-list cursors back unchanged. They authenticate the
continuation and bind its connection, personal owner and arguments; hatch
search/details cursors also bind the index content.
When the connection acts as a different downstream identity per caller, the
signature also binds the admitted caller and pool owner. These identities are
not included in the readable cursor. Fixed shared identities keep the shared
binding. For example, a cursor issued to `alice` on a caller-mapped connection
is refused when `bob` presents it, before any downstream request. An altered cursor
or changed scope/index is `invalid_args`. Start discovery again after that
refusal. Cursors survive restarts with persistent storage. A signing-key load failure is retryable `unavailable`; operators can follow [cursor-key recovery](./deploying.md#recover-a-cursor-signing-key).

A remote MCP tool's advertised `inputSchema` is checked in the shared invocation
path before admission and provider dispatch, so a mismatch is the non-retryable
`invalid_args` identically on `call_tool`, `call_destructive_tool`,
generated-code failures, and rejected promises. The error names the connector and
operation and carries one recovery envelope, `validation`:

```json
{
  "issues": [
    { "path": "/limit", "expected": "at least 5", "received": "4" },
    { "path": "/mode", "expected": "one of \"fast\", \"safe\"", "received": "string" },
    { "path": "/<key>", "expected": "one of the accepted keys: mode, limit" }
  ],
  "acceptedKeys": ["mode", "limit"],
  "example": { "mode": "fast", "limit": 5 }
}
```

Use `validation.issues` to correct the reported arguments and check `validation.truncated` for omitted or clipped details. The human-readable message is a bounded summary and may omit findings independently.

A refusal contains only names and literals the published schema declares at
non-sensitive positions, numbers allowed by the bound rule below, and fixed
placeholder text. It never contains a submitted string or object key, in the
message, a finding, `acceptedKeys` or the example. A position is sensitive when
it or an ancestor is `writeOnly`; a named tool's input schema marks each request
secret that way. API hatch findings name only the operation contract's
properties and enum members, as `*_api_details` publishes them.

- `path` is a JSON Pointer naming declared properties and array indices; `/`
  denotes the whole value. The first key the schema does not declare (a misspelled argument, a map key)
  reads `<key>` and ends the path, e.g. `/headers/<key>`.
- `expected` states the constraint that failed, then every other constraint
  the position declares: bounds, property and item counts, `multipleOf`,
  `pattern`, `format`, `uniqueItems`, enum members, `dependentRequired`
  (`string (required with tags)`). A sensitive position never renders an enum,
  `const` or pattern literal. Each position gets one finding.
- `received` is the submitted JSON type, `missing`, or, for a numeric bound at
  a non-sensitive position of a named tool, the submitted number.

At most eight findings are returned, each field clipped (path and expected 256
characters, received 64), and `truncated: true` says something was omitted or
clipped.

`example` is one valid call synthesized from the published schema and checked
against the same validator. It never copies a submitted value, and a sensitive
position never renders a schema literal (`enum`, `const`, `default`,
`examples`). Complex or unsatisfiable schemas get `exampleUnavailable` instead.
Synthesis detects recursive references and shares a 128-node work budget.
Invocation uses only this schema example, never a connector's copy of the
call, unless the connector states `exampleUnavailable`. API hatches
(`*_api_read`, `*_api_write`) always do: their generic schema says nothing
about an operation's arguments, so the reason points to the operation's
`*_api_details`.

`acceptedKeys` names the tool's top-level arguments. `conditionalRequirements`
lists known `dependentRequired` and `dependentSchemas` requirements by
property name; `if`/`then`/`else` conditions are schema subtrees and are not
rendered. The envelope has a 4 KiB budget:
optional detail, then the example, then trailing findings are dropped whole,
with `truncated: true`. A `repair` object a custom connector passes contributes
its received types and schema facts. A custom connector's own findings must
follow the same rule. Operator records contain only checked failure facts,
never findings or examples.

When `issues` and `acceptedKeys` are present and nothing was truncated, the
findings name the fix, so the envelope has no `nextAction` and `retry` leads.
Otherwise `nextAction` points to discovery scoped to the same connector and tool
name, with the purpose "Only if the validation above is not enough: inspect the
schema.", routed like any other miss: a program to `connecta.search`, a top-level
call to `search_tools`. `example` is synthesized from the published schema and
checked against its validator; a plain required string reads as a named
placeholder such as `"<id>"` rather than an empty string, which would pass local
validation and reach the downstream. A schema that refuses the placeholder, and a
`writeOnly` position, keep the plain sample. `retry` says to correct
the listed arguments and reissue the original operation. What the local
validator declines to evaluate is [code mode](./code-mode.md#errors)'s `E8`.

Earlier releases returned `validation.issues[].code` (the schema keyword)
and a separate `repair` object. Both are gone from responses; a custom
connector may still pass `code` and `repair` to `ConnectorCallError`, which
folds `repair` into `validation`.

Unknown-address errors list `configuredConnectors` from the current endpoint's
scoped registry, including an empty list when none are accessible. They never
list connectors from another pool or identity's grants.

An `unknown_tool` error from a direct call or a program carries `suggestions`
when the connector has a tool with a near name: canonical addresses ranked as
describe ranks them, drawn from the same tools search lists, refused writes
included.

Where this scope refuses the connector's writes (a read-only endpoint, a
`readOnly` connector, or a write a read-only pool's `writes` does not grant),
the `unknown_tool` message adds: `Writes refused here are listed by search with
callable: false.` A write that exists in the scope's catalog is refused with
`read_only_endpoint` before validation or dispatch. A missing or hidden tool on a visible connector returns `unknown_tool`. That note depends on write policy for the requested address. An address on a connector outside the endpoint's visible scope returns `unknown_address` with the scoped roster.

A direct call whose arguments do not match `call_tool` or `call_destructive_tool`
fails input validation before anything is resolved. The message names the shape:
`Send { address, args }`, with the tool's own arguments inside `args`. Neither
tool accepts MCP's `name` or `arguments` keys.

A write that times out after dispatch without complete auxiliary-only proof
returns `write_outcome_unknown` with
`retryable: false` and an agent-only `uncertainCall: { address, args?, argsOmitted?, argsRedacted?, recovery? }`.
An auxiliary-only timeout reported by a completed maintained-provider call keeps
its `timeout` verdict under the rule below.
No write is automatically replayed. `recovery` carries facts the connector
recorded before dispatch, such as a REST connector's
generated or caller-supplied `idempotencyKey`. A caller-supplied key that is
empty once leading and trailing whitespace is removed is refused with
`invalid_args` before dispatch and never recorded: fetch would send it empty,
which is no key. Recovery accepts keys up to 255
characters, matching the REST write schema. Other recovery values remain capped
at 128 characters, with at most four facts per call and camelCase names of at
most 32 characters. Values outside these bounds are dropped whole. A recovery
key is a diagnostic. Only when the call sent exactly one write, carrying that
key, through the one connector it entered does `retry` add that a deliberate
retry that reuses the key with the exact original arguments cannot repeat the
write while the vendor retains the key
(Stripe may prune v1 keys after 24 hours). After that, look the object up before
retrying. The advice needs one boundary that owns the call and exactly one
dispatched write carrying the key; GET and HEAD reads beside it do not count.
A second write, a write the key did not travel on, or a connector that wraps
another or enters more than one boundary never gets it, since reusing the key
would protect that request alone. A key generated but never sent (a write
refused before dispatch, such as one with no configured credential) stays in
the message as a diagnostic, with no reuse advice, direct or served. When a connector recorded such facts, any other dispatched write whose
outcome is unknown (a lost response body, a 5xx) also carries `uncertainCall`
with them under its own code, and program write accounting keeps it. `args` may be partial reconciliation context
with `argsRedacted: true`. A withheld echo or arguments over the 512-byte budget
carry `argsOmitted: true`; sensitive or unresolved schemas also carry
`argsRedacted: true`. When `args` is absent or redacted, use the original
arguments if reconciliation requires another call. A timeout before dispatch remains `timeout`.
A connector's `callTool` called directly from code, outside an invocation, has
no such boundary: a write that may have been dispatched and then timed out
(an SDK deadline or HTTP 408 included) keeps its code and timeout
`details.code`, and is `retryable: false` with `writeOutcome: "unknown"`. A
write the caller's own signal aborted after it may have been dispatched is
the same: `timeout` when the reason is one (`AbortSignal.timeout`), else
`connector_call_failed`, with the caller's reason as its `cause` (a redacted
copy of the same class where the connector's output redaction applies, as on
`remoteMcp()`) and the reason's class and code in `details` (`{ name: "TimeoutError", code:
"timeout" }`). Only an idempotency key the vendor receives keeps such a direct
write's retry advice: a key that is blank once trimmed, or that holds a
character fetch cannot send in a header, is refused as `invalid_args`. A
direct read's timeout stays retryable, and a direct read's own abort reason is
rethrown unchanged.
Program write accounting keeps this detail even if the guest catches the
failure or returns early. Multiple uncertain writes use `uncertainCalls`,
bounded to ten calls with `uncertainCallsTruncated` when more exist.

A dispatched write is never reported as retryable once the downstream may
have acted on it (INV-9). A failed maintained-provider write call whose complete
request ledger records an auxiliary resource read and proves that no call-owned
request or kit auxiliary falsely declared as a read departed keeps the failure's retry advice and needs no write
reconciliation. For example, a Gmail connector named `mail` can fail
`mail.update_draft` during its auxiliary draft lookup before sending the update;
its authorization handoff then says to retry after recovery. The same rule applies
to a timeout reported by that completed call. An explicit `writeOutcome: "unknown"`
always takes precedence. A kit request declared `effect: "read"` that uses POST
or a method-overridden GET blocks this inference even alongside an auxiliary read,
while retaining core write reservation and replay rules. Authentication token mints
supply no resource-read proof but do not invalidate a later auxiliary resource read.
Empty, absent or incomplete ledgers, invocation deadlines and caller
cancellation without a complete answer retain conservative write outcomes.
Custom `api()` and `remoteMcp()` connectors always stay conservative: the internal
complete-tracking declaration is available only to maintained providers.
A 5xx (a gateway's 502 to 504 included), any
network failure of its send (a refused connection included), or a reply that
broke off is a non-retryable `connector_call_failed` whose outcome is unknown,
from `remoteMcp()`, `api()` handlers, and the maintained providers alike;
reads keep their retryable verdict. One send can hide several attempts:
Node's fetch sends a request again after HTTP 421 and after an HTTP/2
`REFUSED_STREAM`, both of which servers define as not processed, and an
operator-installed dispatcher such as undici's `RetryAgent` can retry further,
so a refusal on the last attempt says nothing about the earlier ones.
Connecta therefore never reports a transport-failed write as known failed. A
write stays a known failure, with its own advice, only on refusal provenance
recorded where the evidence was observed: connecta refused it before it left,
or the downstream served an HTTP refusal, a 4xx other than 408 that its
provider reads as a refusal. A 408 is a timeout, and a refusing status the
provider reads as `unavailable` or a timeout (Stripe's 424) does not prove the
write unapplied, so a keyless Stripe write answered 424 is unknown. An error
code is never that evidence by itself. A `rate_limited`,
`invalid_args`, or any other code thrown after a 2xx (by a response mapper,
a parser, or an output-schema check) or after a 408, and any JSON-RPC error a
`remoteMcp()` server returns once the `tools/call` was sent (`-32602`
included: a server can run the tool and then reject its own result), keeps
its code and message for diagnostics but is `retryable: false` with
`writeOutcome: "unknown"`, on a direct and a served call alike, and counts in
a program's `writes.unknown`. An HTTP refusal of the call's own write stays
known only under the refusal rules above and a complete ledger proving the
refusal covers the whole call; its recovery advice and program accounting both
report failure. A `remoteMcp()` write answered with a 4xx (other than 401, 403,
408 or 429) whose body is not a JSON-RPC error is unknown, never a refusal: a
gateway may have answered after the server acted. Partial or unknown ledgers remain conservative. An auth failure after entering a write with
no call-owned dispatch reports an unknown outcome and requires reconciliation,
including credential refusals, static-OAuth refresh failures, and `remoteMcp()`
connect or initialize 401s before `tools/call`. A non-auth refusal before
`tools/call` is sent stays known. A custom connector can show no such
provenance: a served write whose
`callTool` throws after it was entered is `retryable: false` with
`writeOutcome: "unknown"` whatever its code, and gets no retry advice
(neither "grant the permission, then retry" nor "correct the arguments and
retry"). That includes a refusal it rethrows from a call it made to another
connector: refusal evidence holds only for the whole call, so a custom
connector that deletes one Stripe customer and is then refused 429 on a
second reports the unknown outcome. A served write whose downstream MCP tool
answers `isError` came back over a 2xx after the tool ran, so it is unknown
too, with its text kept; a read's `isError` stays a known answer. No text on
an unknown write says to retry it: a rate limit's or overload's wait-and-retry
wording is dropped from its message, and an authorization or credential
handoff (`instructions`) says to re-read the target before any fresh call
instead of to retry the original call. Any other handoff, one from an explicit
`authorize_connector` included, says to re-read when the original error requires
reconciliation or its write outcome is unknown, and otherwise to retry only a
failed read or a write proven unapplied. A failure during a composite
call's later request leaves earlier requests' outcomes unknown, and once the
call's outcome is decided, a request that had not left is never sent. A
write the downstream answered with HTTP 401 has an unknown outcome, since a
server may act on a request before it rejects the credential, and is never
resent. It is never retryable and carries no wait. Until the credential is
renewed, the failure keeps its authorization code (`auth_required`, or
`downstream_oauth_required` for an OAuth connector) with
`writeOutcome: "unknown"`, `reconciliationRequired: true`, and the
authorization handoff, whose `instructions` and `nextAction` say to authorize and then
re-read the target before any fresh call. That holds whatever renewal meets: a
refused or unreachable token endpoint, a disconnect, or the caller leaving. It
also holds whatever the call met after the 401: a body past the response
ceiling, a later failure in the same call, a 401 on a later request of a
composite write, a 401 answered inside another connector the call reached
(an `api()` or `remoteMcp()` connector, through a custom connector or a
program), or the call's deadline or the caller's cancellation cutting the
write off after the 401: the result is that verdict, not
`write_outcome_unknown`. Nor can such a call succeed: a handler that caught
the 401 and returned, or a result that could not be processed, still ends
in that verdict, and a program counts the write in `writes.unknown`. An
idempotency key never makes such a write repeatable, so it gets no
key-reuse advice. Once every such 401 is renewed
the handoff goes, but the call stays unknown, even if its handler caught
the failure and returned a result: renewal does not prove whether the write
took effect. A caught read 401, or a declared refusal followed by a successful
write, does not prevent the call from succeeding. A read needs positive
operation or tool classification and a recorded GET or HEAD; the method
alone is insufficient. Breeze GET writes and requests carrying
`X-HTTP-Method-Override`, `X-HTTP-Method` or `X-Method-Override` remain writes,
even when a handler catches their 401 and returns.
Once renewal succeeds (an OAuth refresh), nothing is left
to authorize: the call reports a non-retryable `connector_call_failed` with
the unknown outcome, and the renewed credential serves any fresh call after
the target is reconciled. Renewal succeeds only when it yields a different
credential than the one the write sent: a refresh or login that hands back
the rejected token, or an earlier recovery in the same request, renews
nothing, and the write keeps its handoff. Google Workspace renews on the next call, so its
write keeps the authorization code and handoff. A write answered 401 is a
known refusal only where its provider has reviewed vendor documentation that
the vendor authenticates a request before acting on it. Among the maintained
providers that is Stripe with an API key, for an API v1 answer that carries
Stripe's `Request-Id`, since Stripe documents that an invalid API key is an
error that occurs before execution begins. A read answered 401 keeps its
refusal, and its handoff permits retrying a failed read.
A `remoteMcp()` write answered with a redirect is not sent to the new location,
whatever the connector's `redirects` setting, and reports the unknown outcome;
reads follow same-origin redirects as configured. An error whose write outcome
is unknown carries `writeOutcome: "unknown"` unless its code is already
`write_outcome_unknown`, and a program that sent the write fails with it counted
in `writes.unknown` even when the program caught the failure. When that write
met an authorization verdict, the program's error is that verdict, as a direct
call reports it: its code, `connector`, `recovery`, and `nextAction`, with
`writeOutcome: "unknown"` and `reconciliationRequired: true`. Any other unknown
write makes it `write_outcome_unknown`. Either error's `unknownWrites` lists at
most ten such writes with their `address`, `code` and redacted `message`, and
`unknownWritesTruncated` marks a write left out or a message dropped. A write whose
tool answered `isError` carries `toolAnswered: true`, on a direct call too: its
message is the tool's own words, up to 4,096 UTF-8 bytes, cut only between tokens
and marked `… [truncated]`. Its outcome stays unknown because its handler ran before
it answered, and `retry` says to check the target and to give the user any approval
link or request id. A program's `write_outcome_unknown` leads its `message` with
those words instead of repeating them in the entry. A later call the tool's words
ask for, such as one carrying a provider's approval token, is a new deliberate call.

Connecta applies write failure and replay rules when either the served classification or the source classification is write. Missing source safety hints count as write for this purpose, even if a deployment override serves the tool as read. For example, `classification: { crm: { get_person:
"write" } }` makes a dispatched `crm.get_person` that receives HTTP 503 report
`retryable: false` and `writeOutcome: "unknown"`, even if its request uses GET.
A tool classified read by both its source and its served catalog keeps the provider's read retry advice even when its request uses POST. An idempotency key never makes an uncertain served write automatically retryable. The `retry` field may describe a deliberate retry only under the single-dispatch key proof above. Preserve the separate no-reuse rule for an uncertain HTTP 401. An operation hint (a whole-resource `PUT`,
fixed spreadsheet cells, a content-addressed upload) grants no retry credit on
any call, direct or served: only an idempotency key the vendor honors, which is
Stripe's today, keeps a direct write's retry advice.

Retryability comes from typed errors, HTTP status, registered OAuth error codes,
SDK timeout classes, and runtime network codes. Untyped prose is non-retryable:
"timeout", "temporarily unavailable", "rate limit", or "503" in a body, tool
name, or URL never changes the verdict. JSON-RPC `ProtocolError.data` is dropped
at the downstream boundary, even when the agent may see the error's message.

## Native tool surface

A pool set to `surface: "native"` lists each downstream tool as its own MCP
tool instead of the six meta-tools, for clients that already defer tools behind
their own search (Eve, Claude Code with tool search) or run their own code mode
([host settings](./deploying.md#hosts-that-run-their-own-code-mode)). The meta surface stays
the default everywhere. Plain `/mcp` is always meta for a maintainer; a person
routed there by their one pool membership gets that pool's surface.

```ts
pools: {
  assistant: { tools: ["crm", "tickets"], members: ["agent:assistant"], surface: "native" },
  assistant_lean: { tools: ["crm"], members: ["agent:assistant"], surface: "native", executeCode: false },
}
```

`executeCode: false` is valid only with `surface: "native"`; construction
refuses it otherwise, and refuses any `surface` other than `"meta"` or
`"native"`. A people pool's members at plain `/mcp` and an agent pool's agents
at `/agent/<pool>` receive the pool's surface.

| A native pool lists          | Shape                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Each visible downstream tool | A read is `<connector>__<tool>`, a write `<connector>__WRITE__<tool>`; object input constraints and local references preserved; no `outputSchema`; `_meta["dev.connecta/address"]` is its address, beside any [host result-size hint](#host-tool-metadata)                                                               |
| `execute_code`               | Unless `executeCode: false`. Each downstream tool's description includes `Program address: <connector>.<tool>`, the address `connecta.call` takes                                                                                                                                                                        |
| `read_result`                | Only with `executeCode: false`. Pass `{ id, offset?, page?, maxBytes? }`. It uses the same stash bindings and access checks as `connecta.result`. The default page limit is the original call's cap, and `maxBytes` can lower it. The 32 KiB program bridge ceiling and `{ all: true }` apply only to `connecta.result`. |
| `authorize_connector`        | Always; requests the existing typed authorization handoff for a granted connector                                                                                                                                                                                                                                        |
| `skills`                     | Always                                                                                                                                                                                                                                                                                                                   |

`search_tools`, `call_tool`, and `call_destructive_tool` are not listed. Auth failures still carry their handoff in the error envelope.

Native tool descriptions append `Guide: skills <name>` when their connector has
guidance. Call `skills` with `{name:"<name>"}` to read it. The name is the same
allocated readable name listed by `skills`, including collision suffixes; a
name reserved for a built-in guide uses its canonical connector skill URI. This
compact pointer repeats on each tool so host search results retain it; connectors
without guides add nothing. It depends only on the admitted connector roster. The name is always that
connector's own, which also reaches a shared guide, so the cached list names no other account.

**Names.** A name is a pure function of the connector id, the downstream tool
name and its served classification, so it survives catalog refreshes until the
classification changes. A read is `<connector>__<tool>` and a write
`<connector>__WRITE__<tool>` when the tool name uses only `[A-Za-z0-9_-]`,
contains no `__`, does not start with `_`, and the whole name fits 48 characters.
Otherwise a read is that name's head plus `_` and the first six hex digits of the
SHA-256 of `<connector>.<tool>`, and a write is up to 24 characters of the
connector, `__WRITE__`, the head of the tool name, `_w` and the same six hex
digits. A write whose plain name would end in `_` and six lowercase hex digits,
such as a tool named `get_373b87` or `facade`, also takes this hashed form. A
connector id that does not start with a letter is prefixed with `C`. 48 characters
leave room for a client's own prefix under common 64-character tool-name limits
(Eve's `connecta__`, Claude Code's `mcp__connecta__`).

A name a client holds for a read can never select a write. Every write's name
contains `__WRITE__` and never ends in `_` and six lowercase hex digits. A read's
name contains `__WRITE__` only when the tool's own name supplies it, and such a read
is always hashed, so it ends that way and takes the read route. A tool's read name
does not depend on its classification or on this rule, so names clients cached from
earlier versions stay read names. Two tools that would share either name are both
left out of the list, with an operator warning, and a call by either of their names
is refused; both stay callable by address in `execute_code`.

Read a tool's name from `tools/list` rather than building it. Host approval rules,
allowlists, prompts and recipes that name a native write must use its `__WRITE__`
name, and a tool that changes classification changes name. Programs keep using the
address, which never changes.

**Annotations** come from the served classification only: a read is
`{ readOnlyHint: true, destructiveHint: false, openWorldHint: true }` and a
write `{ readOnlyHint: false, destructiveHint: true, openWorldHint: true }`,
whatever hints the downstream declared. A deployment `"read"` override never
produces read annotations for a tool whose source explicitly declares a write;
`"read-repeatable"` does, and accepts that a host may repeat the call. See
[deployment overrides](./integrating.md#another-remote-mcp-server). A read-only endpoint or connector
leaves the writes it refuses out of the list; `connecta.search` and `connecta.describe`
in a program on that pool list them with `callable: false` ([refused writes](#refused-writes)).

**Calls take the existing paths.** A name selects its route: a read's name is the
`call_tool` call for its address, and a write's name is the
`call_destructive_tool` call, run by the same handler. So classification,
`read_only_endpoint` refusal, argument validation and repair, admission, redaction,
single-attempt writes, auth elicitation, downstream input, result caps, and activity
use the same enforcement. Activity records source `native` with the canonical
address and served classification. Unknown or ambiguous names fail with
`unknown_tool`; catalog failures retain their handoff. Success results are
`call_tool`'s default mode: native `content`, never `structuredContent`, which
is why no `outputSchema` is advertised. A truncated result's notice pages with
`connecta.result` inside `execute_code`, or with `read_result` on a pool without
`execute_code`.

A native call drops a [host-injected key](#the-meta-tools) when the input schema is absent or Connecta can establish that the schema does not declare the key. An open object alone does not preserve the key. A downstream tool that uses the key should declare it in its input schema. The proof walks every
schema reachable from the root through local `$ref`, `allOf`, `anyOf` and
`oneOf`, visiting each at most once and at most 256 in all. It understands only
`properties`, `required`, boolean `additionalProperties`, those four, and the
annotations `type`, `title`, `description`, `default`, `examples`, `$schema`,
`$id`, `$comment`, `$defs`, `definitions`, `deprecated`, `readOnly`,
`writeOnly` and `x-` extensions. The key is kept when a reachable schema names
it in `properties` or `required`, uses any other keyword (such as `not`, `if`,
`patternProperties`, a schema-valued `additionalProperties` or `$dynamicRef`),
has an unresolvable or non-local `$ref` or a malformed keyword, or when the walk
exceeds 256 schemas.

**Approval is the host's, enforcement is Connecta's.** The host approves from
the annotations of the list it cached, and some hosts resend calls they believe
are read-only when a connection fails. Those resends are new stateless requests:
their JSON-RPC ids restart and they carry no session id, so Connecta cannot tell
them from new calls. A name is therefore bound to its classification. If a tool
changes from read to write between that list and a call (a downstream changes its
hints, or the deployment changes its classification), the cached read name takes
the `call_tool` route, which refuses before dispatch: `read_only_endpoint` on a
read-only endpoint, otherwise `destructive_tool_requires_approval` with
`nextAction.tool` set to the write's name. However often the host resends, nothing
reaches the downstream. The write runs only by its own name, annotated destructive, after a refreshed
list; Claude Code 2.1.318 and Codex 0.166.0 did not resend destructive calls when
tested. In the other direction, a cached
write name whose tool is now a read still runs, once, on the
`call_destructive_tool` route. A native `tools/list` carries a 300-second private
cache hint, against an hour on meta endpoints; hosts need not honor it. A listing
that omits a connector or lists one stale carries 60 seconds instead, about when
that connector is next asked.

The verdict is Connecta's current catalog: a downstream change takes effect when
Connecta's catalog next loads it. Only the [`read-repeatable` override](./integrating.md#another-remote-mcp-server) gives an explicitly declared source write a read's name and route. A host may resend this call. Use it only when repetition is harmless. This also applies to `call_tool` on the meta surface.

**Known limit: a change Connecta has not seen.** Connecta enforces the catalog it
holds. A vendor can change a tool from read to write before Connecta's catalog
refreshes, and until then every read-annotated route treats that tool as a read:
`call_tool`, a read-annotated native tool and programs on a read-only endpoint. A
host may also resend such a call after a connection failure, so the vendor can
receive it more than once. The catalog refresh closes this window, and nothing
closes it sooner.

**Listing.** `tools/list` is one page with no cursor (Eve's MCP client reads only the
first page). A pool listing more than 1,000 downstream tools after visibility and listing filters fails `tools/list` with a
JSON-RPC error asking the operator to narrow the pool; nothing is silently
dropped. A connector that does not answer in time, is `unavailable` or
`rate_limited`, or hits a retryable downstream failure stays listed from its last
complete catalog, under the same limit and partitioning as
[stale listings](#lexical-discovery). Such a connector gets the 5-second deadline, or
`discovery.probeTimeoutMs` when shorter, and is skipped for up to 60 seconds after
a failure; one with nothing to fall back on keeps the full deadline. Each of its
tools carries `_meta["dev.connecta/stale"]` with `code`, `ageMs` and any
`retryAfterMs`, and `readOnlyHint: false, destructiveHint: true` whatever its stored
classification, because an old catalog cannot vouch for a read. The `skills`
tool's `dev.connecta/surface` metadata names these connectors in `staleCatalogs`. A `tools/call` uses the ordinary catalog lookup rules described under [stale listings](#lexical-discovery).

A connector whose catalog cannot load and has no stale catalog, or that fails
for authorization, permission or a malformed catalog, is left out of that listing
whole, never partially, with an operator warning and a `catalogErrors` entry in the
same metadata; its tools return with the next listing that loads it. Listing never
starts authorization. The server still declares `tools.listChanged: false`.

**Instructions** replace the meta routing text: call one known operation
directly; with `execute_code`, combine several using each tool's `Program address`;
state the endpoint's write policy; on a writable endpoint, never resend a write to
see its output; follow `nextAction` on errors and truncated results. A pool
`description` is placed first, as on meta endpoints.

**Recovery.** `authorize_connector` remains listed even when a catalog fails.
Its description lists the granted connector ids in registry order, independently of catalog health; past 1,024 bytes, ids give way to an exact `+N more` count.
Use it for a missing connector, then refresh the host tool list after repair.
Endpoint instructions carry the same recovery rule for hosts that fetch them
separately. A cached list retains the recovery tool; a refreshed list restores
the repaired connector’s whole catalog.

Repair and validation fields retain the exact constraint details.
Discovery `nextAction` points to the host's tool search (`host: "search"`), with
only a `query` argument. Retry actions and retry text name the native tool,
never a meta wrapper; a program on a native pool sees the same native wording
in a failure it catches. An unknown name is reported as sent. Auth actions carry the link as `nextAction.url`,
beside `authorizationUrl` or `operatorUrl`; give it and the instructions to the user or operator. An unavailable
handoff carries `{ action: "contact_operator", purpose }`. When no handoff is attached, `nextAction` stays
`{ tool: "authorize_connector", arguments: { connector } }`; reconcile before any fresh call when the error
requires it. Capable modern
clients may resume native auth and downstream form/URL input with the same
wire name, arguments and returned `requestState`. Changed names, targets or
arguments, expired state and spent retry nonces are refused. Never resend a
write to recover output. A refusal of a stale read name says nothing was sent:
refresh the host's tool list and call the write's own name only if the write is
still wanted.

**Schemas.** Ordinary `type: "object"` schemas are byte-identical. Object
constraints without a top-level type, composed object schemas and local
`$defs`/`$ref` keep their constraints with `type: "object"` at the root. A schema
that cannot be represented as object arguments omits its connector whole from
that listing, with an operator warning naming the connector and tool. Other
connectors remain listed. Correct the schema or use the meta surface.

**Diagnostics.** `connecta doctor --pool assistant` recognizes the configured
surface and code setting from the local `skills` tool's
`_meta["dev.connecta/surface"]`. It checks the required local tools, fails on
unavailable connector catalogs, listing-cap errors and connectors listed stale
(`Native discovery degraded`), and runs only a constant
program when code is enabled. It never dispatches a downstream tool. The
metadata's `catalogErrors` exposes this request's failing connector ids,
including connectors with unrepresentable schemas, to every client of the pool.
Connector ids already appear in native tool names. The
operator UI and `describeConfig()` show every pool's effective `surface` and
`executeCode` as facts from deployment code. Change these settings in code.

Keep native pools bounded.

### Eve agents

Starting with 0.35.0, the Eve helper ships separately as `@zackbart/connecta-eve`.
Connecta core supplies the native pool surface and has no Eve dependency.
Consult that package's documentation for its compatibility and setup. The helper
composes its Eve-specific guidance from [endpoint facts](#endpoint-facts) and
places it before the server's own instructions; Connecta's text stays host-neutral.

## Endpoint facts

`server/discover` and `initialize` both advertise the endpoint in
`capabilities.extensions["dev.connecta/endpoint"]`, so a client composing its
own guidance can read what this request reached:

```json
{
  "surface": "meta",
  "executeCode": true,
  "executeReadCode": true,
  "readOnly": false,
  "connectors": [
    { "id": "crm", "title": "Customer records", "readFirst": "connector:crm" },
    { "id": "tickets" },
    { "id": "warehouse", "unlisted": true }
  ]
}
```

| Field                    | Meaning                                                                                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `surface`                | `"meta"` or `"native"`: the surface this request is served                                                                                                                                                                                              |
| `executeCode`            | Whether `execute_code` is listed. Always `true` on meta                                                                                                                                                                                                 |
| `executeReadCode`        | Whether `execute_read_code` is listed ([read programs](#read-programs)). Always `false` on native                                                                                                                                                       |
| `readOnly`               | The effective policy: the endpoint is read-only, or every connector it reaches is. `false` on a read-only pool with `writes`                                                                                                                            |
| `connectors[].id`        | Each canonical connector id the caller's scope reaches, in registry order                                                                                                                                                                               |
| `connectors[].title`     | Present only when the title says more than the id; normalized and capped as in the [inventory](#discovery-context)                                                                                                                                      |
| `connectors[].account`   | Present only when the connector declares it: `product`, `label` and any `address`. Entries sharing `product` are its accounts                                                                                                                           |
| `connectors[].readFirst` | Present only for a required guide: the name to pass to `skills`, always this connector's own, which also reaches a [shared guide](#shared-account-guides)                                                                                               |
| `connectors[].unlisted`  | `true` only for a connector the pool's `unlisted` names, or a tool-less `googleAccount()` connector beside a product connector that declares `account` and is not itself `unlisted`: keep it off the model's roster. It stays callable and authorizable |

The facts come from the admitted scope and deployment code, never from request
arguments or `_meta`: a person on plain `/mcp` sees their one pool's connectors,
a maintainer sees the whole catalog, and a refused caller gets the usual 404
with no facts. The roster is the one `execute_code`'s inventory describes for
the same caller, without its byte cap or grouping. Reading it loads no catalog, probes no
credential, and records no activity. It says nothing about connector health or
authorization, and grants nothing.

A client that does not recognize the extension ignores it. An older server omits
it; treat the surface as unknown rather than assuming one.

## Contributor reference

### Result and native surface evidence

Claude Code (measured on 2.1.280, from
its bundled source and with `claude -p` against a probe server) passes an MCP
result through untouched while its text blocks total at most 50,000 characters.
One character more and it replaces the whole result with a pointer to a spill
file plus the first 2,000 characters of `JSON.stringify(content, null, 2)`,
whatever `MAX_MCP_OUTPUT_TOKENS` says. Once the characters exceed twice
`MAX_MCP_OUTPUT_TOKENS` (25,000 by default, so again 50,000) it also counts real
tokens against that limit, and a result over it arrives as an error carrying no
content at all — no preview, no notice. The old layout — a
50,000-byte preview, then the notice — crossed the first line every time, so an
agent without file tools never saw the handle; in the eval's write task two of
three models re-ran a billable export three times trying to read its result.

When the hint named paging
alone, the eval's weakest model read a 185 KB CI log in 24,000-byte pages, skipped
the range holding the real failure, and named the flaky test near the top.

Local real-Eve validation uses seeded catalogs from
40 through 1,000 downstream tools across meta, native and native-plus-code
surfaces, with a deterministic model transport and no paid model calls. These
checks establish local runtime contracts; model task quality and large
production catalogs near the cap remain unmeasured.

### Source and tests

Handlers and schemas live in [meta-tools.ts](https://github.com/zackbart/connecta/blob/main/src/meta-tools.ts).
[Catalog service](https://github.com/zackbart/connecta/blob/main/src/catalog-service.ts)
and [invocation](https://github.com/zackbart/connecta/blob/main/src/invocation.ts)
serve both direct tools and programs. [Skills](https://github.com/zackbart/connecta/blob/main/src/skills.ts)
owns the supplied usage instructions, each endpoint's instructions
(`endpointInstructions`), and connector guides. The native surface's names,
listing, and call translation live in
[native-tools.ts](https://github.com/zackbart/connecta/blob/main/src/native-tools.ts).
[result-preview.ts](https://github.com/zackbart/connecta/blob/main/src/result-preview.ts)
owns the rule behind previews of reads over the cap, as pure functions of redacted text.

[Schema tests](https://github.com/zackbart/connecta/blob/main/test/meta-tool-schemas.test.ts),
[search tests](https://github.com/zackbart/connecta/blob/main/test/meta-tools-search.test.ts),
[call tests](https://github.com/zackbart/connecta/blob/main/test/meta-tools-call.test.ts),
[skills tests](https://github.com/zackbart/connecta/blob/main/test/skills-extension.test.ts),
and [native surface tests](https://github.com/zackbart/connecta/blob/main/test/native-tools.test.ts)
check the published contract. Guest parity and clause evidence are in
[code-mode verification](./code-mode.md#verification).

### Skills conformance (contributor)

`test/skills-extension.test.ts` checks two things mechanically on every run,
against `test/fixtures/ext-skills/schema.json`, an unmodified copy of
`schema/beta/schema.json` from ext-skills tag `v0.1.0`. Its `$id` is not hosted,
so the test registers the file under that id and fetches nothing. Every
`skills/list` page and `skills/get` result served over HTTP for usage,
investigate, three connector guides and two downstream skills (one with a
digested file list, one `"dynamic"`) validates against the `ListSkillsResult`
and `GetSkillResult` definitions, and `skills/get` returns the listed entry
unchanged. For every local skill, the entry's `frontmatter` equals the YAML
frontmatter parsed from the `SKILL.md` that `resources/read` serves. Downstream
frontmatter is the downstream server's claim and is not compared. To move to a
later tag, replace the fixture and its `LICENSE` and update its `README.md`.

On 2026-11-03, the official [conformance runner](https://github.com/modelcontextprotocol/conformance)
at `c37eec888e1c6ff140af79987a40008548b7cc5f` passed enumeration (32 checks)
and manifest (6 checks), with no warnings, against Connecta's HTTP handlers
and a six-connector local fixture. Directory checks correctly skipped because
`directoryRead` is not advertised; its wire-schema check passed. This is not
full MCP conformance or a downstream-provider conformance claim.

To rerun, first read the runner's package scripts, CLI, connection code and
`src/scenarios/server/skills/` as untrusted code in a temporary directory
outside the checkout. Pin the commit above, install there with
`pnpm install --ignore-scripts`, and keep its packages and outputs there.
In the Connecta checkout, run `pnpm run build:operator-ui` and
`pnpm exec tsx scripts/skills-conformance.ts`. From the runner directory, run
`pnpm exec tsx src/index.ts server --url http://127.0.0.1:39743/mcp --scenario sep-2640-skills-enumeration --spec-version 2026-07-28 --force`;
repeat with `sep-2640-skills-manifest` and `sep-2640-skills-directory`.
Stop the fixture when done. `--force` selects extension scenarios outside the
base protocol timeline. This remains an optional contributor check: the
separately installed runner and dependency graph are not pinned in Connecta CI.
