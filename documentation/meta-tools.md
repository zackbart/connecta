# Meta-tools

Connecta keeps one small tool surface in model context and resolves downstream
tools behind it. `search_tools` finds addresses, the call tools enforce the
stored classification, `execute_code` runs programs on a writable or read-only
endpoint, and `connecta.result` inside programs pages bounded results. A pool
may instead list each downstream tool directly; see
[native tool surface](#native-tool-surface).

This file owns the MCP contract a client sees. The in-program `connecta.*` API
belongs to [code mode](./code-mode.md); inbound identity and credential
administration belong to [auth](./auth.md). Tool descriptions, endpoint
instructions and `nextAction` text are generated in `src/` and tested; this
file says what they are for, not what they say.

## Task routes

Start with [Operating an endpoint](./operating.md) for a workflow, or
[the agent index](./README.md) for setup.

- Choose a tool or build its arguments: [the meta-tools](#the-meta-tools),
  [routing](#routing-between-the-call-surfaces),
  [downstream input](#downstream-input-on-direct-calls).
- Find an operation and its schema: [discovery context](#discovery-context),
  [TypeScript signatures](#typescript-signatures),
  [lexical discovery](#lexical-discovery), [catalog refresh](#catalog-refresh).
- Serve connector guides or a team's Agent Skills:
  [guides](#connector-guides-and-skills),
  [skill sources](#deployment-skill-sources),
  [GitHub](#github-skill-source), [native extension](#native-skills-extension).
- Read or page a large result: [representation](#result-representation),
  [truncation](#truncated-direct-call-results),
  [paging](#paging-with-connectaresult).
- Recover a refused or invalid call: [authorization](#authorization-recovery),
  [routing](#routing-recovery), [arguments](#argument-recovery),
  [write outcomes](#unknown-write-outcomes).
- List downstream tools directly, or connect Eve:
  [native tool surface](#native-tool-surface), [Eve agents](#eve-agents).
- Read an endpoint's surface and roster: [endpoint facts](#endpoint-facts).

## Tool presentation

The default surface is the meta-tools below. A pool can use
[native tool presentation](#native-tool-surface) for clients with their own
tool search. Both use the same invocation enforcement; native pools keep code
available by default.

## The meta-tools

Every deployment requires an executor. A meta endpoint's `tools/list` is exactly seven tools, plus `execute_read_code`
on a writable `/mcp` or `/agent/<pool>` unless `execute.readRoute` is `false`
([read programs](#read-programs)). No other configuration and no storage
changes the list.

- `execute_code` `{ code, diagnostics? }` returns
  `{ result?, error?, hostCalls }`, plus `calls`, `logs`, `emitted`,
  `emittedDiscarded` and `diagnostics` when present.
- `execute_read_code`: the same, for read-only programs.
- `search_tools` `{ query?, connector?, safety?, limit?, offset?,
  fullDescriptions?, includeSchemas? }` returns a
  [discovery page](#lexical-discovery). Inspect `catalogErrors` on every page.
- `call_tool` `{ address, args?, resultMode?: "mcp" | "value", timeoutMs?,
  diagnostics? }` returns the downstream result, bounded as
  [result representation](#result-representation) describes.
- `call_destructive_tool`: the same, plus `reason?`.
- `authorize_connector` `{ connector, force? }` returns the handoff in
  [authorization recovery](#authorization-recovery).
- `refresh_catalog` `{ connector }` lists one connector's tools from its
  downstream now and returns the outcome in [catalog refresh](#catalog-refresh).
- `skills` `{ name?, file? }` returns the listing, a skill's markdown, or one
  supporting file ([skill sources](#deployment-skill-sources)).

`limit` is 1 to 100, default 8. One `connecta.describe` batch takes up to 100
addresses. `reason` is at most 500 characters of context for the host's
approval view; Connecta never treats it as authority, never sends it
downstream, and drops it before anything runs. An empty or whitespace-only
`reason` is no reason, never grounds to refuse.

**Write safety.** `call_destructive_tool` sends writes and is annotated
destructive; discovery tools carry read-only hints. `refresh_catalog` is
annotated `readOnlyHint: false, destructiveHint: false, idempotentHint: true`,
so a host that asks before non-read tools can ask before it. `execute_code` is annotated
`readOnlyHint: true, destructiveHint: false` on a read-only endpoint and
`readOnlyHint: false, destructiveHint: true` on a writable one, and says which
in its description. Approval belongs to the client. A read-only endpoint keeps
its tools, lists write tools in discovery with `callable: false`
([refused writes](#refused-writes)), and refuses every call the deployment
classifies as a write; `call_destructive_tool` still runs reads there.
Connector `readOnly` applies the same restriction on every endpoint, and a
pool's `readOnly` list applies it to the listed connectors in that pool:
effective read-only is endpoint OR connector OR the pool's list. None changes
connector visibility or read grants. [Classification overrides](./integrating.md#another-remote-mcp-server)
can serve a source write as a read. Guides are documentation and may name tools
the endpoint refuses.

**Output schemas.** `execute_code`, `execute_read_code`, `search_tools`,
`authorize_connector` and `refresh_catalog` advertise an open `outputSchema` (required keys and
top-level types), and the server checks each success against its full contract
before sending it. The schemas declare no `$schema`, and validators for drafts
4, 7, 2019-09 and 2020-12 accept the same results. An error result keeps
`structuredContent` only when it satisfies the advertised schema; otherwise its
JSON travels in `content` alone. A `search_tools` refusal and a program's
[authorization-boundary refusal](#authorization-recovery) are text-only; the
latter has no `hostCalls`. The
two direct-call tools advertise no `outputSchema`: default mode returns native
`content` with `_meta["dev.connecta/format"]: "json" | "text"`, and value mode
puts the value in `data`.

**Diagnostics.** `diagnostics: true` adds request-local timing and size
aggregates: a `diagnostics` block on the program routes, and timing on
value-mode successes and invocation failures of direct calls. They never contain program source, arguments, values, addresses,
credentials, logs or raw error text.

**Host-injected keys.** Some hosts add control keys outside the schema; the list
is exactly `wait_for_previous` (Gemini CLI). Connecta-owned tools omit it from
their schemas and strip it from top-level arguments before validation; native downstream tools strip it only
under the rule in [native tool surface](#native-tool-surface). Other undeclared
keys: `call_tool`, `call_destructive_tool` and `read_result` refuse them with
`Unrecognized key`, and the other meta-tools ignore them. Keys inside `args`
belong to the downstream tool and are never dropped.

### Host tool metadata

Two `tools/list` `_meta` keys are hints Claude Code reads; other hosts may
ignore them, and claude.ai ignores `anthropic/alwaysLoad`. The person
configuring the server in the host can override them. Both come from configuration and the caller's admitted connectors
and skill sources only, never from catalogs, calls or auth state.

- `anthropic/alwaysLoad: true` marks the tool a host that defers MCP tools
  behind search loads upfront: on a meta endpoint `execute_read_code` where
  listed, else `execute_code`; on any endpoint, `skills` when the caller sees a
  [skill source](#deployment-skill-sources). A native pool loads no program
  tool upfront. A program description stays within the 4,096 characters such a
  host keeps.
- `anthropic/maxResultSizeChars` raises the host's inline threshold, otherwise
  50,000 characters. On `call_tool`, `call_destructive_tool` (writable
  endpoints), native downstream tools and `read_result` it is the direct-call
  cap plus 8,192; on the program tools, `execute.maxResultChars` plus 12,192.
  It is capped at 500,000 and present only when the sum exceeds 50,000, so the
  default deployment sends none. The meta tools use the largest cap among the
  connectors the request admits, so two callers on plain `/mcp` can see
  different values. `search_tools` and `refresh_catalog` carry none. `skills` and
  `authorize_connector` return results no configured cap bounds and carry none.
- The 8,192 extra characters cover a direct call's truncation notice (under
  1,000 characters), `read_result`'s header, and a program's logs (4,000), error
  facts and counts. Required recovery metadata, such as an auth handoff, can
  exceed the estimate, and a result over 500,000 characters still moves to a
  file.

## Read programs

`execute_read_code` runs a program with `execute_code`'s guest API, sandbox and
budgets, annotated `readOnlyHint: true, destructiveHint: false`, so a host
gating on hints won't prompt. Its text states shapes and cap.
On a writable endpoint `execute_code` stays annotated as a write.

| Endpoint                                 | Lists `execute_read_code`              |
| ---------------------------------------- | -------------------------------------- |
| Writable `/mcp`, `/agent/<pool>`         | Yes, unless `execute.readRoute: false` |
| Read-only pool with a `writes` grant     | Yes, unless `execute.readRoute: false` |
| Read-only endpoint, read-only agent pool | No: `execute_code` is read-only there  |
| Native pool                              | No                                     |

An agent host that reviews writes can let `call_tool` and `execute_read_code`
run and review only `execute_code` and `call_destructive_tool`. Connecta
enforces that split below the sandbox, so an address built at runtime meets the
same refusal.

**Refusal.** Every call whose effective or source class is write is refused
below the sandbox, before validation and dispatch, with `retryable: false`:
`destructive_tool_requires_approval` where a write route exists (including a
write a pool's `writes` grants), `read_only_endpoint` where none does.
A program that reads and then attempts a write gets that refusal with zero
writes sent; catching it changes nothing. A plain `"read"` override does not
bring a source write here. `"read-repeatable"` does: the deployment accepted
that a host may repeat the call, and a resent read program can reach the vendor
twice.

**Freshness bound.** A program admits each call against the catalog its request
retained. A call whose admission depends on a write restriction the host's
approval does not cover lists its connector again once that catalog has passed
its TTL, so a tool the downstream has since reclassified as a write is refused
with nothing sent. Such calls are every call from a read program, every call
from `execute_code` on a read-only endpoint, and a call from writable
`execute_code` or `call_destructive_tool` to a `readOnly` connector or to a
tool, on a connector the pool serves read-only (all of them under
`readOnly: true`, the listed ones under a `readOnly` list), that the pool's
`writes` does not grant. Other calls keep the catalog their request retained.

A reclassification therefore reaches such a call within its catalog TTL, plus
at most five minutes while a relisting fails transiently, against the last
complete catalog in the same auth partition (partial listings and auth or
permission failures never use that fallback, and such a refusal blocks it until
a listing succeeds). A relisting that cannot list is not repeated within the
request: later such calls admit against that fallback until it ends, or, with
none, are refused with the same error, unless storage meanwhile holds a newer
catalog, which they list and admit against.

- `ttlMs`, else `discovery.catalogTtlSeconds` (default 300), bounded by
  `catalogMinTtlSeconds` (default 0) and `catalogMaxTtlSeconds` (default and
  ceiling 86,400), with min <= max.
- A tool listing sent with `ttlMs: 0`, the MCP SDK server's default, is listed
  again before each such call, one `tools/list` round trip each, unless
  `discovery.catalogZeroTtlSeconds` is set (the Node template and Worker
  example use 300); then the lifetime is
  `min(max(catalogZeroTtlSeconds, catalogMinTtlSeconds), catalogMaxTtlSeconds)`.
  Construction refuses a value above `catalogMaxTtlSeconds`.
- Resource and resource-template listings follow the same default and bounds,
  so raising `catalogMinTtlSeconds` also lengthens their reuse, but
  `catalogZeroTtlSeconds` never applies to them: a resource listing sent with
  `ttlMs: 0` is never reused, and resources have no stale fallback.

**Discovery lists writes, marked** with `callable: false`
([refused writes](#refused-writes)), because omission reads as absence; a
program that reduces a page keeps the marker on the entry it selects.

**Handles.** In a read program, `connecta.result` pages, or reads whole with
`{ all: true }`, a `resultId` from a direct read or a read program on the same
endpoint. Follow-up
text from every route names `execute_read_code` where it is listed, so paging
costs no write approval and cannot resend a write. Every message from a read
program names `execute_read_code`; only the write refusal names the write
routes. Activity records its calls with source `execute_read_code`.

**Off switch.** `execute: { readRoute: false }` stops listing it on every
writable endpoint.

**Known limit: a read program can still send data out through a read.** It runs
without a prompt on hosts that auto-approve reads. A read tool that takes a URL
or a query can carry data out in its arguments, and data a program reads can
instruct an agent to do that. Connecta enforces by classification and cannot
see intent; `call_tool` has the same exposure one call at a time. Keep such
tools out of the pool, classify them `"write"` or `"hidden"`, or turn this
route off.

## Routing between the call surfaces

Read-only work has two routes: `call_tool` for one known address, and a program
(`execute_read_code` where listed, else `execute_code`) for everything wider: an
unknown address, a result to reduce, arguments that depend on an earlier
result, or several operations. A program keeps discovery, calls and reduction
together, with one short `connecta.search` query per operation; discovery inside
a program returns no schema to the model and costs no round trip. An unfamiliar
read result may come back as a small sample before the next call.

On a writable endpoint the same program discovers and dispatches writes, capped
by `execute.maxWrites`, and `call_destructive_tool` sends one known write. A
one-time write can return the only copy of its result: reduce the full value
inside the program, or page the completed result with `connecta.result`; never
repeat the write to see it.

On a read-only endpoint every write call through `call_tool`,
`call_destructive_tool` or a program is refused before validation or dispatch
with `read_only_endpoint`, `retryable: false`, and a statement that no write
route exists here. Instructions and connector guides state the endpoint's or
connection's restriction. The agent reports the limitation and can ask the
operator for a writable connection. Eligible OAuth recovery can restart a
program after the client continues; an entered write blocks that restart
([authorization recovery](#authorization-recovery)).

Live connector probing is not a route: the operator pages and `/health` own it.

## Discovery context

**Connector inventory.** The `execute_code` and `execute_read_code`
descriptions carry one line naming each connector the caller sees, in registry
order, by canonical id, before any catalog search:
`Connectors: crm* (Customer CRM; Current accounts and contracts), tickets. *Read connecta.skill("connector:<id>") before its first call.`

- An entry adds the configured title only when it says more than the id, then
  the connector's configured description as a one-line purpose, without leading
  words that repeat the start of the title (or the id). Titles cap at 48 UTF-8
  bytes and purposes at 60, ellipsis included, so 45 and 57 bytes of text,
  clipped on a whole word. Put the distinguishing words first in the
  description.
- `*` marks a connector whose guide is required.
- Connectors that declare the same
  [`account.product`](./integrating.md#name-accounts-of-one-product) share one
  entry at the first one's place in registry order:
  `Gmail: personal_gmail*, work_gmail*; crm (Customer CRM)`. The
  tool-less [`googleAccount()`](./providers.md#google-account) connector has no
  entry beside a visible product connector that declares `account`;
  `authorize_connector` still accepts its id.
- The line is capped at 1,024 UTF-8 bytes, or less where the description would
  pass 4,096 characters. Past the cap, purposes drop first, from the end of
  registry order, then titles and labels, then product headings, and only then
  do whole entries give way, in registry order, to an exact `+N more`.
- The inventory reads only the configured registry: no catalog load, credential
  probe, live status or capability.

Search pages carry each connector's title (117 bytes before a clipping
ellipsis) and declared
`account` once in `connectors[<id>]`, so choosing an account costs no provider
read.

**Search arguments.** `search_tools` and in-program `connecta.search` share
these. Read-only lookup belongs in `connecta.search` inside a program;
`search_tools` is for explicit catalog inspection and finding a write.

- `query`: two to four action/object terms; empty browses.
- `connector`: one id, loading that catalog alone. Set it when the integration
  is obvious.
- `safety`: `"readOnly"` selects stored `read` verdicts, `"approvalRequired"`
  stored `write` verdicts, `"all"` or omitted both. These names do not describe
  client approval policy.
- `limit` / `offset`: page the ranked results.
- `includeSchemas`: `"compact"` for the routing view, `"json"` for the exact
  schema, `"typescript"` for a [signature](#typescript-signatures).
- `fullDescriptions`: unabridged purposes instead of the one-sentence summary.

`search_tools` omits schemas unless asked; `connecta.search` defaults to
`"typescript"` and accepts `includeSchemaKeys: false`. `connector` and `safety`
grant no authority and change no admission.

**Schemas on a page.** A `"json"` row from `search_tools` may carry `inputKeys`,
`requiredInputKeys` and `outputKeys`. Its `"compact"` and `"typescript"` rows
name their fields in the text, `?` marking an optional one, and carry the lists
only when a field name is not a plain identifier. `connecta.search` rows carry
them in every format (`S2`). Where the provider declared no output
shape but an earlier call observed one, the row carries it with
`outputSchemaSource: "observed"`: routing evidence, never a provider contract.
Compact search spends bytes on shape, not prose; its rendering rules are under
[`connecta.search`](./code-mode.md#connectasearch) and
[`connecta.describe`](./code-mode.md#connectadescribe). Any cap sets
`inputSchemaTruncated` or `outputSchemaTruncated`: repeat with
`includeSchemas: "json"`, or describe, when the exact constraints matter.
Lexical rank is one signal: pick a candidate whose required inputs are
available and whose schema, safety and outputs fit the work, and call it
directly when that shape suffices.

**API operation vocabulary.** Search also matches a standard API hatch's
construction-time operation index (path, operation id, summary, tag) without
calling a tool. A match returns the hatch's `_api_search` tool; call it with
the original query. Every query term must occur in one operation, and the
hatch route must be visible and pass the read/write filter; hidden tools,
grants and read-only restrictions stay in force. On an `approvalRequired`
search the returned `_api_search` tool is still a read. Browsing does not
consult the vocabulary. Queries are bounded to 200 characters and eight terms,
and each hatch indexes at most 8,192 operations and 2,097,152 characters (1,024
per operation); the hatch's own search covers the rest, and main search never
claims an exhaustive operation search.

When a matched operation needs no arguments (a reviewed GET read served by the
hatch's `_api_read` with no path template or required input) and is what the
query names, the first page carries it in `readyCalls`:
`{ address, args, classification: "read", summary }`. Pass `args` unchanged to
`connecta.call` or `call_tool`. Every query word other than an action must
belong to a whole resource name in the operation's path or id, so a query with
no object word gets none. A ready call passes the same visibility, read-only,
grant and safety checks as the match, reads no account data, starts no
authorization, and keeps its read tool's `guideRequired` and
`guideRequiredReasons`. At most one per connector and three per page, in
connector order, on the first page only; none when an exact or complete
authored tool already answers the query.

When a non-empty query matches nothing, `queryAnalysis.guidance` names up to
three visible API search tools, in connector order with the omitted count, to
try with the original query before concluding the operation is unavailable;
browse or search for `_api_search` to list them all. If the query names a
configured connector, its identity and scoped-browse guidance comes first.
These pointers honor endpoint and tool visibility and, under
`safety: "approvalRequired"`, are suppressed on read-only endpoints and
connectors, though not for a connector a pool's `readOnly` lists.

**Request-local index.** Repeated searches in one request reuse one index for
the same catalog and filter; returned schemas are copies. Once a call or
search in a request has listed a connector's catalog, every later search and
native listing in that request lists that same catalog. Registry
invalidation (refresh, OAuth connect or disconnect, built-in vault set or clear)
takes effect before the next discovery read in that request. A custom vault's
mutations must also invalidate the registry. Changes from another process, and
direct storage writes, need not be seen until the next request.

### Refused writes

A scope that refuses writes it can otherwise see lists them instead of omitting
them: a read-only endpoint, a `readOnly` connector, and a pool's write, on a
connector it serves read-only, that its `writes` does not grant. `search_tools`, `connecta.search` and
`connecta.describe` return each with `classification: "write"` and
`callable: false`; only refused tools carry the field. `execute_read_code`
marks writes it refuses the same way without changing their served
classification, so a source write served as a read reads
`classification: "read"` with `callable: false`. Omitting them read as absence: an agent
told the person a tool did not exist instead of that the endpoint is read-only.

- Calling a scope-blocked write is refused with `read_only_endpoint` before
  validation or dispatch, and the message tells the agent to tell the user. A
  write `execute_read_code` refuses where a write route exists returns
  `destructive_tool_requires_approval` ([read programs](#read-programs)).
- Its row gets a one-sentence summary; `fullDescriptions: true` returns the
  full text.
- A native pool's `tools/list` omits them; a program there finds them through
  `connecta.search`.
- Only the scope's own catalog is listed. A tool the pool does not grant, a
  connector outside the pool, and a `"hidden"` tool stay undiscoverable. An
  address outside the admitted connectors returns `unknown_address`; an absent,
  hidden or ungranted tool on an admitted connector returns `unknown_tool`.

### TypeScript signatures

`includeSchemas: "typescript"` replaces both schema fields with one `signature`:
the function whose result is `(await connecta.call(address, args)).data`.

```ts
(args: { team: string; limit?: number /* <= 250 */ }) => Promise<unknown>
(args: { team: string }) => Promise</* observed, not declared */ { cursor?: string; issues?: { id?: string }[] }>
```

It is for reading: programs stay JavaScript. The output half is the declared
schema, else an observation marked `/* observed, not declared */`, else
`unknown`. It shares compact's budgets and truncation flags; a recursive,
unresolved or truncated part (past depth four or an exhausted budget) prints
`unknown` with a marker and sets the flag.

## Connector guides and skills

A connector's `usageGuide` is a markdown string or
`{ content, summary?, required? }`. `summary` refuses construction over 120
characters; absent, it is derived from the first body paragraph. Reserve
`required: true` for generic API wrappers and conventions a complete schema
cannot express. A guide states only what no schema, description or typed
refusal already tells the agent: money units, account or environment choice,
sensitive-data reduction, "absence does not prove" rules, and disqualifiers no
refusal enforces. A read-only connection is not served its guide's `writes`
blocks. One read-only notice leads a guide: the endpoint's on a read-only
endpoint, otherwise the connection's on a read-only connector. A hatch `page`
with `hasMore: true` and no `nextCursor` adds a `warnings` notice that the
result is incomplete.

Describe results carry the connector's `account`, a `guide: "connector:<id>"`
pointer and `guideSummary`; a search page carries them once per connector in
`connectors[<id>]`. Accounts that share a guide share its name, but each keeps
its own `guideSummary`. A row also carries `guideRequired: true` and
`guideRequiredReasons` when review is necessary:

- `connector_required`: the guide's `required: true`.
- `approval_required`: an unannotated or write-capable tool.
- `schema_truncated`: a requested compact shape was capped; the describe that
  returns the exact shape clears it.

The flag is advice, not a gate: nothing refuses the call, but fetch the guide
first for any reason listed. Without it, the summary decides: sequencing, units,
pagination, aliases and API conventions still need the guide when they affect
the task, while a complete one-read schema proceeds directly.

**Lookup.** Fetch a guide by the exact name search, describe, `skills({})` or
the inventory returns, never a manufactured `connector:<id>`. A bare connector
id (`skills({ name: "crm" })`) also serves its guide. `usage` and `investigate`
always fetch the built-in skills; a connector with that id keeps its guide at
`connector:usage`. A bare id without a guide fails with
`Connector "<id>" has no usage guide.`; names containing `:` never fall back to
a bare id. Native `skills/get` and `resources/read` take a `skill://` URI of at
most 32,768 characters; an unknown skill or file returns JSON-RPC `-32602`, an
unavailable source `-32603`. An alias shared by several guides fails as
ambiguous. Canonical names and document or root URIs take
priority over compatibility aliases.

The `skills` tool and `connecta.skill` return local guides and source skills
without frontmatter; native `skills/get` and `resources/read` add Agent Skills
frontmatter and keep the guide body, whitespace included. `file: "SKILL.md"` reads the main file with frontmatter. A
connector-scoped search that matches nothing keeps the connector's guide
metadata under `queryAnalysis`.

**Built-in skills.** `usage` holds program selection, examples and repair
guidance, fetched only when needed; `investigate` is domain-neutral guidance for
work spanning several services. The always-loaded instructions and tool
descriptions keep route selection, the fail-closed boundary and the minimum
guest syntax, so a client that never fetches a skill can still write a valid
first program. Each Connecta-authored meta and utility
description opens with a first line of at most 120 characters saying what the
tool is for, for hosts that show only that line.

**Stable descriptions.** Connecta-owned descriptions, schemas and instructions
carry deployment configuration only: the inventory, budgets, the read-only
setting, whether a guide exists, and the caller's skill sources. No catalog
outcome, call, auth state or timestamp reaches `tools/list` or the
instructions, so one configuration serves identical bytes everywhere, for
prompt caches and for hosts that key "always allow" on description text.
Changing the roster (adding, removing, reordering or retitling a connector, or
editing its description or `account`) or a budget changes the program
descriptions, so such hosts may ask for approval again.

**Instructions.** The endpoint instructions state the routes, the effective
write policy, and recovery through `nextAction`. On the meta surface they open
with the connector ids the caller's admitted view reaches, capped at 120 bytes
with an exact `+N more`; an id outside that view never appears. A pool
[`description`](./auth.md#pools) is placed first at `/agent/<pool>` and for its
members at plain `/mcp`. When the caller sees a skill source with an
[index](#deployment-skill-sources), the instructions end with it. Because plain
`/mcp` serves different callers different text at one URL, `initialize` and
`server/discover` are `cacheScope: "private"`.

### Shared account guides

When a caller sees two or more connectors with the same
[`account.product`](./integrating.md#name-accounts-of-one-product) whose guides
differ only in connection context, the catalog lists one document: the
maintained text and deployment instructions once, then an `## Accounts`
section. It is the first account's by connector id, so for `gmail_alice` and
`gmail_bob` every `guide` reads `connector:gmail_alice`; each account's own
names and URIs still resolve to it. `readFirst` in
[endpoint facts](#endpoint-facts) and native tool descriptions name each
connector's own guide.

- Shared: purpose, company, team, region, pinned or default ids, default page
  size, and `usageGuide.summary`.
- Separate: scopes, access, pin or no pin, `sensitiveFields`, live or test
  mode, whose identity it acts as, a fixed or mapped `subject`, deployment
  `instructions`, the maintained text, connector `readOnly`,
  `usageGuide.required`, and any `usageGuide` written for `api()`,
  `remoteMcp()` or a custom connector.

A shared guide is built per request from the accounts that caller sees, and
never names or counts another. Native `skills/list`, `skills/get`,
`resources/list` and `resources/read` responses that list or hold one carry
`ttlMs: 0`. An error about a shared guide repeats the name it was asked for. Accounts keep separate guides when the combined document would come
within 4 KiB of the 16 MiB skill limit. A `defineProvider()` provider marks what
tells its accounts apart with
`usageGuide({ context: [{ account: "Purpose: ..." }, "This connection only reads."] })`;
plain strings must match for accounts to share.

### Deployment skill sources

A deployment publishes Agent Skills no connector backs with `skills` on
`createConnecta`. Each entry is a skill source:
`inlineSkills(id, skills, { description?, index? })` from the package root
takes file maps from deployment code, and
[`githubSkills`](#github-skill-source) reads a GitHub directory. No custom
source is a published contract.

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
      { description: "Team workflows: pull request review.", index: [{ name: "review", when: "reviewing a pull request" }] },
    ),
  ],
  pools: {
    support: { tools: ["tickets"], skills: ["team"], members: supportTeam },
  },
});
```

Rules, enforced at construction with a `ConfigError` naming the source and
skill (`createConnecta` also throws for a repeated id or an entry not built by
`inlineSkills` or `githubSkills`):

- Source id: `^[a-z0-9]+(?:-[a-z0-9]+)*$`, at most 64 characters, unique, not
  `connector`, `connecta` or `downstream`. `description`: one line of 1 to 120
  characters.
- Skill: each key is a directory name equal to the frontmatter `name`, both
  valid Agent Skills names; the value maps relative paths to files, `SKILL.md`
  included, whose frontmatter carries `name` and a 1 to 1,024 character
  `description`; other fields pass through unchanged. Strings are stored as
  UTF-8; a `Uint8Array` is served byte-exact.
- Frontmatter: at most 32 KiB, in a strict YAML subset (block mappings up to
  eight deep, scalar sequences, one-line quoted scalars, literal and folded
  scalars, comments), with keys of letters, digits, `_` and `-` that start with
  a letter or `_` and are not `null`, `true` or `false`. Plain scalars resolve
  as the YAML 1.2 core schema does. Anything a parser could read two ways
  (anchors, tags, multi-line plain scalars, duplicate keys, unsafe numbers) is
  refused, so the manifest always equals what a YAML parser reads.
  [`githubSkills`](#github-skill-source) reads full YAML.
- Paths: relative, no `.` or `..` segment, leading `/`, backslash, empty
  segment or control character, at most 1,024 characters.
- `index: [{ name, when }]`: the skills the endpoint instructions name; each
  `name` is a valid Agent Skills name, unique in the index, and `when` is one
  line of 1 to 120 characters saying the work the skill covers.
  `inlineSkills` requires each name to be one of its skills.
- Bounds: 1,024 skills per source, 512 files and 16 MiB per skill; the whole
  listing keeps its 1,024-entry and 8 MiB bounds.

**Identity.** A skill's document is
`skill://connecta/skills/<source-id>/<skill-name>/SKILL.md`, with supporting
files at their relative paths under it, each segment percent-encoded, so
relative links resolve; the directory root resolves too. On `skills`
and `connecta.skill` its name is `<source-id>:<skill-name>`; the bare name
resolves when exactly one visible skill has it and fails as ambiguous
otherwise. Built-in names, guide names and the id of any connector the caller
sees take priority over a bare source skill name.

**Readers.** One registry serves all readers. Native `skills/list` and
`skills/get` return complete manifests (each file's URI, SHA-256 and size);
`resources/read` serves each file byte-exact, UTF-8 as `text` (`.md` as
`text/markdown`) and anything else as a base64 `blob`. `skills({})` lists source
skills by name with their frontmatter description. `skills({ name })` returns
`SKILL.md` without frontmatter, ending with a note listing supporting files in
path order (within 1,000 bytes, then `+N more`); the note leaves out any
ambiguous path. `skills({ name, file })` and `connecta.skill(name, { file })` return
one listed file's text, for any skill with a manifest. An unlisted, ambiguous or
traversing path is `not_found`; a binary file is `unsupported_capability`
(read it with native `resources/read`); `file` without `name` is
`invalid_args`. Source text takes the request's credential redaction. A
program's retained result holding source skill text pages only while the
caller still sees that source.

**Visibility.** A maintainer at plain `/mcp` and an open deployment's anonymous
caller see every source; a pool sees the sources its
[`skills`](./auth.md#pools) lists. A skill outside the caller's view is
indistinguishable from a missing one on every reader, and an invisible source
is never read.

**Failure.** A source with nothing to serve fails the skills listing, and its
names, URIs and files fail as `unavailable` with no source detail. Built-in skills and connector
guides stay readable by name.

**Always-loaded surface.** For a caller who sees any source, the `skills` tool
carries `anthropic/alwaysLoad` and its description lists the sources with their
descriptions in configuration order (within 600 bytes, then an exact
`+N more`). The endpoint instructions end with every visible source's `index`,
in configuration order then index order, within 1,024 bytes and then an exact
`+N more`, for example
`Skills: before work one covers, read it with the skills tool by this full name: team:review (reviewing a pull request).`
It comes last, so a host that truncates long instructions cuts it first: keep
the index short, most important first. Index names come from configuration;
no fetched source content reaches `tools/list` or the instructions, and
neither `initialize` nor `tools/list` reads a source.

### GitHub skill source

`githubSkills(id, options)` from `@zackbart/connecta/github-skills` serves the
skills in one directory of a GitHub repository: each immediate child directory
of `path` holding a `SKILL.md` is one skill, with every file under it. Nested
skills are not discovered. Identity, readers, visibility and the always-loaded
surface are those of every [skill source](#deployment-skill-sources). The
options' JSDoc (`GitHubSkillsOptions`) states their formats and defaults.

Install the optional peer dependency [`yaml`](https://www.npmjs.com/package/yaml)
beside Connecta (`npm install yaml`) in a deployment that imports this subpath.

```ts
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
});
```

- `repo` is on github.com; GitHub Enterprise is not supported. Pin `ref` to a
  commit SHA to fix the revision.
- Without `token`, the source reads a public repository at GitHub's
  unauthenticated limit of 60 requests an hour per IP. A token requires a
  credential vault (`createConnecta` throws a `ConfigError` otherwise). A
  fine-grained token needs only **Contents: Read**; a classic token needs
  `repo` for a private repository. A token function that throws, misses the
  check's deadline or returns no non-empty string is `token_unavailable`, and
  nothing is sent. It is called only when the process has no fresh snapshot for
  the partition it last resolved to, so it is not a per-read access check.
- `index` names are not checked against the repository; one it does not serve
  reads as an unknown skill.

**Frontmatter** is read as full YAML 1.2 with the core schema, so files formatters wrote are served
as a parser reads them. A block over 32 KiB, not a mapping, with a non-string or
duplicate key, over 100 alias expansions, or holding a value JSON would change
(`.inf`, `.nan`, `-0`, tagged values) fails the sync with `invalid_skill`.

**Freshness.** Snapshots live in the deployment's storage, so every process
serves the same one, and a snapshot publishes only once all its files are
stored. Within `freshFor` of the last check a read contacts nothing; the next
read after it checks the directory's Git tree within at most 10 seconds, while
concurrent readers serve the stored snapshot and a reader with nothing stored
waits for that sync up to its own deadline. The check looks at the Git tree, so a commit that does not touch
`path` changes nothing. An unchanged check is one request. A push therefore
appears on the first skills read more than `freshFor` seconds after the
previous check (five minutes by default), unless the request's time or the
platform's budget cuts the sync short; later reads resume it. A publish whose
storage write stalls past the sync's lease can leave the older revision marked
fresh for one extra `freshFor`. A sync must
finish within the discovery probe timeout (`discovery.probeTimeoutMs`, 30
seconds by default for MCP requests) less a fifth of it, at most two seconds. A cold first sync costs about 3 requests, plus one per `path`
segment and one per distinct file. Pick a subtree small enough for GitHub to
return its complete tree. A snapshot expires seven days after its last check,
and never after its oldest stored row; stored files expire after 30 days and
are re-stored after 15. A missing or corrupt stored file or manifest chunk is
repaired by that read or the next one, which bypasses `freshFor` but honors
GitHub's wait; two faults at once can take another read, or one more
`freshFor`, to clear. A sync cut short resumes at once after a deadline, and
within 30 seconds after a refused store operation; a file read in the request
whose store operation was refused fails as unavailable, and the next request
serves it.

**Cloudflare Workers plans.** GitHub requests count against an invocation's
subrequest limit and D1 queries against a separate one: 50 each on Free,
10,000 and 1,000 on Paid. A sync that exceeds the limit resumes on later reads.
A Free invocation stores about 19 files. A source is supported on a plan only
when its reads can store all of its files within the 15 days a re-store has: a
325-file source read once a day on Free cannot, and becomes unavailable when
its rows expire. Use a Paid plan for a large or rarely read source.

**Limits.** A sync fails and publishes nothing for: a directory name differing
from its frontmatter `name`; invalid frontmatter; a symlink or submodule; a
tree GitHub reports as truncated; more than 1,024 skills, 512 files or 16 MiB
in a skill; a manifest over 8 MiB; a file over 786,432 bytes (768 KiB); or a
file containing the token. The source never follows a URL found in a file and
reads nothing outside `path`.

**Failure.** A failed check or sync leaves the stored snapshot in service and
logs one payload-free warning, `[connecta] skill source warning` with
`{ source, code }`. The codes: `token_unavailable`, `network`,
`redirect_refused` (anything but `https://api.github.com`, or more than three
redirects), `unauthorized` (401), `forbidden` (403 without rate-limit headers),
`not_found` (repository, ref or tree missing, or invisible to the token),
`http_status`, `rate_limited`, `deadline`, `invalid_response` (malformed,
oversized, or a blob not matching its SHA), `path_not_found`, `truncated_tree`,
`invalid_skill`, `name_mismatch`, `symlink`, `submodule`, `bound_exceeded`,
`file_too_large`, `credential_in_file`, `storage`, `snapshot_unreadable`,
`manifest_too_large`. The next check waits for the later of GitHub's wait
(an integer-second `retry-after`, or the rate-limit reset when
`x-ratelimit-remaining` is zero; one minute when unusable, at most a day; one
minute after an ordinary 403) and, while a snapshot remains available,
`freshFor`; a deadline, or a storage failure with the snapshot already in
memory, adds no `freshFor` wait. A wait whose storage write is still pending or
fails when the lease expires can let one more request reach GitHub inside
GitHub's wait. With no stored snapshot the source is
unavailable as [above](#deployment-skill-sources) and the next read tries again,
after a rate limit once its reset has passed.

**Credentials.** The token is sent only to `https://api.github.com` as
`Authorization: Bearer`, never to a redirect elsewhere. It is registered with
the request's credential redaction and appears in no agent output, operator
record, log, storage key or stored value. Anything fetched that contains the
token in any form the redaction recognizes (see
[output redaction limits](./auth.md#output-redaction-limits)), in a file's bytes
or any value derived from them, parsed frontmatter and manifest entries
included, fails the sync with `credential_in_file` before it is stored. Rows
from old revisions, old tokens and removed sources are not deleted; they stop
being served and expire on their own.

**Token changes.** Snapshots are partitioned by token: nothing stored under one
token is read, reused or served under another. A new token needs a sync before
the source serves requests that resolved it; a previously used one can serve its
fresh snapshot or reuse its stored files. A process whose token function fails
serves the snapshot of the partition it last resolved, if any. Use a long-lived token: a function returning
a new value each time downloads the directory again. For a rotating token, such
as a GitHub App installation token, set `tokenIdentity`; every token the
function returns then shares one snapshot, a new token revalidates it with one
request once that token has checked every stored file, and a process that has
not resolved a token yet calls the function first and serves the snapshot, once
a token has checked it, only when the function fails. A process deletes, and
never serves, a stored file or manifest holding the token it resolved. Name the
identity for the access, and use it only when every token reads the same contents. A failed check keeps
serving the stored snapshot even on 403 or 404: when access narrows, switch to
a new identity; when it is revoked, remove the source. Removing only
`tokenIdentity` can reopen a snapshot an earlier token stored without one.

### Native Skills extension

The [Skills extension](https://github.com/modelcontextprotocol/ext-skills) is
Beta; Connecta refuses downstream declarations with an explicit `revision`.
Connecta declares `resources: {}` and `io.modelcontextprotocol/skills` and
serves `skills/list`, `skills/get`, `resources/list` and `resources/read` from
the same registry as `skills` and `connecta.skill`, with
`resultType: "complete"` and `cacheScope: "private"`: clients must key caches by
endpoint and caller. A dynamic downstream skill advertises and serves only its
main document.

- `ttlMs` is 300,000 for local-only views; 0 with any visible downstream skill
  source or a [shared account guide](#shared-account-guides); lowered to a
  source's limit (`githubSkills` uses `freshFor`).
- Listing pages hold at most five skills: usage, required guides, other guides,
  [source skills](#deployment-skill-sources) in configuration order then by
  name, downstream skills, then `investigate`. Later pages use
  `cursor`/`nextCursor`. Claude Code reads at most 20 pages, so it imports at
  most 100 skills.
- Local URIs are `skill://connecta/usage/SKILL.md`,
  `skill://connecta/connectors/<slug>/SKILL.md` and the source skill URI. A
  connector id that is a valid Agent Skills name is its slug; others get a
  normalized slug with a hash suffix, and collisions get a numeric suffix.
  Avoid a connector id equal to another connector's generated name. Former
  `connector-<hash>` names, roots and file URIs still resolve.
- Construction warns once when a guide's summary cannot say when to load it.
  Set `usageGuide.summary` to say so; non-English prose may warn falsely.

`remoteMcp(id, { url, skills: true })` opts into downstream skills, mapped
under `skill://downstream/<connector-id>/` with their tree, frontmatter,
manifests and digests preserved. Reads accept only files a complete manifest
advertises, or a dynamic skill's main file; non-file shapes, query or fragment
URIs and traversal segments fail closed, and no URI is fetched over HTTP.
Downstream skills need a whole-connector grant in the caller's pool and use the
caller's credentials. Skill listings and file bodies never enter a response
cache. A failed opted-in listing fails the whole skills catalog; known local
guides stay readable.

On `skills` and `connecta.skill`, downstream text carries a fixed third-party
origin prefix, as does each downstream description in `skills` listings, text
and structured. `connecta.read` applies it to text whose URI uses the `skill:`
scheme or ends in `SKILL.md`. Native `skills/get` and
`resources/read` stay unlabeled so digests verify: a native host must attach its
own origin label when it loads that content, as the extension requires.
Downstream files are proxied byte-exact within 512 files and 16 MiB per skill,
except that sent credential echoes are redacted (or the file withheld); digests
stay the downstream's, so a host's integrity check rejects altered content, and
refreshing the manifest cannot make such content safe to load. URI and digest
fields carrying a credential sent at any point in the request, including by
later catalog or read operations, are refused. Skill content never
reaches operator logs, activity or status.

## Result representation

For structured envelopes, `structuredContent` is the canonical value and
`content` mirrors it as compact JSON for text-only clients. Exceptions: the
skills listing's Markdown, native `read_result`'s header and raw page, and a
`skills` fetch, which returns the guide once in `content` with no
`outputSchema`. A program's `connecta.skill` returns `{ name, format, text }`.

**Direct calls.** Successes with `resultMode` omitted or `"mcp"` return data
only in `content`, with the downstream format in
`_meta["dev.connecta/format"]`, and never `structuredContent`, so a client that
prefers it cannot replace data with metadata. API results keep their serialized
value; downstream MCP content blocks pass through, and structured-only
downstream content gains a text block with its compact JSON. An existing text
mirror stays unchanged, with no second copy. Value-mode
successes return `{ ok: true, data, format, durationMs, attempts }` in both
forms. Invocation failures set `isError: true` and carry
`{ ok: false, error, durationMs, attempts }` in both forms in every mode.

**Accounts.** When the connector declares an `account`, every direct-call
result names it as `{ product, label, address? }`, so an agent holding several
accounts of one product sees which one answered:

- `resultMode` omitted or `"mcp"`: `_meta["dev.connecta/account"]`; `content`
  is unchanged.
- `resultMode: "value"`, a failure after the address resolved, and
  `connecta.call`: `account` beside `data` or in the error envelope.

Connecta sets it; nothing downstream can set or replace it. Later
`connecta.result` pages and errors thrown inside a program carry none. Some
hosts hide `_meta` from the model; use `"value"` there when the account matters.
A failure over its cap drops `account.address`, then the copy of `account` in
`content`, then `account` entirely, before shortening the message.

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

A remote MCP answer past its bound fails the call unread
([remote MCP servers](./integrating.md#another-remote-mcp-server)); it is never
stashed. The discovery ceiling counts both copies and JSON escaping. The stash
options take non-negative safe integers (zero disables stashing), count the
stored base64 envelope, which is larger than the result text, and are shared by every subject, pool, process and isolate on the
store; a full stash refuses new entries.

**Stash binding.** A retained result belongs to the authenticated subject or
user id, under the auth provider's namespace when it has one and
`connecta:auth:<provider kind>` otherwise, so keep subject ids distinct within
that namespace. An explicit principal is the fallback; open deployments and
auth providers that supply no identity share one partition. It binds the endpoint or
pool, request origin, connector, tool and classification, and for a program
return every call, read and catalog lookup that contributed. Each page rechecks
current auth, grants, pool membership and read-only policy, before decoding the
payload and again before returning it, so revocation during a read still refuses
it. A timeout names its stage, `result storage` or `access validation`. A `resultId` is a handle, never an
access grant, and caller arguments select no partition. A read a program
receives whole from its run's memory (up to 1 MiB) has no id and no recheck
for the rest of that run ([`L6`](./code-mode.md#cancellation-and-limits)).

**Offsets.** Offsets and `totalBytes` count the original UTF-8 text. An offset
inside a character moves back to its start, page ends align to characters, a
page smaller than one character widens just enough to make progress, and joining
pages reproduces the text exactly.
Oversized text with unpaired UTF-16 surrogates cannot be paged: it returns a
truncation notice with no handle. A read safe to repeat may recover it in
value mode; a completed write must not be repeated.

**Deadlines.** `timeoutMs` covers resolution, admission and execution under one
deadline, cut to the response ceiling, `execute.watchdogMs` (55 s by default)
from the request's arrival, so the client gets a typed result rather than its
own transport timeout. A call with no more than the dispatch floor left (100
ms, or a tenth of a ceiling under one second) is refused as a retryable
`timeout` at `details.stage: "response ceiling"` that says it was not sent
([`L3`](./code-mode.md#cancellation-and-limits)). Result processing uses the
remaining deadline (at least 1 ms), and storing a result stops waiting after 45
seconds. A
completed call whose result cannot be processed returns non-retryable
`result_processing_failed`: any write already happened and must not be
repeated to recover its output; programs keep it in `writes.succeeded`.

### Previews of reads over the cap

A result at or under its cap always returns whole. A successful direct read over
its cap (the connector's `maxResultBytes`, else `calls.maxResultBytes`, else
24,000 bytes), on a surface that lists a program tool, may show a sample
instead of its first bytes, with the result retained and a ready-to-edit
program in `nextAction`. It needs nothing from a provider, and is built from the
result after redaction and value safety.

- **Rows:** when the result's largest list holds at least 3 records or arrays,
  sits within 3 keys of the root and holds at least half the bytes, everything
  else fits in 1,024 bytes, the first row fits in 3,000 bytes, at least one row
  is left out, and every number survives `JSON.parse` exactly. The notice line carries `rows: { path, count, shown,
  keys }`; the body after the first newline is valid JSON in the result's own
  shape.
- **Text:** non-JSON text, or an API connector's text value, shows its line count (`text.lines`), its first 1,200
  and last 800 bytes, and `text.shownBytes`; its program returns lines matching
  an editable pattern.
- Everything else keeps the [first-bytes route](#truncated-direct-call-results),
  including results no program can read within `execute.maxHostCalls`, value
  mode, and native pools without `execute_code`.

**A call that may have written never previews**, including a source write
overridden to read: its result is its only copy. It keeps its first bytes, and
its notice says the write already ran.

A preview is presentation only: pages and program values are byte-for-byte
what they would have been, `nextOffset` is 0, and the body is not a prefix. It
drops no continuation field, total, warning, status or `format`, keeps array
positions, and shows `false` and `0` as they are. It
still fits the call's cap. If the stash fails, the read keeps its first bytes
and a paging-unavailable notice. When the host refuses the program tool, the
left-out rows cannot be read from this result; the hint says to narrow the read
with its own arguments or say what was not read.

### Truncated direct-call results

A `call_tool` or `call_destructive_tool` result over its cap without a
[preview](#previews-of-reads-over-the-cap) is one text block that begins with a
compact JSON notice: parse the text before the first newline, or the whole
block when there is none; the body follows.
`structuredContent` is absent. In value mode the notice is `data`.

```text
{"truncated":true,"resultId":"…","totalBytes":161420,"hint":"This write already ran: do not call it again to see its result. …","nextOffset":24000,"nextAction":{"tool":"execute_read_code","arguments":{"code":"async () => await connecta.result(\"…\", { offset: 24000, maxBytes: 3829 })"}}}
{"ts":"2026-09-16T21:31:11.759Z","actor":"sam.ortiz@example.com",…
```

The notice leads because clients cut oversized results from the end. When a
default-mode notice carries a `resultId`, `nextOffset` is the byte after the
preview and `nextAction` pages the rest; a notice without a handle has neither.
In value mode, `data` is the notice alone and paging starts at offset 0; if
stashing failed, `data` can carry a bounded preview with no handle. A lone text
block is measured and paged as its text; several text blocks page as their
serialized envelope from offset 0 and preview as their text joined by
newlines; non-text content returns the notice alone.

The default 24,000-byte cap keeps preview plus notice under 25,000 bytes: under
50,000 characters and 25,000 tokens for any text. Raise the cap, per connector
if need be, for clients that take more; a raised cap also raises Claude Code's
threshold ([host tool metadata](#host-tool-metadata)). A client that rejects
outright (Claude Code with `MAX_MCP_OUTPUT_TOKENS` below 12,500) needs a cap
under twice its limit. The `maxBytes` in `nextAction` (3,829 by default) is
sized so one page fits the default program result boundary under worst-case
JSON escaping, capped by the call's own cap.

The hint for a write opens "This write already ran: do not call it again to see
its result." For a read it offers reduction first: loop `connecta.result` over
the retained result in one program and return the matches. The loop is offered
only when every page plus two spare host calls fits `execute.maxHostCalls`
(about 432 KB at the defaults); past that the hint says to repeat the read
inside a program with `connecta.call` and reduce it there. Oversized program
returns carry the same route
([program returns](./code-mode.md#results-and-projection)), and a run that
completed any write gets the same no-repeat warning. Oversized discovery
responses have no paging route.

### Paging with connecta.result

Meta endpoints page inside a program; native pools without code list
`read_result` (`{ id, offset?, page?, maxBytes? }`) for the same handles.
Follow the notice's `nextAction`: it names `execute_read_code` where listed,
`execute_code` elsewhere, and `read_result` on a no-code native pool. A handle
within the program's
[read ceiling](./code-mode.md#connectaresult-and-connectaskill) says to read it
whole with `connecta.result(handle, { all: true })`. Otherwise loop, leaving
`maxBytes` unset:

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
format: "text", text }`. `page` and `offset` are mutually exclusive
non-negative safe integers (pages are zero-based; keep `maxBytes`, a positive
safe integer, fixed across them). Program pages default and clamp to the smaller of the call's cap and 32
KiB; `read_result` uses the call's cap. Reassemble inside the sandbox. When the
whole result will not fit the calls a program has left, the hint gives the
pages to read per program and says to return the reduction so far with
`nextOffset` and continue within the 15-minute retention. A read-only endpoint
or connector cannot read a write's stash.

A refused stash write cannot undo a downstream success: the result carries a
paging-unavailable notice with no handle, and a write's notice still says it
ran. Activity records success, and operator logs get a fixed warning without
storage error text. A program's retained result is readable from a later request only after
its run publishes it; until then paging returns `result_not_retained`
(`retryable: false`) or `not_found`. Never repeat a write to recover output.

## Lexical discovery

`search_tools` and `connecta.search` return the same flat page, field-name lists
aside. Top-level search
omits schemas unless asked; programs default to TypeScript signatures. Route
policy and the page budget can change rows and page boundaries between the two.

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

Only `catalogErrors`, `tools`, `total`, `offset`, `limit` and `hasMore` are
always present. Optional fields (`alsoOn`, `accountUnspecified`,
`namedAccountUnavailable`, `descriptionTruncated`, schemas, `signature`,
`outputSchemaSource`, schema keys, `callable`, `guideRequired`, `connectors`,
`nextOffset`, `matchMode`, `absence`, `queryAnalysis`, `readyCalls`) are
omitted, never `null`. Rows carry the address, served `classification` and no
`annotations`; describe returns annotations. `connectors` holds facts shared by
a connector's rows once per page. `schemaFormat` is `"json"` for JSON Schema and
`"text"` for compact strings and signatures.

**Catalog errors.** `catalogErrors` comes before `tools` and must be read on
every page: it holds typed failures from visible catalogs, even beside healthy
matches. Each entry has `connector`, `code`, `message` and `retryable`, may
carry `retryAfterMs`, `retry`, `nextAction`, `stale`, `ageMs` and the
[authorization handoff](#authorization-recovery) fields (`recovery`, `status`,
`authorizationUrl`, `operatorUrl`, `instructions`, `credential`), and has no
others; a scoped search repeats its failure in `queryAnalysis.catalogError`,
where `connector` is optional. Named accounts lead, then credential and
permission failures. Messages are fixed text, never connector-supplied error
text. `provider_permission_denied` asks the resource owner to grant access and
offers no reconnect. Discovery never starts recovery.

**Unscoped search timing.** Each connector gets at most 5 seconds (or
`discovery.probeTimeoutMs` when shorter) within a nine-second search budget, and
`discovery.concurrency` bounds the connectors asked at once; health storage and
a cache read can extend the response. A connector that recently timed out or
failed slowly may be skipped for up to 60 seconds, as may one that took 250 ms
or more to refuse a sign-in Connecta stores: for that caller only, until that
sign-in changes in Connecta. One the budget never reached is `not_asked` and
records no health, so the next search asks it; one another search is refreshing
is `not_asked` with `retryAfterMs`. All say to search with `connector` set,
which bypasses the skip, and all but a sign-in entry are `retryable: true`. A
skip whose failure carried the downstream's wait (`Retry-After`) says instead to
wait the rest of it, at most 60 seconds.
A healthy connector whose catalog always takes more than 5 seconds can stay out
of unscoped search until a scoped search or call warms it. A cached catalog
does not check the credential: a revoked one can still list cached tools, while
calls and a credential Test report the failure.

### Stale listings

When a connector does not answer an unscoped search (timeout, a recent skip,
the budget, `unavailable`, `rate_limited` or a retryable failure), the search
lists that connector's last complete catalog for the same owner, credential and
catalog generation, up to 24 hours past its expiry. Its `catalogErrors` entry
then adds `stale: true` and `ageMs`, the milliseconds since the downstream last
confirmed that catalog. An entry without `stale` lists no tools
for that connector.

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

A stale listing grants no dispatch authority: calls, scoped search and
describe use ordinary catalog resolution, so removals and reclassifications
apply once the refreshed catalog is accepted. Classification, hidden tools,
pool grants and read-only endpoints apply to stale rows as to live ones. Auth
and permission failures, refusals and malformed catalogs never list a stale
catalog, and a partial catalog is never stored or listed. Where the runtime can run work after the
response, an unscoped search may list an expired catalog at once and refresh up
to four in the background, least recently tried first, and a probe that runs out
of its own deadline starts one background refresh of at most 20 seconds. A
scoped search, `connecta.describe` and a native `tools/list` skip that
immediate expired-catalog shortcut.

An authorization or permission refusal retires that credential's catalog in
every isolate: it is neither listed nor reused, fresh or stale, by discovery or
by a call's five-minute fallback, until a listing succeeds. On a shared
credential that covers everyone using it; otherwise only the refused caller. A
credential change, OAuth connect or disconnect, operator invalidation or
completed [catalog refresh](#catalog-refresh) retires it at once for every owner, and any of these during a probe also takes
the tools out of that search. A listing lifts only the retirement it read before
asking, so a refusal that lands while it runs stays until a later listing
succeeds. A custom connector's listing is kept only if its credential did not
change while it listed. Limits:

- A custom connector's credential is compared when its listing starts and when
  it is refused; a change back to the same credential in between goes unseen,
  as does a connector sending a credential it kept from earlier, and the
  refused credential's catalog can then be listed stale if it becomes current
  again. A refusal whose credential changed while listing, or cannot be read,
  retires the connector's catalogs for every credential and owner.
- A retirement that cannot be written logs `catalog fence failed`; the catalog
  stays reusable until a later refusal, a new listing or its stale limit.
- A connector whose `tools/list` keeps answering 401 or 403 has no catalog to
  fall back on, so every call that must resolve a tool through it fails until a
  listing succeeds, even when the credential may call but not list.

### Catalog refresh

A cached catalog hides a tool its downstream just gained or changed until the
TTL passes. `refresh_catalog { connector }` lists one connector from its
downstream now, within `discovery.probeTimeoutMs`. A complete listing retires
every catalog cached for that connector, for every caller, pool and isolate, so
each next search, describe or call lists it again. It takes exactly one
connector id: no list, wildcard or "all".

```json
{ "connector": "tickets", "refreshed": true, "toolCount": 14, "added": ["merge_tickets"], "removed": [] }
```

`refreshed: true` carries `toolCount`, the tools the caller's scope sees after
the listing. `added` and `removed` appear only when a complete earlier catalog
was still stored for this caller. Each names at most 50 tools in 8,000 bytes, with
`addedOmitted` or `removedOmitted` counting the rest, and like `toolCount`
covers only tools the caller's pool grants and the deployment does not hide. A
tool changed under the same name is in neither list.

`refreshed: false` carries a `reason` and a fixed `message`:

- `cooldown`: a refresh of this connector started less than 60 seconds ago, by
  any caller on any endpoint. Nothing is retired and the downstream is not
  contacted. `lastRefreshAgoMs` and `retryAfterMs` say when it started and when
  the next is allowed. The 60 seconds are fixed, not configurable.
- `static_catalog`: the tools are declared in deployment code (`api()`), so
  there is nothing to refresh. It starts no cooldown.
- `listing_failed`: the listing failed, timed out or was incomplete. The result
  is an error whose `error` has the fields of a `catalogErrors` entry, and
  `retryAfterMs` is the rest of the cooldown, which a failed attempt starts too.

**What a failure leaves.** The connector is listed first and its catalogs are
retired only after a complete listing, so a failed refresh leaves fresh
catalogs serving and [stale listings](#stale-listings) available, with one
exception: a listing refused for auth or permission retires that credential's
catalog, as above, and the `message` says so. The cost is one more listing: the listing that proves the downstream
answers is not stored, so each caller's first use afterwards lists again, and
a downstream that fails in between leaves that use no catalog to fall back on,
as after any invalidation. A custom `Connector` already lists on every
request; refreshing it only drops its retained fallback copy.

**Scope.** The connector resolves through the caller's scope. One outside the
pool, withheld by `members` or otherwise hidden answers `Unknown connector`,
exactly as `authorize_connector` does; a caller who sees any tool of a
connector may refresh it. A read-only endpoint lists and runs the tool, since
it changes only Connecta's cache. Programs cannot call it: it is not in the
`connecta.*` API. A [native pool](#native-tool-surface) does not list it.
Activity records one `refresh` operation with its outcome and typed error
code, never tool names.

Use it only with a specific reason to believe a connector's tools changed, such
as a user saying they just deployed one. Catalogs refresh on their own when the
TTL passes or a credential, connection or operator action invalidates them.

### Pages and summaries

`total` counts this response's matches; offsets are stateless, so `total` can
change if a catalog refreshes between pages. `nextOffset` is present only when
another page remains.

A `search_tools` page ends before the row that would pass 36,000 bytes of its
compact JSON text, with `hasMore: true`; `limit` stays as requested. The first
row and all metadata are kept even past the target, and the whole response must
fit the 256,000-byte ceiling, else `result_too_large`: ask for compact schemas
or omit `fullDescriptions`. A program's page ends at the 256,000-byte ceiling
instead. Neither is configurable.

A `read` row's `description` is its first sentence (joined to the next until 40
characters, within 160), with `descriptionTruncated: true` when text was left
out; `fullDescriptions: true` returns the original text and no flag. A `write`
row this scope can run always carries its full description, so a
precondition stated late is on the page that finds it. Write descriptions share
32 KiB per page; the page ends before the write that would pass it, and a write
alone over it gets its own page. `fullDescriptions: true` lifts the write budget,
not the page budget.

### Matching and ranking

Search matches whole words (with inflections and the abbreviations
`config`, `db`, `doc`, `env`, `org`, `repo`, `var`) in tool names, summaries,
titles and descriptions, weighted in that order, with rare terms above common
ones. It also matches the owning connector's configured title and description
and a tool's top-level input property names and descriptions (up to 512
characters per tool and 131,072 per catalog); these count toward coverage but
never make a match complete. A shared
synonym map widens common words (`email`/`mail`/`gmail`,
`schedule`/`calendar`, `money`/`finance`/`payment`, `bill`/`invoice`,
`file`/`document`, `task`/`todo` and a few more) on every connector; a shared
synonym makes a match complete only when no searched tool states the word
itself. A maintained provider may declare `searchSynonyms`, which never widen
another connector's matches. A query
with no ASCII terms matches nothing; an empty query browses.

Ranking, in order: exact tool names and addresses; connectors the query names
by id, title or a recognized service name; tools whose name, title or summary
cover every term (a tool on the named connector need not repeat its name);
then API vocabulary matches and tools whose name states a query word; then
other partial matches. When a complete match exists, weak partials can be
dropped, so a missing partial does not mean an operation is unavailable. Within
a tier, reads rank before writes unless a query word states a write (`create`,
`send`, `update`, `delete` and similar, in English, never a past participle
such as "uploaded"), and a query whose first word outside connector names is a
read verb (`list`, `get`, `find`, `search`, `show`, `read`, `fetch`, `count`)
still ranks reads first. In `execute_read_code`, tools it can call rank first.
Score and catalog order break remaining ties. An exact
connector id or title browses that connector. Rows expose no scores.

**Grouping.** A tool several connectors offer identically appears once, at its
best rank, with the other addresses in `alsoOn` in rank order, each independently callable
with the row's callable status. Only rows the caller can see are grouped, and a
write refused on a read-only connector never shares a row with the same write a
writable connector runs. Observed output schemas never affect grouping, and a
grouped row shows none. The row shown is the one whose address is the whole
query, else the member whose connector id and title words the query names most,
then the best-ranked. A browse groups nothing. `total` and offsets count grouped rows.

**Accounts.** A row carries `accountUnspecified: true` when another visible
connector with the same
[`account.product`](./integrating.md#name-accounts-of-one-product) offers the
identical tool: its `address` is one account of several, not a default. For a
write, use the account the user named, otherwise ask; for a read, choose one or
query each. A `connector` scope, a query that is exactly the row's address, or, on a read row only, a query
naming one account by its whole label, address or connector id clears it. Where
one name contains another only the longer counts, a name made only of the
product's words names none, and matching normalizes Unicode and folds case.
Nothing else in a query clears a write row. A connector listed stale still
counts, and a named account listed stale is selected as usual.

When the query names an account whose catalog did not answer, no row is that
account's: every row of that product carries `accountUnspecified: true` and
`namedAccountUnavailable: { connector, code, retryAfterMs? }`; those rows never
share a group with another product's tool, and the page offers no `readyCalls`
for the product. Search with `connector` set to that account
rather than calling another account's row.

**Absence and partial matches.** An unknown `connector` scope, or an unscoped
query naming a recognized service (GitHub, Linear and others) that no visible
connector's id or title names, returns no tools and
`absence: { service, message, configuredConnectors }`. A connector the endpoint
does not serve is indistinguishable from an unconfigured one, and an
unavailable catalog is a catalog error, never an absence. If no tool covers
every term, a wider any-term match returns with `matchMode: "partial"`, except
after an absence. `queryAnalysis` splits up to eight terms of up to 64
characters, marking longer input `truncated`, into
`representedTerms`, `otherResultTerms` and `unmatchedTerms`, with guidance for
partial, unavailable, unknown-scope and no-match results.

## Downstream input on direct calls

On MCP 2026-07-28, `call_tool` and `call_destructive_tool` relay a downstream
`input_required` through Connecta's own sealed `requestState`. This needs an
authenticated principal and a vault with `requestStateKey`, `seal` and `open`.
Retry the original call with identical arguments, the returned
`requestState` and the `inputResponses`; Connecta continues only the same
connector and address after the normal identity, pool, classification, schema
and admission checks. Each state is one-use, claimed before dispatch, and expires;
tampering, changed arguments, cross-principal or cross-pool reuse, and
concurrent or repeated consumption are refused. Neither the opaque downstream
state nor the downstream's original input keys appear in agent output, and no
prompt, state, response, arguments or raw error reaches activity, logs or
status.

- Only form and URL elicitation the client declared on that request is
  forwarded (`elicitation: {}` means form), and capabilities are checked again
  on retry. Sampling and roots are unsupported.
- Unknown response keys are ignored. Accept, decline and cancel all continue the
  pending downstream call, so the downstream can finish or end it; URL
  acknowledgements, decline and cancel carry only their action.
- A URL must be HTTPS with no userinfo, control or space characters, or known
  credential, and must stay byte-identical through agent redaction; Connecta
  refuses an unsafe URL rather than rewriting it, never adds credentials and
  never follows it. Messages begin `Downstream <connector>:`.
- A form whose schema redaction would change is refused.
- Prompts, continuation results, discovery and catalogs that echo any round's
  state (percent-decoded, JSON-escaped, short, or as a serialized number,
  boolean or null) are refused before redaction, paging, stashing, error
  shaping, schema observation or caching. Binary blobs are not decoded for
  echoes.
- Bounds: 64 KiB of downstream payload, of input responses and of state
  history, 16 inputs, 256 characters per key, 128 KiB of sealed state. `input_required_invalid`,
  `input_required_limit`, `input_required_unsupported` and
  `input_required_round_limit` are non-retryable.
- Programs and in-process meta-tools never relay downstream input; a read
  there returns `input_required_unsupported` with a `nextAction` naming the
  equivalent direct call and bounded original arguments.

A downstream asks for input from inside its handler, so a suspended write may
already have applied. A write's `input_required_unsupported`, round-limit
refusal, or input that cannot be relayed (no sealing vault, private state over
its cap) carries `writeOutcome: "unknown"`, offers no new request, and a
program counts it in `writes.unknown`; reconcile the target before any fresh
write. A failed continuation spends its state. Auth recovery and downstream
input share one three-prompt, ten-minute window; a downstream continuation that
fails auth ends with that failure rather than switching to an auth replay.
Write continuations stop at an
HTTP 401 or redirect rather than refresh and resend, and HTTP 403 scope
escalation stays disabled; read continuations keep normal OAuth refresh. A
spent read continuation's fresh-call `nextAction` takes precedence over generic
retry advice, while auth and permission repair and unknown-write
reconciliation stay in force. Connecta's confidentiality
guarantee covers its own handling of `requestState`; a downstream that
discloses its own state is outside it.

## Authorization recovery

Every pool, native included, lists `authorize_connector`. It accepts only
connectors already granted to the request; it cannot enable a connector or
widen pool scope. It accepts no secret and starts no downstream consent, and
listing never creates a handoff. After repair, a host must refresh its tool
list to call a native pool's repaired tools (degraded lists carry a 60-second
cache hint), and a host that keeps its first list needs a reconnect or a new
conversation; a program can call them by address at once.

**URL elicitation.** On MCP 2026-07-28, a host declaring `elicitation.url`
receives `resultType: "input_required"` with a `connecta_auth` URL prompt to an
identity-checked `/connect/<id>` link (built from `publicUrl`) when a call or
program needs recoverable authentication and the caller may manage that
connector. A read may re-run after a mid-handler auth failure only when its
classification came from a catalog accepted within its TTL; raw fetches and
custom connector transports cannot establish that eligibility. A write may elicit
only when Connecta's own credential resolution failed before its handler was
entered. Programs also need a fresh read classification for every entered call.

Some hosts declare `elicitation.url` but never show it, and wait on their own
timeout. Two settings return the handoff at once instead:

- `authElicitation: false` at the top level or on a pool.
- A request carrying `x-anthropic-client: Cowork`, a host that otherwise answers
  `cancel` only at its 180-second tool timeout. The header only selects the
  handoff; it grants nothing.

Pending prompt state from an earlier request still verifies and resolves.

To continue, the host echoes `requestState` and its bare
`inputResponses.connecta_auth` response on the original `tools/call`.

Accept re-runs the original call and does not prove consent completed. Each
accept rechecks every previously entered read; a write classification, changed
digest or stale catalog returns `auth_replay_refused` with reconciliation
guidance. Decline or cancel ends without dispatch as `auth_declined` or
`auth_cancelled`, which a client can send without showing anything. Where the
caller may still connect, the refusal carries the handoff and
`nextAction: { url, purpose }`:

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

Give that link to the user once, then stop: do not prompt again, retry or reach
the service another way until they confirm. If they already refused, only
mention it. If the refusal has no link, repeat the request once for a new one,
unless the user refused. Three prompts are allowed per ten-minute window, then
`auth_round_limit`. Each state is consumed once. Every link in a flow stays
live; a `force: true` flow's links share one reset. State integrity, expiry,
principal, endpoint and tool failures return JSON-RPC `-32602` with
`data.reason: "invalid_request_state"`; changed arguments or code return a
typed `invalid_request_state`. Retry state grants no access.

**Error codes.** `downstream_oauth_required` needs an OAuth grant;
`auth_required` needs operator credential or configuration repair; both carry
the envelope below. `provider_permission_denied` means the provider refused a
permission or scope: ask its owner or administrator; it invites no reconnect.
A host rejected before MCP dispatch gets HTTP 401 or 403 with
`error.code: "host_auth_required"`, `recovery: "host_connection"` and the auth
adapter's `WWW-Authenticate` challenge (custom non-JSON responses expose
`Connecta-Error-Code`, `Connecta-Recovery` and `Connecta-Next-Action` headers
instead, also exposed to cross-origin hosts): repair the host's connection or
grants, not with
`authorize_connector`.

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

`recovery` follows what the connector declares:

- `oauth`: `authorizationUrl` to `/connect/<connector>?h=...` and instructions
  to sign in as the initiating user;
- `operator_config`: `operatorUrl` to the connection UI, with the credential
  label and fields (a `remoteMcp()` connection with
  `auth: { type: "credential" }` is this when vault and UI are configured);
- `unavailable`: an honest configuration message, never a dead link.

On hosts without URL elicitation, the same handoff rides on direct-call
`error`, program `error.data` and `error.details`, search `catalogErrors`,
`queryAnalysis.catalogError` and describe `errorDetails`. Give it to the user or
operator. `nextAction` repeats it so no `authorize_connector` call is needed:
`{ url, purpose }` for a link, `{ action: "contact_operator", purpose }` for
`unavailable`. It stays `{ tool: "authorize_connector", arguments: { connector } }`
only when no handoff could be attached (no factory, or signing failed) and on a
program's terminal `write_outcome_unknown`. After a write of unknown outcome or
with `reconciliationRequired: true`, `purpose` says to re-read the target once
they confirm, never to retry. One handoff is minted per connector per call or
program run; a later request gets a fresh one. Errors never request `force`.

For an operator credential, an explicit `authorize_connector` returns
`recovery: "ready"` when the declared fields are configured; it does not test
the key. If a call just failed with an auth or configuration error, give the
`operatorUrl`, `credential` and `instructions` to the operator anyway.

**Links.** Copy `authorizationUrl` exactly; do not decode or re-encode its
token. It expires after fifteen minutes and carries no browser authentication;
request a fresh one with `authorize_connector`. `force` applies only to OAuth
and may discard the stored grant when the browser visits. Issuing a link, and
writing a static credential, require the user's management permission for that
connector; the `/connect` visit and callback verify the same initiating user
under Clerk or Cloudflare Access. A signing credential vault, an interactive
provider and `publicUrl` are required, else `unavailable`. A signing-only vault
issues a readable handoff naming the principal and cannot serve URL
elicitation; see [connect links](./auth.md#short-connect-links).

After consent or a credential update, check the original failure: if it has
`reconciliationRequired: true`, `writeOutcome: "unknown"` or
`code: "write_outcome_unknown"`, re-read the target before any fresh call.
The next call reads a static credential update without a redeploy.

## Routing recovery

Predictable local refusals carry structured recovery in both result modes. An
unknown connector suggests an unscoped search; an unknown tool scopes it to its
connector. The action follows the caller's route: `search_tools` at top level,
`connecta.search` inside a program. On a writable endpoint, `call_tool`
reaching an unannotated, write-capable or destructive tool returns
`destructive_tool_requires_approval` with `nextAction` for
`call_destructive_tool`; nothing is sent, and the message ends with the tool's
full description so its preconditions are seen first. On a read-only endpoint
every write path returns `read_only_endpoint` with no `nextAction`: no write
route exists, and only the operator can provide one. `connecta.describe` keeps
failures inline per address ([`S4`](./code-mode.md#connectadescribe)).

Other recovery actions use `nextAction.action` with a `purpose`:
`reconnect_host`, `contact_operator`, `inspect_capabilities` (unsupported task,
Skills or resource capabilities, code `unsupported_capability`) and
`recover_result`. Missing or expired handles are `not_found`; storage outages
`unavailable`. An unknown skill name returns `not_found` with a `nextAction`
listing skills, as does a known connector that has no guide. None authorizes
anything or replays a write.

### Echo budgets

Every caller-authored string a refusal repeats gets 512 UTF-8 bytes:

| Field                                                                         | Over budget                               |
| ----------------------------------------------------------------------------- | ----------------------------------------- |
| `args` on `call_tool` and `connecta.call`                                     | dropped whole; re-send what was just sent |
| the attempted address                                                         | clamped with a trailing `…`               |
| unknown `connecta.result(id)`, `authorize_connector.connector`, `skills.name` | clamped the same way                      |
| `search_tools.connector`                                                      | rejected with `invalid_args`              |

Echoed arguments omit `writeOnly` values at any depth. `oneOf`/`anyOf`
alternatives must agree on sensitivity; unresolved or remote references,
sensitive `patternProperties` or `additionalProperties`, unsupported rules and
traversal limits omit the whole echo; a private array element omits its whole
array, keeping indices intact. `argsRedacted: true` marks a partial echo. A
failed result-storage read returns typed `unavailable` without backend error
text. Use
an echo only to identify the target; a new call needs the original arguments.
Submitted `writeOnly` values also join the call's output redaction: downstream
text quoting them is redacted before any output, log, emit or stash, under the
[output redaction](./auth.md#what-a-servers-errors-may-say) contract.
Search, describe and native listing check listed tool and schema names against
private values already sent in this request. If redaction would change a
checked name, that connector gets a non-retryable `connector_call_failed`
catalog error for this request. Its tools stay callable and unknown tools omit
suggestions. A program's final result and logs still redact values sent after
discovery, including matches in previously returned names.

Activity records refusals with a `friction` class (`tool_not_found`,
`schema_retry`, `destructive_reroute`, `auth_required`) and clamps the
caller-authored ids it keeps ([`V2`, `V3`](./code-mode.md#activity)). A result
too large to return inline is `result_too_large` friction on a successful call.

## Recovery limits

`invalid_args` without findings points to scoped schema inspection; `not_found`
asks to verify the id, account and visibility; `unavailable` asks the operator
to restore the connector. `nextAction` holds an executable action and `retry`
the explicit limits. An uncertain write has no safe replay: read its target
before any fresh operation. Host authentication needs a host reconnect;
downstream handoffs repair credentials; a permission denial needs the resource
owner.

## Argument recovery

**Redacted values.** API hatches refuse `[redacted]` markers in request paths,
query keys and query values; body fields and named kit writes refuse whole `[redacted]`
values and withheld links before sending. Obtain the original value or omit the
field: never copy `{ "token": "[redacted]" }` from a read into a write.

**Cursors.** Pass signed hatch and named-list cursors back unchanged. They bind
the connection, owner and arguments, hatch search and details cursors also the
index content, and on a caller-mapped connection the caller and pool owner,
which the readable cursor does not reveal. Another caller's or an altered
cursor, or a changed index, is `invalid_args` before any request; start
discovery again. Cursors survive restarts with persistent storage. A signing-key load failure is retryable
`unavailable` ([cursor-key recovery](./deploying.md#recover-a-cursor-signing-key)).

**Validation.** A remote MCP tool's `inputSchema` is checked before dispatch, so
a mismatch is non-retryable `invalid_args` on every route, with one
`validation` envelope:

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

- `path` is a JSON Pointer; the first undeclared key reads `<key>`. `expected`
  states the failed constraint and the position's others. `received` is the
  JSON type, `missing`, or, for a numeric bound at a non-sensitive position of a
  named tool, the number.
- At most eight findings, with path and expected clipped to 256 characters and
  received to 64, within 4 KiB: optional detail, then the example, then trailing
  findings are dropped whole. `truncated: true` says something was dropped.
- `example` is one valid call synthesized from the schema, or
  `exampleUnavailable` (always for API hatches, whose `*_api_details` has the
  operation's arguments). `conditionalRequirements` lists `dependentRequired`
  and `dependentSchemas` requirements.
- A refusal never contains a submitted string or key, and a `writeOnly`
  position never renders an enum, `const`, pattern, default or example. A
  custom connector's own findings must follow the same rule. Operator records
  hold only checked failure facts, never findings or examples.
- When findings are complete, there is no `nextAction`; otherwise it points to
  scoped discovery. What the validator declines to evaluate is
  [`E8`](./code-mode.md#errors).

A direct call not shaped `{ address, args }` fails before resolution; neither
tool accepts MCP's `name` or `arguments` keys. `unknown_address` lists
`configuredConnectors` from this endpoint's scope only. `unknown_tool` carries
up to three `suggestions` for near names, refused writes included, and where
this scope refuses writes adds that refused writes are listed with
`callable: false`.

### Unknown write outcomes

A dispatched write is never reported retryable once the downstream may have
acted on it, and Connecta never replays a write.

- **When.** A write that times out after dispatch returns `write_outcome_unknown`
  (`retryable: false`). A 5xx, a network failure, a reply that broke off, any
  code thrown after a 2xx or 408, a JSON-RPC error a `remoteMcp()` server
  returns over a 2xx after `tools/call` was sent (`-32602` included), a
  `remoteMcp()` 4xx other than 401, 403, 408 or 429 whose body is not a
  JSON-RPC error, a redirect (never
  followed for a write), and a downstream MCP `isError` (with
  `toolAnswered: true` and the tool's own words up to 4,096 bytes) are
  non-retryable with `writeOutcome: "unknown"`. A timeout before dispatch stays
  `timeout`; reads keep their own verdicts.
- **Known failures** need refusal evidence for the whole call: Connecta refused
  it before it left, or the downstream answered a 4xx other than 408 that its
  provider reads as a refusal (Stripe's 424 is not one; for `remoteMcp()`, a
  4xx carrying a JSON-RPC error body). An error code alone is never evidence. A custom connector cannot show it: a served write whose
  `callTool` throws after entry is unknown whatever its code. A maintained
  provider whose completed call's request ledger records an auxiliary resource
  read and proves that only auxiliary resource reads and token mints departed
  (a token mint alone proves nothing) keeps the failure's ordinary advice,
  including for a timeout or auth failure that call reports, so the timeout and
  auth rules here do not apply to it; an explicit `writeOutcome: "unknown"`
  always wins. `api()` and `remoteMcp()` connectors are always conservative.
- **Auth failures after entry.** An auth failure after a write's handler or
  transport was entered (a credential refusal, a static OAuth refresh failure, a
  `remoteMcp()` connect or initialize 401 before `tools/call`) keeps its code
  and `/connect` guidance but reports an unknown outcome, `retryable: false`,
  with `reconciliationRequired: true`: the write may have partly run, so reconcile
  its target before retrying after connection. A non-auth refusal before
  `tools/call` is sent stays known.
- **HTTP 401 on a write** is unknown, never resent and never retryable: it keeps
  its auth code (`auth_required` or `downstream_oauth_required`) with
  `writeOutcome: "unknown"`, `reconciliationRequired: true` and a handoff that
  says to authorize, then re-read the target. Nothing later in the call changes
  that, and it cannot become a success. Once renewal yields a different
  credential it is `connector_call_failed`, still unknown; Google Workspace
  renews on the next call, so its write keeps the auth code and handoff. The
  exception is a
  provider whose vendor documents authenticating before acting: Stripe with an
  API key, for a v1 answer carrying `Request-Id`. A read's 401 stays a refusal.
- **Classification.** The rules apply when either the served or the source
  classification is write; missing source hints count as write. A request
  counts as a read only with a positive read classification and a recorded GET
  or HEAD; method-override headers keep it a write. A tool read on both sides
  keeps read retry advice even over POST.
- **Messages.** No text on an unknown write says to retry it: wait-and-retry
  wording is dropped, and handoffs say to re-read the target. A composite call's
  later failure leaves earlier requests unknown and sends nothing more.
- **`uncertainCall`** `{ address, args?, argsOmitted?, argsRedacted?, recovery? }`
  identifies the write. `args` may be partial; when absent or redacted, use the
  original arguments. `recovery` holds facts recorded before dispatch, such as
  an `idempotencyKey` (up to 255 characters; a blank key is `invalid_args`
  before dispatch; other facts are capped at 128 characters, four per call,
  with camelCase names of at most 32 characters, and are dropped whole when
  larger). Only when exactly one write carrying that key was sent through one
  connector that owns the call, never a wrapper or a connector entering more
  than one boundary, does `retry` add that reusing the key with the exact
  original arguments cannot repeat it while the vendor retains the key (Stripe
  may prune after 24 hours). A write answered HTTP 401 never gets this advice,
  even with the key. Operation hints grant no retry credit.
- **Programs** count such a write in `writes.unknown` and fail with it even
  when the guest caught it: with the auth verdict if one applies, else
  `write_outcome_unknown`, listing up to ten in `unknownWrites` and
  `uncertainCalls`, with `unknownWritesTruncated` and `uncertainCallsTruncated`
  when more exist.
- **Direct `callTool`** from deployment code, outside an invocation: a write
  that may have been sent and then timed out or was aborted keeps its code with
  `retryable: false` and `writeOutcome: "unknown"`, and only an idempotency key
  the vendor actually receives keeps its retry advice. A read's timeout stays
  retryable, and a read's own abort reason is rethrown unchanged.

Retryability comes from typed errors, HTTP status, registered OAuth codes, SDK
timeout classes and network codes. Prose ("timeout", "rate limit", "503" in a
body or URL) never changes the verdict. JSON-RPC `ProtocolError.data` is
dropped at the downstream boundary.

## Native tool surface

A pool set to `surface: "native"` lists each downstream tool as its own MCP
tool instead of the meta-tools, for clients that defer tools behind their own
search (Eve, Claude Code with tool search) or run their own code mode
([host settings](./deploying.md#hosts-that-run-their-own-code-mode)). Plain
`/mcp` is always meta for a maintainer; a person routed there by their pool
membership gets that pool's surface.

```ts
pools: {
  assistant: { tools: ["crm", "tickets"], members: ["agent:assistant"], surface: "native" },
  assistant_lean: { tools: ["crm"], members: ["agent:assistant"], surface: "native", executeCode: false },
}
```

A native pool lists:

- each visible downstream tool, named as below, with its object input
  constraints, no `outputSchema`, and `_meta["dev.connecta/address"]`;
- `execute_code` unless `executeCode: false`; each tool's description then
  gives its `Program address: <connector>.<tool>`;
- `read_result` only with `executeCode: false`, paging the same handles with
  the same checks as `connecta.result`;
- `authorize_connector` and `skills`, always.

`search_tools`, `call_tool`, `call_destructive_tool` and `refresh_catalog` are
not listed, so a native pool has no on-demand
[catalog refresh](#catalog-refresh); its catalogs follow their TTL. A tool
whose connector has a guide appends `Guide: skills <name>` with that
connector's own guide name.

**Names.** A read is `<connector>__<tool>` and a write
`<connector>__WRITE__<tool>` when the tool name uses only `[A-Za-z0-9_-]`, has
no `__`, does not start with `_`, and the whole fits 48 characters; otherwise
the name is shortened with a six-hex-digit hash suffix, and a connector id not
starting with a letter is prefixed with `C`. A name depends only on the
connector id, tool name and served classification. A name a client holds for a
read can never select a write: every write's name contains `__WRITE__` and never
ends in `_` and six lowercase hex digits, and a read whose own tool name
contains `__WRITE__` is always hashed. Two tools that would share a name are both
left out with an operator warning and stay callable by address in
`execute_code`. Read names from `tools/list` rather than building them; host
approval rules and allowlists for a write must use its `__WRITE__` name, and a
tool that changes classification changes name. Programs use the address, which
never changes.

**Annotations** come from the served classification only: a read is
`{ readOnlyHint: true, destructiveHint: false, openWorldHint: true }`, a write
`{ readOnlyHint: false, destructiveHint: true, openWorldHint: true }`. A
`"read"` override never gives read annotations to a tool whose source declares a
write; `"read-repeatable"` does, accepting that a host may repeat the call
([overrides](./integrating.md#another-remote-mcp-server)). A read-only endpoint
or connector, and a pool on a connector its `readOnly` lists, leaves the writes
it refuses out of the list.

**Calls take the existing paths.** A read's name is the `call_tool` call for its
address and a write's name the `call_destructive_tool` call, so classification,
`read_only_endpoint`, validation, admission, redaction, single-attempt writes,
auth elicitation, downstream input, result caps and activity (source `native`)
are enforced identically. Results are native `content`. A host-injected key is
dropped only when the tool has no input schema or Connecta can prove the schema
does not declare it; an open object alone does not keep it, so a tool that uses
such a key should declare it. The key is kept when the proof fails: a reachable
schema uses a keyword beyond `properties`, `required`, boolean
`additionalProperties`, local `$ref`, `allOf`, `anyOf`, `oneOf` and
annotations, a reference is unresolvable or non-local, or the walk passes 256
schemas.

**Approval is the host's, enforcement is Connecta's.** Some hosts resend calls
they believe are read-only after a connection failure, as new requests Connecta
cannot tell apart. So a name is bound to its classification: if a tool changes
from read to write after the host cached its list, the cached read name takes
the `call_tool` route and is refused before dispatch
(`read_only_endpoint`, or `destructive_tool_requires_approval` with
`nextAction.tool` set to the write's name), however often it is resent. The
write runs only by its own name after a refreshed list. A cached write name
whose tool is now a read still runs, once. `tools/list` carries a 300-second
private cache hint (an hour on meta endpoints), 60 seconds when a connector is
missing or stale.

**Known limit: a change Connecta has not seen.** Connecta enforces the catalog
it holds. A vendor that turns a read into a write before Connecta's catalog
refreshes is treated as a read by every read-annotated route (`call_tool`, a
read-annotated native tool, programs on a read-only endpoint), and a resending
host can deliver it more than once. Only the catalog refresh closes this
window.

**Listing.** `tools/list` is one page with no cursor. A pool listing more than
1,000 tools fails with a JSON-RPC error asking the operator to narrow it;
nothing is silently dropped. A connector that does not answer in time is listed
from its last complete catalog as in [stale listings](#stale-listings), with
the 5-second deadline (a connector with nothing to fall back on keeps the full
deadline), each
tool carrying `_meta["dev.connecta/stale"]` (`code`, `ageMs`, `retryAfterMs`)
and write annotations whatever its classification. A connector whose catalog
fails with nothing to fall back on, or for auth, permission or a malformed
catalog, or whose schema cannot be represented as object arguments, is left
out whole with an operator warning, and returns with the next listing that
loads it; for a schema, correct it or use the meta surface. Ordinary
`type: "object"` schemas are listed byte-identical. Listing never starts authorization; the server declares
`tools.listChanged: false`.

**Instructions** say to call one known operation directly, combine several in
`execute_code` by `Program address`, state the write policy, never resend a
write to see its output, and follow `nextAction`. A pool `description` comes
first.

**Recovery.** `authorize_connector` stays listed when catalogs fail and lists
the granted connector ids in registry order (within 1,024 bytes, then an exact
`+N more`). Use it for a missing connector,
then refresh the host's tool list. Discovery `nextAction` points to the host's
own search (`host: "search"`, with a `query`); retry text names the native
tool, also in a failure a program on the pool catches. A capable host resumes
native auth and downstream input with the same tool name, arguments and
returned `requestState`; a changed name, target or arguments, expired state and
spent nonces are refused. A refusal of a stale read name says nothing was sent: refresh the list and
call the write's own name only if it is still wanted. Never resend a write to
recover output.

**Diagnostics.** `connecta doctor --pool assistant` reads the surface from the
`skills` tool's `_meta["dev.connecta/surface"]`, checks the local tools, fails
on unavailable catalogs, listing-cap errors and stale connectors
(`Native discovery degraded`), and dispatches no downstream tool. That metadata's
`catalogErrors` and `staleCatalogs` name failing connector ids to every client
of the pool. The operator UI and `describeConfig()` show each pool's effective
`surface` and `executeCode`; change them in code. Keep native pools bounded.

### Eve agents

The Eve helper ships separately as `@zackbart/connecta-eve`; Connecta core
supplies the native pool surface and has no Eve dependency. The helper composes
its guidance from [endpoint facts](#endpoint-facts); see that package for setup.

## Endpoint facts

`server/discover` and `initialize` advertise the endpoint in
`capabilities.extensions["dev.connecta/endpoint"]`:

```json
{
  "surface": "meta",
  "executeCode": true,
  "executeReadCode": true,
  "readOnly": false,
  "connectors": [
    { "id": "crm", "title": "Customer records", "readFirst": "connector:crm" },
    { "id": "tickets", "readOnly": true },
    { "id": "warehouse", "unlisted": true }
  ]
}
```

- `surface`: `"meta"` or `"native"`.
- `executeCode`: whether `execute_code` is listed; always `true` on meta.
- `executeReadCode`: whether `execute_read_code` is listed; always `false` on
  native.
- `readOnly`: the effective policy, true when every connector the endpoint
  reaches is itself read-only, or when the endpoint is read-only and its pool
  has neither `writes` nor a `readOnly` list.
- `connectors[]`: each connector the caller's scope reaches, in registry order,
  with `title` when it says more than the id, `account` when declared,
  `readFirst` (the connector's own guide name) for a required guide,
  `readOnly: true` for a connector that is read-only itself, which refuses every
  write, or that the pool's `readOnly` lists, which refuses every write outside
  the pool's `writes`, and
  `unlisted: true` for a connector the pool's `unlisted` names or a tool-less
  `googleAccount()` beside a product connector that declares `account` and is
  not itself `unlisted`: keep it off the model's
  roster; it stays callable and authorizable.

The facts come from the admitted scope and deployment code, never from request
arguments: a pool member sees their pool's connectors, a maintainer the whole
catalog, and a refused caller gets a 404 with no facts. Reading them loads no
catalog, probes no credential and records no activity; they say nothing about
health or authorization and grant nothing. A server without the extension
leaves the surface unknown.
