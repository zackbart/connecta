# Integrating services

Use this guide to change connectors in deployment configuration.
[All agent routes](./README.md) are in the index.

## Make one connection read-only

Every connector accepts optional `readOnly?: boolean` (default `false`):
`remoteMcp("notes", { url, auth, readOnly: true })`,
`api("tickets", { readOnly: true, tools: [] })`, or a maintained provider such
as `stripe("billing", { …, readOnly: true })`. A custom `Connector` sets
`readOnly: true` on its connector object.

Every write-classified operation on it is then refused before dispatch on every
endpoint, including writes named in a pool's `writes`, maintainers' plain
`/mcp`, programs, `call_tool` and `call_destructive_tool`. Search and describe
list its write and unclassified tools as `callable: false`, and native listings
omit them ([refused writes](./meta-tools.md#refused-writes)). Effective
read-only is endpoint `readOnly` OR connector `readOnly` OR the pool's
`readOnly` list; connector `false` never widens an endpoint. Guides may still
name unavailable tools.

To serve a connector read-only to one pool and writable to others, list its id
in that pool's `readOnly` instead: `readOnly: ["tickets", "notes"]` keeps the
pool's other connectors writable, and the pool's `writes` may name exact
writes on a listed connector. See
[writable and read-only endpoints](./auth.md#writable-and-read-only-endpoints).

## Add or remove a connector

Connectors are code-owned: edit the deployment's `src/connecta.config.ts`.
There is no install button or runtime registration API.

To add one:

1. Choose a maintained provider, `remoteMcp()`, or `api()` using the sections
   below. Give it a unique, stable id such as `crm`; renaming an id selects
   different stored credentials and changes every tool address.
2. Put the constructed connector in `connectors`. Keep secrets in environment
   variables or the encrypted vault. Choose shared or personal auth explicitly
   for the intended audience; agents cannot see personal-auth connectors.
3. Add the id (all its tools) or exact `id.tool` addresses to the intended
   pools' `tools`. For an agent, follow
   [the agent pool layout](./auth.md#organizing-an-agents-pools): a shared
   connector goes in the lowest tier whose entire audience may use it;
   per-user connectors and Workspace connectors with a mapping `subject` go
   only in personal pools.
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
// pools: { assistant: { tools: base, members: ["agent:assistant"] } }
```

To remove `crm`:

1. While the connector still exists, disconnect its OAuth grant or delete its
   saved credential (a signed-in maintainer for shared auth; each person for
   their own personal account).
2. Remove `crm` and its exact addresses from every pool's `tools`, `writes`
   and shared tier constants, and its id from `unlisted` and
   `classification`. Omit `writes` or `unlisted` when empty. Retire a pool only
   if it is left with no connector or tool access.
3. Remove its `connectors` entry, unused imports and unused secret
   configuration. Point affected clients at a surviving authorized endpoint, or
   retire their configuration.
4. Typecheck, restart or redeploy, run doctor, and confirm discovery and calls
   no longer find it.
5. Removing configuration does not revoke a credential at the downstream
   service; revoke unused credentials there too.

## Choose a connector

- **A maintained integration:** its `@zackbart/connecta/providers/<name>`
  factory. Check the published factory declarations, auth ownership and
  supported tools.
- **Another hosted remote MCP server:** `remoteMcp()`. Check the endpoint,
  authentication, current catalog, and read/write annotations.
- **A selected HTTP API capability:** `api()`. Check input and output schemas,
  explicit read/write hints, a bounded handler, and credential handling.

All share the same registry enforcement, caller grants, result bounds and
activity paths. Connector IDs prefix canonical `<connectorId>.<toolName>`
addresses, so keep them unique and stable.

`members`, optional on every connector, narrows who sees it on every endpoint,
maintainers' plain `/mcp` included ([connector members](./auth.md#connector-members)).

`callAdmission` is optional on `remoteMcp()`, `api()`, custom connectors and
providers that expose it. Omission uses the connector's documented default,
which may be no admission; every defined value, including `false`, `null`, `0`
and `""`, is validated and a malformed one throws before serving. A queued call
whose wait reaches `queueTimeoutMs` is refused with a concurrency
`rate_limited` error rather than dispatched late.

## Name accounts of one product

When a deployment connects the same product for several accounts, declare which
account each connector reaches:

```ts
gmail("personal_gmail", { purpose: "Alice's own mail", account: { product: "Gmail", label: "Personal" }, ... });
remoteMcp("crm_east", { url, account: { product: "CRM", label: "East", address: "east@example.com" } });
```

`account` is optional on every connector.
[`googleAccount()`](./providers.md#google-account) takes `label` instead and
sets it on every product connector.

- `product` (required, at most 64 characters): connectors are accounts of one
  product only when this matches exactly.
- `label` (required, at most 64 characters): the account's short name, unique
  within its product regardless of case or Unicode form. Choose labels people
  say whole.
- `address` (optional, at most 320 characters): your statement, not proof of
  the account a grant is bound to; a reconnect or changed `accounts` rule does
  not update it. Everyone who sees the connector sees it, so leave it out when
  it must stay private.

Each value is one non-empty line without surrounding whitespace or control,
format or bidirectional characters; anything else, an unknown key or a repeated
label fails construction.

`account` is display metadata: it grants and hides nothing, and calls still go
to the connector's own address. It groups the
[inventory](./meta-tools.md#discovery-context), helps
[search](./meta-tools.md#lexical-discovery) pick an address, and lets accounts
whose guides differ only in identifying details
[share one guide](./meta-tools.md#shared-account-guides); give two accounts
different `instructions` to keep their guides separate. Each
[call result](./meta-tools.md#result-representation) names its account. There
is no default account and no `account` argument; to add an account, add its
connector.

## Maintained integrations

Import each provider from its published subpath. In the installed package,
`dist/providers/<name>/index.d.ts` describes its options, and
[Maintained provider setup](./providers.md) owns each provider's credentials,
scopes, boundaries and limits. After adding one, discover its tools with
`search_tools` and read its runtime guide with
`connecta.skill("connector:<id>")` in `execute_code`. For a vendor's hosted MCP
server, use [Hosted vendor MCP servers](#hosted-vendor-mcp-servers).

Google products use either administrator-managed domain-wide delegation or
OAuth ([Google account](./providers.md#google-account)); a request never
chooses its own account. Gmail sends and permanent deletes are destructive
writes the host approves, and Drive never permanently deletes files.

## Another remote MCP server

Declare its endpoint and auth mode. This fragment uses a server-stored
credential slot; replace the illustrative URL:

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

Credential auth defaults to an `Authorization: Bearer` header; choose framing
from the downstream MCP contract. For OAuth, static headers and request-local
tokens, see [shared and personal auth](./auth.md#shared-and-personal-auth),
[client registration](./auth.md#downstream-oauth-client-registration) and
[request-local tokens](./auth.md#request-local-downstream-bearer-tokens).
Secrets belong in deployment secret storage or the vault, never source
literals. A first-party downstream that trusts this deployment can receive
[the admitted principal](./auth.md#forwarding-the-admitted-principal), and
behind Cloudflare Access `auth: { type: "caller" }`
[forwards the person's own credential](./auth.md#forwarding-the-callers-own-credential).

Optional `fetch` sends every MCP request for the connector through a
deployment function, such as a Workers service binding:
`fetch: (input, init) => env.NOTES.fetch(input, init)`. `url` still names the
logical origin and its HTTPS, redirect and same-origin rules apply. `fetch`
receives each request once with `redirect: "manual"`, must not retry, owns each
write's single attempt, and cannot be combined with OAuth auth. See
[over a Workers service binding](./auth.md#over-a-workers-service-binding).
On Node, follow the [Node transport and proxy requirements](./deploying.md#start-on-node).

Optional top-level `headers` carry non-secret resource context, such as
`headers: { "X-MCP-Toolsets": "tickets,notes" }`, on handshake, catalog and
call requests at the exact resource URL path, never on OAuth metadata, token or
registration requests. They are not treated as secrets: arguments equal to a
value reach the downstream unchanged, and results, catalogs and errors that
echo one return it as sent. Configuration descriptions show only their names.
Never put credentials there; use `auth`. They cannot be combined with
`auth.type: "headers"` or set auth-owned, transport, session, OAuth
client-auth or credential-named headers (such as `Accept`, `Cookie`, `Host`,
`Content-*`, `Last-Event-ID`, `Mcp-*`, `X-Api-Key`).

### Classification

Runtime-discovered tools are reads exactly when
`readOnlyHint === true && destructiveHint !== true`; otherwise writes. Override
individual tools only in deployment code through `classification`:

```ts
classification: {
  crm: { list_tickets: "read", ensure_default_view: "read-repeatable", update_ticket: "write", internal_export: "hidden" },
},
```

- `"write"` requires the host's approval path.
- `"hidden"` omits a tool from search and describe and refuses guessed-name
  calls, programs included.
- `"read"` on a tool whose source declares a write (`readOnlyHint: false`,
  `destructiveHint: true` or contradictory hints) keeps it a write, never
  served read-annotated; `call_tool` refuses it and names
  `call_destructive_tool`. On a tool whose source is silent, `"read"` serves it
  as a read and asserts it is safe to repeat, because the host may resend it.
  It stays refused by `execute_read_code`.
- `"read-repeatable"` also admits source-write or unannotated tools to
  `execute_read_code`, for a tool the deployment accepts a host may resend,
  such as one that atomically creates at most one view per stable id. An error
  such a tool answers with still has an unknown outcome, but the agent may
  correct that call ([writes](./code-mode.md#writes)). Prefer
  `"read"`: if a vendor later declares a write, `"read"` fails safe and
  `"read-repeatable"` does not.

An override for a tool absent from the current catalog stays dormant with an
operator warning and applies if that name returns. Unknown static tool names
fail construction. Classification does not replace downstream scopes or caller
grants.

A call is treated as a write when either its effective class or its source
annotations say write. Connecta sends a write at most once per admitted call,
including across OAuth renewal and transport reconnects; a new program is a
new call and can apply it again. A failure after possible dispatch reports an
unknown outcome with no retry advice: reconcile before a fresh write.

### Answer bounds

Every MCP answer is bounded as it streams. The tool bound is the larger of
`results.maxStashBytes` and 8 MiB; listing pages allow the larger of that and
32 MiB; downstream Skills' `skills/list` and `resources/read` use their own
bounds. An answer resumed with `Last-Event-ID` stays under the bound of the
request it resumes. A standing stream no request owns that passes the tool
bound is closed for the rest of that connection and logged once. An HTTP error
or `202 Accepted` keeps its status and only its first 64 KiB are read. Result
retention has a separate stash budget and can decline a result the transport
accepted. A tool call answered past its bound fails as non-retryable
`connector_call_failed` naming the bound: narrow the call with filters,
fields, pagination or range. A write answered past the bound reports
`writeOutcome: "unknown"` and is never sent again. Raise
`results.maxStashBytes` to accept larger answers; memory, especially a Worker
isolate's, then bounds them.

## A hand-written HTTP capability

Define only the operations the deployment needs. Every `api()` tool needs a
nonempty description and explicit `readOnlyHint`:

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

In a handler, use `ctx.fetch` so outgoing secrets are registered for
redaction, pass the request signal, and bound any pagination or fanout. Read
declared credential slots through `ctx.credential` and never return their
values. With a static OAuth configuration, `ctx.oauth.fetch` binds the grant to
the configured API origins; `api()` refuses `oauth` and `credential` together.
[Downstream OAuth on api()](./auth.md#downstream-oauth-on-api) owns the client
setup and an example. With `forwardCaller: { kind, header, fetch?, trustedOrigin? }`,
`ctx.callerFetch` sends the admitted person's own credential without the handler
seeing it ([custom and api() connectors](./auth.md#custom-and-api-connectors)).
Text that names a Connecta route for the agent, such as "call
authorize_connector", uses `ctx.routes` (`authorize`, `read`, `write`,
`search`, `program`, `skills`), falling back to the meta-tool names when it is
unset.

Mark every side-effecting tool `readOnlyHint: false`, and declare input
constraints in `inputSchema` so a malformed write is refused before the handler
starts. A write leaves once: after a write-classified handler has run, any
failure is non-retryable with `writeOutcome: "unknown"`, whatever its code; a
raw network error or `unavailable` becomes `connector_call_failed`, and any
other `ConnectorCallError` keeps its code. Failures before the handler runs,
argument validation and missing authorization, stay ordinary refusals. A
read's failure keeps its own advice, so a network error stays a retryable
`unavailable`. In-process validation treats `undefined` properties of plain
objects (including records in arrays) as absent; the caller's arguments stay
intact and the handler receives the normalized input. `ctx.oauth.fetch` never resends a write
answered with HTTP 401, and once the handler settles, any `ctx.fetch` or
`ctx.oauth.fetch` request it starts fails unsent. Declare output schemas when
known; runtime observations cannot replace them.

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
