# Integrating services

Use this guide to change connectors in deployment configuration.
[All agent routes](./README.md) are in the index.

## Make one connection read-only

Every connector accepts optional `readOnly?: boolean`, defaulting to `false`:
`remoteMcp("notes", { url: "https://notes.example.com/mcp", auth: { type: "headers", headers: {} }, readOnly: true })`,
`api("tickets", { readOnly: true, tools: [] })`, and maintained providers such as
`stripe("billing", { purpose: "Revenue reports", auth: { type: "apiKey" }, mode: "sandbox", readOnly: true })`. See [Stripe setup](./providers.md#stripe) for the operator-managed key.
A custom `Connector` sets `readOnly: true` on its connector object.

Search and describe list known write and unclassified tools with `callable: false`; native tool listings omit them. Every write-classified operation is refused before dispatch on every endpoint, including writes named in a pool's `writes`, maintainers' plain `/mcp`, programs, `call_tool`, and `call_destructive_tool`. See [refused writes](./meta-tools.md#refused-writes).
Effective read-only is endpoint `readOnly` OR connector `readOnly`; connector
`false` never widens an endpoint. Existing pool/deployment inheritance is unchanged.
Guides may still name unavailable tools. The operator UI shows a Read-only badge.

## Add or remove a connector

Connectors are code-owned. Edit the deployment's `src/connecta.config.ts`;
there is no install button or runtime registration API.

To add one:

1. Choose a maintained provider, `remoteMcp()`, or `api()` using the sections
   below. Give it a unique, stable id such as `crm`; renaming an id selects
   different stored credentials and changes every tool address.
2. Put the constructed connector in `connectors`. Keep secrets in environment
   variables or the encrypted vault. Choose shared or personal auth explicitly
   for the intended audience; agents cannot see personal-auth connectors.
3. Add the id (all its tools) or exact `id.tool` addresses to the intended
   pools' `tools`. Maintainers reach plain `/mcp` without pool restrictions and can use connectors that admit them.
   Follow [the agent pool layout](./auth.md#organizing-an-agents-pools) for an
   agent: a shared connector goes in the tool list of the lowest tier whose
   entire audience is authorized to use it (billing restricted to leads goes
   in the leads tier); per-user connectors and Workspace connectors with a
   mapping `subject` go only in personal pools.
4. Run the deployment's `npm run typecheck` (Worker copies: `tsc --noEmit`),
   restart Node or redeploy the Worker, and
   [connect its credential](./auth.md#connect-a-shared-credential) if needed.
   Run [doctor](./deploying.md#verify-and-diagnose), discover its tools from
   the intended pool, and perform a bounded read. Check an excluded pool too.

For example, merge this fragment into the existing configuration, retaining
its storage, executor, auth, and `readOnly` settings:

```ts
import { remoteMcp } from "@zackbart/connecta";

const crm = remoteMcp("crm", {
  url: "https://crm.example.com/mcp",
  authScope: "shared",
  auth: { type: "credential", credential: { label: "CRM API token" } },
});
const base = ["crm", "tickets"]; // the agent's lowest tier
// connectors: [crm, tickets], agents: ["assistant"],
// Agent tiers list only agents; people use a separate pool sharing base.
// pools: { assistant: { tools: base, members: ["agent:assistant"] } }
```

To remove `crm`, first disconnect its OAuth grant or delete its saved
credential while the connector still exists, using a signed-in maintainer
for shared auth. Each person disconnects their own personal account. Remove
`crm` and its exact addresses from every pool's `tools`, `writes`, and shared tier constants. Remove its id from `unlisted` and `classification`, then remove its entry from `connectors`, unused imports, and unused secret configuration. Omit optional `writes` or `unlisted` when empty. Retire a pool only if neither `tools` nor `writes` leaves it any connector or tool access. Point affected clients at an authorized surviving endpoint or retire their configuration. Typecheck, restart/redeploy, run doctor, and confirm discovery and calls no longer find it. Removing configuration alone does not revoke a
credential at the downstream service; revoke unused credentials there too.

## Choose a connector

| Need                             | Configuration path                                | Check before using                                                                    |
| -------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| A maintained integration         | Its `@zackbart/connecta/providers/<name>` factory | Published factory declarations, auth ownership, supported tools                       |
| Another hosted remote MCP server | `remoteMcp()` from the root package               | Endpoint, authentication, current catalog, and read/write annotations                 |
| A selected HTTP API capability   | `api()` from the root package                     | Input/output schemas, explicit read/write hints, bounded handler, credential handling |

All produce connectors in the deployment's `connectors` array and use the same
registry enforcement, caller grants, result bounds, and activity paths. There
is no runtime installation or registration. Keep connector IDs unique and
stable because they prefix canonical `<connectorId>.<toolName>` addresses.

`members` is optional on `remoteMcp()`, `api()`, every maintained provider,
and custom connectors. It narrows who sees the connector, people and agents,
on every endpoint, maintainers' plain `/mcp` included; see
[connector members](./auth.md#connector-members).

`callAdmission` is optional on `remoteMcp()`, `api()`, custom connectors, and
provider variants that expose an override. Only omission or `undefined` uses
the connector's documented default, which may be no admission. Every defined
value is validated at construction. Malformed policies, including `false`,
`null`, `0`, and `""`, throw before serving requests; they never disable
admission or select a default. Custom connector policies are validated when
the deployment constructs its registry.
A queued connector call whose wait reaches `queueTimeoutMs` is refused with a
concurrency `rate_limited` error, even if timer delivery is delayed. For example,
with `maxConcurrency: 1` and `queueTimeoutMs: 10`, releasing the occupied slot
after 40 ms refuses the expired waiter instead of dispatching it.

## Name accounts of one product

When a deployment connects the same product for several accounts, declare which
account each connector reaches:

```ts
gmail("personal_gmail", { purpose: "Alice's own mail", account: { product: "Gmail", label: "Personal" }, ... });
remoteMcp("crm_east", { url, account: { product: "CRM", label: "East", address: "east@example.com" } });
```

`account` is optional on `remoteMcp()`, `api()`, every maintained provider and
custom connectors. [`googleAccount()`](./providers.md#google-account) takes
`label` instead and sets it on every product connector.

| Field     | Rule                                                                                                                                                                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `product` | Required, at most 64 characters. Connectors are accounts of one product only when this matches exactly                                                                                                                                                |
| `label`   | Required, at most 64 characters. The account's short name, unique within its product whatever its case or Unicode form                                                                                                                                |
| `address` | Optional, at most 320 characters. It is your statement, not proof of the account a grant is bound to: a reconnect or a changed `accounts` rule does not update it. Everyone who sees the connector sees it, so leave it out when it must stay private |

Each is one non-empty line without surrounding whitespace or control or format
characters, bidirectional controls included. Anything else, an
unknown key, or a repeated label fails construction.

It is display metadata. It groups the [inventory](./meta-tools.md#discovery-context),
helps [search](./meta-tools.md#lexical-discovery) pick the address a grouped row
shows, and marks a row whose account is still to be chosen. Choose labels people say
whole, because part of a label names nothing. A connector without a `title` is
searched as if its `product` were one. Accounts whose guides differ only in what
identifies them, such as a purpose or team id,
[share one guide](./meta-tools.md#shared-account-guides), and each
[call result](./meta-tools.md#result-representation) names its account. To keep two
accounts' guides separate, give them different `instructions`. `account` grants and
hides nothing, and calls still go to the connector's own address. Only connectors the
caller can see are grouped. To add an account, add its connector; there is no default account and no
`account` argument.

## Maintained integrations

Import a provider individually from its published subpath. For a vendor's
hosted MCP server, use [Hosted vendor MCP servers](#hosted-vendor-mcp-servers).

The [human README](../README.md#what-you-can-connect) lists available
integrations. In the installed package, `dist/providers/<name>/index.d.ts`
and its imported declarations describe each factory's options. After adding
a connector, use `search_tools` to discover its current tools and `connecta.skill("connector:<id>")` in `execute_code`
to read its runtime guide; provider source skills are not installed files.
Supported Google product connectors can use administrator-managed domain-wide delegation or ordinary OAuth with `{ oauth, authScope }`. In delegation, a fixed `subject` names one account and a mapping `subject` resolves a person's account or the agent pool's `owner` ([auth guide](auth.md#pool-owners-for-google-workspace)). In OAuth mode, the connected grant follows `authScope` and ignores pool owners.
A request must not choose its own account. Gmail sends and permanently deletes mail as
destructive writes the host approves, and Drive never permanently deletes files. Google Docs setup and hatch limits are in
[Google Docs setup](./providers.md#google-docs). Slides setup is in
[Google Slides setup](./providers.md#google-slides). Meet setup, its three scopes
and the capabilities Google gates are in [Google Meet setup](./providers.md#google-meet).
Calendar setup, its single
full-Calendar scope and refused push channels are in
[Google Calendar setup](./providers.md#google-calendar).

Stripe, Vercel, and Cloudflare vendor only their APIs. Cloudflare setup is in
[Maintained provider setup](./providers.md#cloudflare).
Keep their existing API auth choices. For token setup, team routing, bounded logs
and upload limits, see [Vercel setup](./providers.md#vercel).
GitHub provides scoped App-authenticated repository reads, release writes and guarded merges; see [GitHub setup](./providers.md#github). Hosted servers use distinct
`remoteMcp()` entries, separate from maintained API providers.

For Stripe API-key setup, see [Stripe setup](./providers.md#stripe).
Intercom vendors its REST API with a shared access token; every conversation
write acts as the teammate the deployment's `admin` names, never one a call
chooses. See [Intercom setup](./providers.md#intercom).
Prefer a restricted `rk_` key with only read permissions for read-only access;
Stripe enforces it too.

For Planning Center construction, token permissions, product exclusions,
per-product versions and rate/admission limits, see
[Planning Center setup](./providers.md#planning-center). Its `pco_api_search`
and `pco_api_details` discover reviewed operations; `pco_api_read` reads them,
and `pco_api_write` sends approved writes.

Church Community Builder's `sensitiveFields` option controls the documented
sensitive response fields. Advanced search can still filter on dropped sensitive
fields, so matching rows can reveal their values by inference. Where that
matters, omit `read:advanced_searches` from the exact configured OAuth scopes.
See [Church Community Builder](./providers.md#church-community-builder)
for OAuth setup, scope boundaries, permanent withholding, paging and limits.
Tithe.ly's option works the same way; see [Tithe.ly](./providers.md#tithely).

For Google Forms authentication setup, scopes, response privacy and refused publish/watch
operations, see [Google Forms setup](./providers.md#google-forms).

Google People's `sensitiveFields` option controls contact addresses, birthdays,
notes and the other personal fields it names;
[`googleAccount()`](./providers.md#google-account) takes it as
`people: { sensitiveFields }`. See
[Google People setup](./providers.md#google-people-contacts-and-directory) for
scopes, the three address books and directory limits.

## Another remote MCP server

Declare its endpoint and intended auth mode. This fragment uses a server-stored
credential slot; replace the illustrative URL with the real endpoint:

```ts
import { remoteMcp } from "@zackbart/connecta";

const service = remoteMcp("service", {
  url: "https://mcp.example.com/mcp",
  description: "Our team's hosted service",
  auth: { type: "credential" },
});
// Add service to connectors. Configure the vault; a signed-in maintainer
// supplies its credential through the operator UI.
```

Credential auth defaults to an `Authorization: Bearer` header. Choose framing
from the downstream contract, not from its HTTP API's convention. Remote auth
also supports OAuth, static headers, and request-local token resolution. Use
[shared and personal auth](./auth.md#shared-and-personal-auth),
[client registration](./auth.md#downstream-oauth-client-registration), and
[request-local tokens](./auth.md#request-local-downstream-bearer-tokens)
for those cases. Secrets belong in deployment secret storage or the vault,
not source literals. For a first-party downstream that already trusts this
deployment, request auth can
[forward the admitted principal](./auth.md#forwarding-the-admitted-principal)
instead of asking each person to authorize it. When people sign in through
Cloudflare Access, `auth: { type: "caller" }`
[forwards the person's own credential](./auth.md#forwarding-the-callers-own-credential)
to a downstream behind the same Access team, which verifies it itself.

Optional `fetch` sends every MCP request for one connector through a
deployment-supplied function instead of global fetch, such as a Workers
service binding: `fetch: (input, init) => env.NOTES.fetch(input, init)`. `url`
still names the logical origin, and its HTTPS, redirect and same-origin rules
apply. `fetch` receives each request once with `redirect: "manual"` and must
not retry. It cannot be combined with OAuth auth. See
[over a Workers service binding](./auth.md#over-a-workers-service-binding).

Use optional top-level `headers` for non-secret resource context:
`remoteMcp("crm", { url: "https://crm.example/mcp", headers: {
"X-MCP-Toolsets": "tickets,notes" }, readOnly: true })`. These headers apply to
MCP handshake, catalog and call requests at the exact resource URL path, never OAuth
metadata, token or registration requests. Values are included in cache and
negotiation identities. They are never treated as sent secrets: program and
direct-call arguments equal to a header value reach the downstream unchanged on
every call, and results, catalogs and errors that echo a value return it as
sent. Configuration descriptions show only names. Never put credentials here. Use `auth` for secrets. Extra
headers cannot be combined with `auth.type: "headers"`, collide with an
auth-owned name, or set HTTP transport/session headers
(`Accept`, `Cookie`, `Host`, `Content-*`, hop-by-hop headers, `Last-Event-ID`,
`Mcp-*`), OAuth client-auth headers, or credential-named headers such as
`X-Api-Key`. Names are case-insensitive.

Runtime-discovered tools default to read exactly when `readOnlyHint === true &&
destructiveHint !== true`; otherwise they are writes. Override individual tools
only in deployment code through the existing `classification` map:

```ts
classification: {
  crm: { list_tickets: "read", ensure_default_view: "read-repeatable", update_ticket: "write", internal_export: "hidden" },
},
```

`"write"` requires the host's approval path. `"hidden"` omits a tool from search
and describe and refuses guessed-name calls, including programs. An absent
runtime tool leaves its override dormant with an operator warning once each time a catalog read changes
the connector's override warnings in that runtime, across callers and principals; the override
applies if that exact name returns. Unknown static tool names fail construction.
No argument can change these rules. `"read"` depends on what the tool's source
states:

- **The source explicitly declares a write** (`readOnlyHint: false`,
  `destructiveHint: true`, or contradictory hints): the tool stays a write and is
  never served read-annotated, because a host may resend a read-annotated call
  after a connection failure. `call_tool` refuses it with the next step, naming
  `call_destructive_tool`. It runs on `call_destructive_tool` and `execute_code`, and
  read-only endpoints and connectors list it as not callable and refuse it. An operator warning names the override once per change in
  that runtime, across callers and principals.
- **The source is silent** (no `readOnlyHint` and no `destructiveHint: true`): the
  override is the only evidence, so the tool serves as a read with read
  annotations. Setting it asserts that the call is safe to repeat, because the host
  may resend it and Connecta cannot tell a resend from a new call.

An unannotated tool served as a read by `"read"` remains write-like at the source and is refused by `execute_read_code`. `"read-repeatable"` also admits reviewed source-write or unannotated tools to that route when the deployment accepts a possible host resend. For example, `crm.ensure_default_view` must atomically create at most one view for the same stable id and return the existing view on repeats without additional side effects. It serves as a read, but a host may resend it. Connecta keeps its one-attempt rule for write-like calls. Prefer `"read"`: if a vendor later declares a write, `"read"` fails safe and `"read-repeatable"` does not.

Replay and failure decisions treat a call as a write when either its
effective class or its source class is write. The source class is the verified
server annotations;
deployment overrides never change it. Connecta sends a write at most once per admitted call, including when OAuth renews or the transport reconnects. A tool call in a newly submitted program is a new call and can apply the write again. Reconcile an unknown outcome before issuing a fresh write. After possible dispatch, its
failure also reports an unknown outcome with no retry or wait advice; a proven
unsent failure retains its own recovery advice. Connector `readOnly` remains
optional and composes with endpoint policy.

On Node, follow the [Node transport and proxy requirements](./deploying.md#start-on-node).
A connector with its own `fetch` hands writes to that function, which owns their
single attempt. Workers use native fetch with manual redirects; failures after
dispatch remain unknown and non-retryable.

Every answer on the MCP transport is bounded as it streams, and nothing past a
bound is read. For ordinary MCP transport replies, the tool bound is the larger of `results.maxStashBytes` and 8 MiB. Each listing page uses the larger of that tool bound and 32 MiB; other replies use the tool bound, with HTTP errors and 202 responses handled as described below. With downstream Skills enabled, `skills/list` and `resources/read` use their dedicated bounds. Result retention has a separate stash budget and can decline a result the transport accepted. A JSON body past its
bound, declared by `Content-Length` or counted, fails; on an event stream each
event is bounded, progress and other events still arrive as they complete, and
an answer resumed with `Last-Event-ID` is bounded and answered as the request
it resumes, under that request's bound, for as long as the request awaits its
answer. A standing stream no request owns that passes the tool bound is closed
for the rest of that connection and logged once, so the SDK cannot reopen it
again and again. An HTTP error or `202 Accepted` keeps its status, so authorization
recovery and write outcomes are unchanged, and only its first 64 KiB are read.
A tool call answered past its bound fails as non-retryable
`connector_call_failed`, whose message names the bound and says to narrow the
call with the tool's filters, fields, pagination or range. A write answered past
the bound was sent and answered, so it also reports `writeOutcome: "unknown"`
and is never sent again. Raise `results.maxStashBytes` to accept larger answers;
memory, especially a Worker isolate's, then bounds them.

Remote catalogs evolve. Discovery, direct calls, and programs enforce the
current annotations and `ConnectaConfig.classification` overrides. A leftover
`classify` option throws at construction and names that map. Provider reviews,
schema pins, `optional`, and `unlisted: "hide"` are removed. Missing or
contradictory hints make the source class write. Under `"read"`, contradictory hints also keep
the effective class write and missing hints do not. `"read-repeatable"` serves either as a read. Review behavior before setting a read override;
classification does not replace downstream scopes or caller grants.

## A hand-written HTTP capability

Define only the operations the deployment needs. Every `api()` tool needs a
nonempty description and explicit `readOnlyHint`. This local time tool matches
the shape used by the deployment templates:

```ts
import { api } from "@zackbart/connecta";

const time = api("time", {
  description: "Time, current timestamp",
  tools: [{
    name: "get_now",
    description: "Return the current time as an ISO 8601 timestamp.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: { now: { type: "string" } },
      required: ["now"],
    },
    annotations: { readOnlyHint: true },
    handler: async () => ({ now: new Date().toISOString() }),
  }],
});
```

For an HTTP handler, use its supplied `ctx.fetch` to register outgoing secrets
for redaction, pass the request signal, and bound any pagination or fanout.
Read declared credential slots through `ctx.credential`; do not return their
values. With a declared static OAuth configuration, use `ctx.oauth.fetch`,
which binds the grant to configured API origins and manages authentication.
`api()` refuses simultaneous `oauth` and `credential` declarations.
[Downstream OAuth on api()](./auth.md#downstream-oauth-on-api) owns a concrete
HTTP example and the client setup contract. With
`forwardCaller: { kind, header, fetch?, trustedOrigin? }`, a handler sends the
admitted person's own inbound credential through `ctx.callerFetch` and never
sees the token; see
[custom and api() connectors](./auth.md#custom-and-api-connectors).

Text a handler writes for the agent that names a Connecta route, such as "call
authorize_connector" in an auth error, uses `ctx.routes` (`ctx.routes.authorize`,
`ctx.routes.read`, `ctx.routes.write`, `ctx.routes.search`, `ctx.routes.program`,
`ctx.routes.skills`). Connecta sets it on every context it builds to the names of
the surface serving the call: the meta-tool names on the default surface, and
the native contract's wording on a native pool. It is optional in the type, so
fall back to the meta names for a context built elsewhere.

Mark every side-effecting tool `readOnlyHint: false`. On a writable endpoint
writes use `call_destructive_tool` or a program, within the caller's grants; a
`readOnly` endpoint refuses them and marks visible refused writes `callable: false` in search and describe; native tool listings omit them. See [refused writes](./meta-tools.md#refused-writes). Client approval is independent of
tool definition. Use declared output
schemas when known; runtime observations cannot replace them.

A write leaves once. Once a write-classified tool's handler has run, any
failure it ends with is non-retryable with `writeOutcome: "unknown"`, whatever
its code: a handler can reach the network in ways `api()` cannot observe, so
nothing it reports proves its write was not sent. A raw network error or an
`unavailable` becomes `connector_call_failed`; any other `ConnectorCallError`
keeps its code. Failures before
the handler runs stay ordinary refusals: argument validation against
`inputSchema` and missing authorization. Declare input constraints in
`inputSchema` so a malformed write is refused before the handler starts. In-process
calls treat undefined properties of plain objects as absent during validation,
including records nested in arrays. Other objects, such as dates, byte arrays
and class instances, retain their identity. For example, `{ title: "Minutes", cursor: undefined }` validates
like `{ title: "Minutes" }`. Validation leaves the caller's arguments intact;
handlers receive the normalized input. One input evaluation failure cannot
disable validation for later calls. A
read's failure keeps its own advice, so a network error stays a retryable
`unavailable`. `ctx.oauth.fetch` never resends a write the API answered with
HTTP 401 (see [Downstream OAuth on api()](./auth.md#downstream-oauth-on-api)).
When the handler settles, the call ends: a `ctx.fetch` or `ctx.oauth.fetch`
request it starts afterwards fails without being sent.

## Separate ownership from visibility

`authScope: "shared"` uses deployment-owned downstream auth; `"personal"` uses
the admitted principal's partition. Visibility is a different decision,
controlled by maintainers and pool membership. A personal connector must not close
over a shared secret or derive its owner from arguments. Remote MCP refuses
literal header credentials with personal scope. Review
[maintainers and members](./auth.md#principals-visibility-and-operators) and
[management permissions](./auth.md#management-permissions) before exposing a
new integration or its authentication controls.

Maintainers reach plain `/mcp` without pool restrictions and can use connectors that admit them. Other people reach their single pool at plain `/mcp`; its `tools` and `writes` define an upper access bound subject to connector members, identity and owner rules, and write policy. See [connector members](./auth.md#connector-members) and [pools](./auth.md#pools). One URL can serve the meta-tools to `alice` and a native pool's
tools to `bob`. After changing a pool's `tools`, `readOnly`, `surface` or
`executeCode`, check it as one of its members at plain `/mcp`, or as its agent
at `/agent/<pool>`.

After editing configuration, run the deployment's typecheck and doctor, then
perform a bounded read. Add negative checks for target restrictions and writes
when authoring a handler or provider. Follow repository verification policy
when changing package code.

## Connect an Eve agent

Use [`@zackbart/connecta-eve`](https://github.com/zackbart/connecta/blob/main/packages/connecta-eve/README.md)
in the Eve app for an app-owned connection and endpoint instructions refreshed
once per turn. It installs separately from Connecta. Follow its README for the
supported Node and Eve versions, the two agent files, token environment variables,
optional write approval and Vercel OIDC token source. Configure the server's
[agent and pool membership](./auth.md#issue-rotate-or-revoke-an-agent-token)
before connecting.

## Hosted vendor MCP servers

Connect a vendor's hosted MCP server with `remoteMcp()` as in
[Another remote MCP server](#another-remote-mcp-server). Where a maintained
provider covers the same vendor's API, keep that connector and give the hosted
connection its own id; a new id inherits no credentials or grants, so connect
it as the intended owner and grant only exact tool addresses checked against
the live catalog. Set `requireHttps: true`. `remoteMcp()` defaults to shared
auth: set `authScope: "personal"` for per-person grants. A hosted server
classifies from its live annotations; where the list below names a tool that
must stay non-read and its hints mark it read, set an exact `"write"` or
`"hidden"` override in `ConnectaConfig.classification`.

```ts
import { remoteMcp } from "@zackbart/connecta";

const tickets = remoteMcp("tickets_hosted", {
  url: "https://mcp.linear.app/mcp",
  requireHttps: true,
  description: "Issue tracking",
  authScope: "personal",
  auth: { type: "oauth" },
});
```

- **Basecamp:** `https://mcp.basecamp.com/mcp`, OAuth only, with
  `auth: { type: "oauth", scope: "full mcp offline_access" }`. Basecamp
  restricts dynamic registration for HTTPS callbacks, so it needs CIMD: a public
  HTTPS `publicUrl` its authorization server can fetch without interactive edge
  sign-in, or an external `auth.clientMetadataUrl`; see
  [client registration](./auth.md#downstream-oauth-client-registration).
- **Intercom:** `https://mcp.intercom.com/mcp`, or
  `https://mcp.eu.intercom.com/mcp` for an EU workspace; never substitute one
  region for the other. OAuth, or a credential sent as `Authorization: Bearer`.
  A non-loopback OAuth callback must be allowlisted by Intercom support. Fin
  Operator needs teammate OAuth; a static token is not equivalent. The REST
  API is the separate [`intercom()` provider](./providers.md#intercom).
- **Linear:** `https://mcp.linear.app/mcp`, or `https://mcp.linear.app/mcp/readonly`,
  which grants only `read` downstream; connector `readOnly` is a separate local
  restriction. OAuth, or a personal API key sent as `Authorization: Bearer`.
- **RevenueCat:** `https://mcp.revenuecat.ai/mcp`. OAuth, or an API v2 secret
  key sent as `Authorization: Bearer`. Keep one connection per project key.
- **Wispr Flow:** `https://api.wisprflow.ai/connect/mcp`, OAuth only, with
  `scope: "openid offline_access"` unless the deployment chose another. Personal
  and work accounts hold separate content.
- **Stripe:** `https://mcp.stripe.com/`, OAuth only; one grant can reach live
  and sandbox accounts. No call admission is applied by default; to stay within
  25 calls per second and four concurrent calls, set
  `callAdmission: { rules: [{ maxConcurrency: 4, queueTimeoutMs: 5000, retryAfterMs: 1000, budget: { kind: "rolling-window", maxCalls: 25, windowMs: 1000 } }] }`.
  Keep `stripe_analytics` non-read: it can create query runs.
- **Vercel:** `https://mcp.vercel.com`, OAuth only, from an MCP client Vercel
  has approved; the grant, not `teamId`, decides which teams it reaches. Keep
  `filter_project_envs` and `get_project_env` (decrypted environment values)
  and `get_access_to_vercel_url` (its URL is a credential) `"hidden"`, and
  `cancel_deployment` non-read.
- **Cloudflare:** `https://mcp.cloudflare.com/mcp`, OAuth only. The API
  provider's `accountId`, `zoneId` and `pin` do not constrain it; authorize the
  intended account. Check `execute`'s live annotations and override it when
  they mark it read.
- **GitHub:** `https://api.githubcopilot.com/mcp/` with `redirects: "none"`.
  Use `auth: { type: "request", token }` with a token the deployment mints,
  renews and confines itself, or a separately scoped static token as
  `auth: { type: "credential", header: "Authorization", scheme: "Bearer" }`.
  `github()`'s App identity, repository `scopes` and guards do not apply to
  this connection. Top-level `headers` `X-MCP-Toolsets` and `X-MCP-Tools`
  select vendor tools and confer no repository permission.
- **Notion:** `https://mcp.notion.com/mcp`, OAuth acting as the authorizing
  user; an API integration token does not replace it. Keep
  `notion-delete-databases` and `notion-delete-pages` non-read.
- **Mixpanel:** `https://mcp.mixpanel.com/mcp`, `https://mcp-eu.mixpanel.com/mcp`
  or `https://mcp-in.mixpanel.com/mcp`, matching the project's region. OAuth,
  or a service account as
  `auth: { type: "credential", header: "Authorization", scheme: "Bearer Basic", credential: { label: "Service account" } }`
  with the `username:secret` pair in its vault slot; `remoteMcp()` base64-encodes
  it, and plain `Basic` or `Bearer` is not equivalent. Keep `Get-Experiment`
  non-read: it can persist results and conclude an experiment.
