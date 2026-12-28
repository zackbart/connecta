# Operator UI

Use this guide to enable or maintain the optional operator interface. For
client tool calls use [Operating an endpoint](./operating.md); for identities,
credential ownership, and grants use [Auth](./auth.md).
[All agent routes](./README.md) are in the index.

## Task routes

- Enable the UI, vault or history: [Setup](#setup), then the platform template.
- Find what a page shows or where a route goes: [Pages](#pages).
- Find a member's endpoint or set up their client: [Use the member page](#use-the-member-page).
- Consume config, provenance, status or activity: [Operator data contract](#operator-data-contract).
- Diagnose permission refusals: [management permissions](./auth.md#management-permissions),
  [activity disclosure](#activity-disclosure).

## Setup

Set `ui: operatorUi()` using `@zackbart/connecta/ui`. Branding belongs in
`operatorUi({ branding })`; the [Node template](../templates/node/README.md#select-optional-modules)
and [Worker example](../examples/worker/README.md#select-optional-modules)
own the runnable configuration, variables, and branding shape. The UI is an
explicit optional import and stays outside the root package import graph.

Install the vault for declared credential slots and activity history for
persisted call records. Neither module grants permission to manage or read
it: [auth](./auth.md#management-permissions) does. Interactive maintainers
administer shared credentials and agent tokens, maintainers read activity, and
pool members connect their own accounts on personal connectors in their pool.
Token management issues, rotates, and revokes the tokens of agents declared in
code; it never creates, renames, or binds an agent. Agent tokens never grant
interactive credential or token management authority.

## Pages

The UI shows configuration and never edits it. Deployment code owns
connectors, grants, pools, agents and classification. The UI changes only
credentials, OAuth connections and agent tokens, through the routes below. A
failure names what to do next and never quotes a route's or downstream's text.

| Path               | Page                                                         |
| ------------------ | ------------------------------------------------------------ |
| `/`                | Overview (a member gets the member page)                     |
| `/endpoints`       | Endpoints; `#default` or `#pool:<name>` opens that row       |
| `/connectors`      | Connectors list; `?view=matrix` for the matrix               |
| `/connectors/<id>` | Connector detail; `#tools`, `#connection`, `#activity`       |
| `/activity`        | Activity, when history is listable                           |
| `/tokens`          | Tokens, when agents are declared or token management is open |
| `/settings`        | Settings                                                     |

Every page but `/` is maintainer-only. `/access` redirects to `/endpoints`,
`/tools` to `/connectors` and `/config` to `/settings`; connector hashes
`#config`, `#auth` and `#diagnostics` redirect to `#connection`, keeping
signed handoff parameters. A pool member who opens any UI path gets
[Your connections](#use-the-member-page); give members `/` as the link. The
command palette (⌘K or Ctrl+K) searches visible pages, connectors and tools.

### Overview

- **Status pill**: "N need attention" (red when a connector is failing),
  "Checking" while a connector has no verdict and nothing needs attention, "No
  attention needed" once results settled with a neutral connector, or "All
  healthy". No pill without connectors.
- **Stat tiles**: connectors (healthy of total), endpoints (read-only and
  read-write) and people and agents (a tokenless agent's mark is hollow). A
  connector without a verdict yet counts as "checking", never healthy.
- **Needs attention**: one row per connector with an actionable warning or
  error, then one per pool agent with a missing or revoked managed token and no
  Vercel OIDC credential. A row names the problem, the endpoints or agent URL it
  affects, and links to the fix: Connect, Replace key or Inspect on the
  connector's Connection tab, or Issue token on Tokens. Rows with a problem code
  offer Copy fix prompt, except caller-specific refusals. Rows stay in
  configuration order as reads settle, and a problem whose detail read failed
  keeps its row and prompt, prefixed "Details didn't load". "All clear" shows only
  when every connector has a verdict and nothing needs attention.
- **Who reaches what**: the [connection map](#connection-map).

### Connection map

Callers (people, then declared agents) to endpoints (`/mcp`, then pools) to
connectors, with each connector's read and write tool counts. Grants, endpoints
and reach come from configuration, so a connector still checking keeps its
links. An unknown catalog draws a dash, never "0 tools" (a stored row's tool
count shows over an empty bar); counts read "–" until every connector has one. Grants on a read-only endpoint, or to a connector a pool lists read-only, are dashed; an agent's
link is dotted while it has no issued token; plain `/mcp` admits no agents.
Focusing a node states its reach, such as "alice reaches 2 connectors through
Default: 6 tools, 1 write.", and opening it goes to its connector, endpoint row,
person's first endpoint or Tokens. Narrow screens get a list per endpoint.

### Endpoints

One row each for `/mcp` and every pool: path, read-only pill, copyable URL,
who can use it, connectors, tool count over a read and write bar, and a Setup
button whose drawer holds a Claude Code, Codex or JSON client snippet. No
snippet carries a token. Rows also show each pool's effective `surface`
(`meta` or `native`) and whether code is on; change those in deployment code.

- Plain `/mcp` is routed by sign-in: its row shows the deployment-wide
  maintainer view, and a people pool's row shows what its members receive at
  plain `/mcp`. An individual maintainer's catalog can be narrower. A
  connector with [`members`](./auth.md#connector-members) appears in every row
  that serves it; a personal cell counts only the people its members admit.
- Who can use it is `root.maintainers` on `/mcp` and the pool's `members`
  elsewhere. A people pool's row shows the `/mcp` URL its members use; an agent
  pool's row shows `/agent/<pool>`.
- Expanding a row lists everyone, then each connector (marked "read-only" when
  the pool's `readOnly` lists it) with its tools (writes
  amber, refused writes omitted) and what it runs as: "Shared · saved <date>", "Shared · connected
  <date>", "Shared · not configured", "Shared · set in deployment", "Shared ·
  no credential needed", "Personal · N of M connected", "Workspace · people:
  self · agents: <owner>" (or "none"), or "Everyone acts as <subject>".
- Counts intersect live tools with the pool's declared tools, live grant
  verdicts and read-only mode. While a connector's live tools are unknown the
  count reads "–", never zero.

### Connectors

One card per connector in configuration order: title and id, status, Shared or
Per person, Read-only when connector `readOnly` is set, tool count, and last
call. All, Needs attention and Healthy filter the cards; a connector without a
verdict counts in All only. A connector that is not fine adds Connect, Replace key or Inspect, opening its Connection tab.

Every view shares one verdict per connector: the server's problem code first
(a failed catalog reads "Catalog failed", never "Connected"), then a failed
detail read ("Couldn't load", with no fix prompt), then a non-ok status. While a
connector's detail read is in flight it keeps the verdict last shown on every
view; each connector changes only when its own read settles, and a new
signed-in identity starts fresh. Catalog drift is
informational: it stays on the Connection tab with its fix prompt and in
Activity, and never affects health.

List / Matrix (`?view=matrix`) switches to connectors by endpoint, `/mcp`
first. Each cell shows how much of the live catalog that endpoint grants (only
granted names still in the live catalog count)
("all", a count, a dash for none, "?" for an unknown catalog; read-only columns
and a pool's read-only connectors hatched) and opens a list of the cell's tools with read or write pills, a write
struck through where the endpoint refuses it, "not known yet" for a tool whose
catalog has not loaded, and its runs-as.

### Connector detail

The title, status, id, auth badge and read and write bar, then three tabs:

- **Tools.** Each tool by address with Read or Write and annotation badges
  (Destructive, Open world); a tool opens its schema.
- **Connection.** Authentication (mode, OAuth client mechanism, the connected
  **Account** when the connector checks accounts, who manages it, last
  verification, OAuth actions, and the credential card with masked last four,
  field states, and Replace, Test and Remove); Diagnostics (catalog age, last
  call, a fix prompt beside each problem); and Configuration (kind, provider,
  auth scope, endpoint host, usage guide, auth facts as names never values,
  result cap, call admission and transport, and any other key as a tile named
  after it).
- **Activity.** The [Activity](#activity) page for that connector.

#### Read catalog changes

Catalog refresh activity reports added, removed and changed tool counts within
its identity partition. Check live annotations and deployment classification in
the catalog when reviewing exposure.

### Settings

The configuration snapshot as tiles, "Defined in code", with no editing; an
empty section is not drawn:

- **Deployment**: name and version, Writes allowed or Read-only, connecta
  version, public URL, origins, sandbox, storage, activity store, deployment
  ID, website and `deploymentInfo` keys. "Memory · default" storage is a
  warning: on Node a restart loses it.
- **Sign-in**: each inbound auth provider in the order they are tried (an Open
  tile first when there are none), then the `/mcp` maintainers.
- **Features**: vault, activity, agent tokens and other modules, on or off.
- **Limits**: headline limits and limits set in code (marked by an accent dot)
  drawn large, the rest behind one defaults disclosure. A
  null tool timeout shows the host-call timeout it falls back to. Activity
  retention counts as set only when the store reports
  `optionSources.retentionDays` as `"config"`, as the D1 and SQLite stores do.
- **Overrides**: each classification override as tool address and verdict.
- **Other**: every unmapped snapshot key, labelled from its name and marked
  set where its value carries `source: "config"`.

### Tokens

One row per agent declared in code, including OIDC-only agents: supported
credentials (Agent token, Vercel OIDC, or both), pools, token state (Not
configured, No token, Issued or Revoked), its date, and last seen. Not
configured means the managed token module is absent, with no token controls; an
OIDC binding works
whatever the token state. Nothing here creates or renames an agent.

- Issue appears for an empty or revoked slot; Rotate and Revoke for an issued
  one, each confirmed first.
- Every mutation sends `{ "expect": "<revision>" }` with the slot revision the
  operator saw. A new secret is shown once with a copy button and "You won't
  see this token again."; closing the dialog drops it.
- 409 `slot_changed` reads "Changed since you looked. Refresh." A 503
  `outcome_unknown` or 499 `aborted` is a failure notice and is never retried.
- A sent mutation leaves its slot unresolved, controls off with "Refresh to
  continue", until a validated success. Any other outcome, a failed read, or a
  contract whose `agents[].token` disagrees with the list or drops the agent
  leaves it unresolved until a later slot-list read succeeds. Each action is
  checked again just before it is sent.
- Recovery never closes a shown secret, closes an open rotate or revoke
  question, and offers no Refresh or Retry of its own under the recovery
  banner.

### Activity

Counts for the loaded history (calls, failed, tools, catalog changes, opt-in
operations) and a strip of calls over time.

- **Filters**: search, All / Failed / Succeeded (`?outcome=failed` keeps errors
  and timeouts, `?outcome=succeeded` successes and approvals; another value
  matches exactly), and connector and source chips (`?connector=`,
  `?source=`), all in the URL, so Back and Forward restore them.
- **Rows**: grouped by recorded request id. Each shows status, time, caller,
  connector and tool address, a write tag, the failure reason, duration and
  size; opening one lists every recorded field. Catalog changes show added,
  removed and changed counts. Operation rows (Search, Describe, Result page,
  Skill read, Program, Authorize, Catalog refresh) never count as calls, failures, friction,
  tools or last calls.

### Navigation, gates and recovery

The top bar holds branding, the section links, Search, Appearance and Account
(Sign out or Change token). The mark is `branding.favicon.svg` when set,
connecta's "C" only when no product name, owner or favicon is configured.
A member's top bar has only branding and Account.

`GET /ui/api/config` is the browser's one gate: a 401 shows sign-in, the
private 404 shows "No access" with who to ask, and a 200 renders by `role`.
Maintainer reads are sent only after the contract says `maintainer`, and each
checks the role again when sent; until a role is confirmed the page shows no
navigation, only its loading or error state (a busy placeholder of the page
while an existing session is plausible). Activity and Tokens keep their own permission
gates. After a failed refresh a maintainer's page stays visible but inert
under "Couldn't load configuration" with Retry, and sends nothing
maintainer-only until the role is confirmed again; recovery closes dialogs,
drawers, popovers and the palette. A passive admission
deadline keeps the last snapshot with a stale notice but disables privileged
reads, connection writes and token actions until admission is valid again; a
single connector's result cannot restore it. A 401 or 403 refusal, an identity
change or sign-out clears the snapshot at once. A credential or OAuth write
is sent only while the contract on screen allows it; otherwise its row says
so. An answer with a different role clears everything read under the old one.

## Use the member page

With `operatorUi()` enabled, sign in at the deployment's public URL using
Clerk (Node) or Cloudflare Access (Workers). A person listed in a pool's
`members` can open the page without becoming a maintainer. The page, **Your
connections**, has no tabs; its heading shows the signed-in email when the
sign-in exposes one (Clerk's primary email), and its top bar shows branding and
an **Account** button with Sign out or Change token. It lists:

- **Your endpoints**: one card per address with a copy button and **Client
  setup**. A member sees one card for plain `/mcp`, named after the pool it
  serves them. For example, Bob, in pool `team`, copies
  `https://connecta.example.com/mcp` into an MCP client and authenticates as
  Bob.
- **Your accounts**: the personal connectors in their pool, each with a
  monogram, tool count, the connected account's address when the connector
  checks accounts, one status badge, and only the controls its
  `manage.actions` lists. A saved credential that no longer fits or does not
  work adds a short note. An OAuth connector offers Connect, Reconnect or
  Disconnect; Disconnect and Reconnect on a healthy connection ask first.
  Connectors sharing an OAuth grant appear under its owner, where the member
  manages the connection. A credential connector offers **Add credential**
  when only `save` is listed, and Replace and Clear once a value is stored;
  Test appears when `manage.actions` includes `test`. Clear asks first.
- **Shared with you**: shared connectors by name and tool count, without status.

The page never exposes maintainer pages or sends a maintainer request. It
re-reads `GET /ui/api/config` after an action and when the tab regains focus
while an authorization it started is outstanding (up to ten minutes). Each
action is checked against the current `manage` again just before it is sent,
and a refresh that drops an action closes its open confirmation or form. A
failed or timed-out refresh removes actionable state and shows the page's own
error with Retry; members never see the maintainer recovery banner.

The page reads `GET /ui/api/config`: 200 with `role: "member"` confirms
membership; 401 means sign in; a private 404 means the signed-in person has
no maintainer role or human pool membership. A `cta_` agent token gets 401
and cannot sign in to this page. Use the agent's `/agent/<pool>` endpoint
for machine access instead.

Personal OAuth can also start from the person's plain `/mcp` connection with
`authorize_connector`, finishing its signed browser link. Trusted clients that
manage personal credentials use only the actions listed in the connector's
`manage` field; the contract below gives their routes and preconditions.
Shared credentials always require a maintainer.

## Operator data contract

`GET /ui/api/config`, owned by `operatorUi()`, returns `OperatorUiContract`
(`schemaVersion: 2`) from `@zackbart/connecta/ui`. Its fields and their
meaning are the declarations in `dist/operator-ui/contract.d.ts`; this section
states the rules the types cannot carry.

### Admission and viewer

The config response is the only gate:

- a signed-out caller gets the auth provider's 401 challenge;
- a `cta_` agent token gets the machine-only 401 Bearer challenge every human
  route gives it;
- a maintainer, or a person in a pool's `members`, gets 200 with `role`
  `"maintainer"` or `"member"`;
- anyone else gets the private JSON 404 `{ "error": "not found" }`.

Every response is private, `no-store` JSON, and only GET is allowed. One shape
serves both roles; a field a role does not receive is `null` or empty, never
omitted. An open deployment's anonymous caller gets `role: "maintainer"`
without a principal: `live.activity` is `"forbidden"`, the activity and
access-token routes answer 404, every `owner` is `null`, and a connector whose
`members` omit it is absent, as from its plain `/mcp`.

`you.viewerKey` is an opaque partition for the admitted viewer, stable across
requests and isolates sharing deployment storage. It holds no identity or
email and grants nothing; the first operator read creates one random signing
key in deployment storage, and no viewer identity is stored. Every detail
response carries the key of the viewer admitted to that request. A client
applies a detail only when its key matches the one it was admitted with; on a
different key it cancels pending reads, discards everything retained and
re-admits. Until a response tagged with the new key arrives, a client cannot
know the viewer changed (a Cloudflare Access switch, for example); the server
authorizes every request as the viewer it admits.

`GET /ui/api/config?connector=<id>` narrows the contract to one connector
before any probe; pools keep their declared tools, an id outside the caller's
view is a no-store 404, and the selector never widens access.

### Live and cached reads

For a maintainer, `?live=cached`, which the browser uses for admission, runs no
downstream status or catalog probe and reads no principal-specific status or
catalog from a shared observation store: `live.connectors` is `[]`, and absence
means unobserved, never healthy or failed. Cached metadata reads have 500 ms each and five
seconds in all; a token-slot read failure still answers 503, and other optional
reads degrade conservatively. Members get their usual projection, personal
status probes included, in either mode.
Cached matrix counts use vault metadata or a stored OAuth grant observation in
each owner's partition (token presence, disconnect state and issuer binding),
without refreshing, authorizing, migrating or writing auth; an unreadable grant
or a custom connector without that capability counts as unconfirmed zero, so
zero connected people does not prove nobody connected.

Live probes run with bounded concurrency under the configured probe deadline
and release their scopes; the vault, token-slot and activity reads the view
makes share that deadline and the request's signal, so a stalled
store degrades fail-closed instead of hanging: to `save` alone for a member's
credential, `missing` or an unconnected person in a matrix cell, unavailable
activity, and 503 for token slots.

### Maintainer view

- `config` is the construction-time `describeConfig()` snapshot.
  `configSources` labels each leaf `default` or `config` by whether the option
  was present, not by equality with the default; factory descriptions carry
  relative `optionSources`. Provenance is filtered after disclosure, so hidden
  values leave no keys, and neither carries source code or credentials.
- `pools[].members[].label` comes from the activity actor-label directory, on
  interactive reads only, and is `null` without a directory (Cloudflare
  Access) or an entry.
- `agents[].token` is exactly what `GET /ui/access-tokens` lists. A failed or
  incomplete slot read answers 503 rather than drop agents.
- `agents[].lastSeenAt` admission samples need a verified credential and
  membership in the declared pool; refused credentials and pools and human
  routes record nothing. A sample stores only the agent name and time, never
  moves backward, and uses at most two atomic storage attempts within 500 ms or
  the probe deadline if shorter, inside the request. A lost sample is retried
  only by a later admission; recording never refuses admission or retries MCP
  or tool work, and works without an activity module. Reading it needs a
  maintainer and the activity read gate, even when history is unavailable.
- `live.connectors` tool names and addresses that fail the grammar read
  `<withheld>`.
- Last-call and last-seen lookups need the activity permission and read gate,
  filter by grants, restrict personal connectors to the reader, and copy only a
  timestamp and outcome. A last call reads up to 1,000 of the connector's
  newest rows by `connectorId` (one shared unfiltered 1,000-row read when the
  store ignores it). Last-seen is the later of an agent's admission sample and
  its newest row among the latest 100; while an agent with no sample is still
  missing, the search goes on, up to 1,000 rows. Each times out independently,
  keeping the other's values and reporting `unavailable`.

### Member view

A member receives only their projection: `pools` holds their one pool as plain
`/mcp`, and `connectors` lists its connectors with the tools that pool grants.
A dependent sharing a personal OAuth grant names it in `grantOwner`, and when
the pool grants only the dependent, the owner appears with no pool tools.

`manage` is derived on the server. A personal connector offers actions only to
an interactive member with a stable principal whose pool serves it, when it
admits them and manages its own auth (or the pool serves an admitted dependent
using its grant). A credential slot offers `save` when a vault is configured,
`clear` when a value is stored in the member's partition, and `test` when one
is stored in the declared shape and the connector has a test hook; an
unreadable partition offers `save` alone, so read stored-ness from `actions`.
OAuth offers `connect` and `restart` when the connector has `startAuth`,
`finishAuth` and `verifyState` and the deployment can sign the hand-off, and
`disconnect` when it has `disconnectAuth`. With `reconnectKeepsGrant: true`
(also on a maintainer's `/ui/data` row and detail when they may manage it),
Reconnect keeps the current connection working until the new sign-in is
accepted; otherwise warn that it stops working until sign-in finishes.

Neither view carries status prose, error text, credential values or suffixes,
arguments, results or code. The member view also carries no shared credential
status, catalog ages, last calls, other members, agents, owners or activity.

### Routes

`/ui/data`, `/ui/connectors/:id`, activity reads and access-token routes need
a maintainer and give anyone else the same private 404; access-token
management also needs an interactive session. The connector auth routes,
`/ui/oauth/<id>` and `/ui/credentials/<id>`, also admit a pool member, in their
own partition, for a personal connector in their pool or an admitted personal
grant owner whose grant a pooled connector uses. `/ui/oauth/<id>` gates each
verb on its hooks: connect needs `startAuth`, `finishAuth` and `verifyState`,
disconnect only `disconnectAuth`. Clearing or testing an empty partition is
409 with `problem: "credential_required"`; clear's body is
`{ "error": "no credential is stored to clear", "problem": "credential_required" }`.
A stored value that cannot be read can still be cleared, the one action
accepted beyond what `manage` lists. Public HTML shells and static assets carry
no catalog data. Empty credential declarations report `credential_required`
before any status or catalog probe.

`GET /ui/data` supplies provisional rows and permissions, and performs no
downstream probes. `GET /ui/connectors/:id` adds an optional `overlay` of
complete classified tools, registration path, catalog age and last call under
the reader's disclosure. A failed or timed-out connector releases its own scope
while siblings finish. Its status and catalog read has 8 seconds, after which
the downstream read is aborted, inside the whole row's deadline; a
`discovery.probeTimeoutMs` of 8 seconds or less is the only deadline (agent
discovery keeps the full probe deadline). When only the 8-second downstream read times out, the row can still
carry an eligible credential card so the operator can fix the slot; when the
whole row's deadline expires it carries `connector_timeout` and permissions but
no credential card, and shows **Not responding** with a fix prompt and Refresh.
A failed listing can report `catalog_failed`; other failures are
`connector_unavailable` (**Unavailable**).

A live detail read records a status observation (state, problem code, tool
count and time, nothing else) for that connector and viewer partition, so a
personal connector's observation is one person's. Recording is best effort: a
storage failure leaves the response usable. It starts only while the caller is
still waiting, and a write that has started is awaited before the request
settles, so nothing commits after the request ends. A row whose own deadline
ends it records `connector_timeout` the same way. It expires after 120 seconds
and lapses at once on a credential change, OAuth connect or disconnect, or
catalog invalidation. `?observation=stored` answers from a current observation
without probing, with `observedAgeMs`, the stored `status`, `problem` and
`toolCount`, and `tools: []` (the tools stay in the catalog cache); credential
card, drift,
permissions and authorization links are always computed fresh. Without a
current observation it reads live and records, with no `observedAgeMs`.
Nothing is refreshed after the response.

The browser reads each connector stored-first, then live, through one queue of
at most 12 detail requests per tab, below the sixteen concurrent
authentications an isolate admits before queueing; Refresh, single-connector
reads, retries and OAuth polls read live. Detail and overlay publish together,
coalesced per viewer and connector, and a config read never overwrites a
completed detail. Detail reads do not use
`admission.requests` permits, which govern `/mcp`, but share isolate CPU and
memory, D1 and downstream quotas with agent traffic: each tab adds up to twelve
concurrent downstream reads, and connectors on one vendor account share its
rate limit. Focus recovery reads only unhealthy connectors, and a failed detail
read retries only its connector, with bounded backoff (2, 2, 4 and 8 seconds,
passive attempts at least two seconds apart). A `connector_timeout` row is read again only on Refresh, a full
refresh or a mutation follow-up, except that an explicit OAuth start polls its
connector every two seconds for up to 30 seconds through `connector_timeout`
and stops once connected. Recovery never replays a mutation or starts
authorization. A mutation cancels its connector's pending reads and fences
older results at dispatch and settlement, failure included, so its follow-up
needs a read started after it settled. A single connector's result cannot
confirm identity, role, token slots or admission.

A credential connector's detail row can carry `verification: { outcome,
observedAt }` when the route reads a record for the current credential revision.
Credential drift or an unreadable record can leave it absent
(see [last verification](./auth.md#test-then-save-and-last-verification)). The
auth facts show it as **Last verified** with its time. A maintainer's testable
credential form offers **Test and save** and, after a failed test, **Save without
testing**. The member form saves without a test and offers Test when
`manage.actions` includes `test`.

A shared credential's detail row carries `credential.secretSources:
[{ id, title, scheme }]` when the deployment configures
[secret sources](./auth.md#read-a-credential-from-a-secret-source) and its
vault stores bindings; personal credentials and the member page never get it.
With it, each field of the maintainer's form has a **Value**/**Reference**
switch. **Reference** shows a source select, listing sources by title, and a
reference input whose placeholder is the source's `<scheme>:`. A bound field
opens on **Reference** filled in. A field bound to a source the deployment no
longer offers opens with no source chosen ("<source id> (not configured)") and
an empty reference, and the page refuses to save until a source is chosen or
the field switches to **Value**, so a binding never moves to another source
unasked. Fields switch independently, so a save may mix values and bindings.
The route's binding refusals (`problem: "secret_source_unknown"`,
`"secret_reference_invalid"`, `"secret_reference_not_allowed"`,
`"secret_references_unsupported"`) show the page's own sentence, and a source
that produced no value shows its `failure: "source"` message. The form is
read-only while a test or save is in flight. **Save without testing** appears
only after a `retryable` failure of Test and save, and saves the exact
candidate that test ran on. Every other answer, a standalone **Test**
included, clears it, and so does any edit or a form that no longer matches the
tested candidate when the answer lands or the button is clicked; a withdrawn
offer sends nothing.

Unreadable credential metadata uses `configured: null`, including named fields,
and renders as unavailable with a retry prompt. It does not claim that the slot
is empty.

### Caller-bound connectors

Principal-forwarding `remoteMcp()` connectors, and caller-forwarding ones
(`auth: { type: "caller" }`, which forward the operator's own inbound
credential), check status and catalog as the operator admitted on that request,
under their `accept` policy, against the real downstream. Another principal
never reuses that client. Their catalog age is `null` and observations are not
shared (no `catalogAccess`). With no admitted caller they report `per_caller`
("Authenticates as each caller; verified on use."): a neutral badge, no
attention item, no fix prompt and no downstream request. Exhaustive consumers of
`ConnectorStatus["state"]` must handle it. An admitted caller's auth refusal is
`problem: "caller_refused"`, with no secret-repair prompt. The Configuration
card shows a "Caller's sign-in" badge naming the forwarded header, never a
value. `connecta doctor --config` never treats `per_caller` as an error.

### Activity disclosure

`/ui/activity` and `/ui/api/activity` need a maintainer principal, interactive
or not, and pass the optional activity `readGate`. The direct Activity page
needs a listable store, and navigation shows Activity only when history is
`available` or `unavailable`. Interactive and machine reads share these rules:

- Connector and tool grants, and grants for the recorded pool, filter each
  event.
- Shared connector history can include other principals' events, with request
  ids, validated client name and version, package version, and actor kind, id
  and namespace. Only interactive reads add directory actor labels.
- Personal connector history is owner-only: the event needs a checked
  `principal` actor whose id and namespace match the reader's admitted
  principal. Rows without a provable owner are withheld. Private catalog
  changes need a matching owner even on shared auth.
- Activity carries no arguments, results, code or raw downstream errors. The
  last-call overlay applies the same filter and returns only time and outcome.

Calls group by recorded request id; a missing id is its own call.
Classification (the verdict after registry resolution) and result size (UTF-8
bytes of the downstream value before paging or truncation) appear only when
recorded. Catalog changes use the same paging envelope with
`kind: "catalog_drift"`, `source: "catalog_refresh"` and a `catalog_changed`
fact holding only added, removed and changed counts; the first complete catalog
is a baseline, and each later change is one event with the request's id and
typed actor when available, otherwise a fresh id and a system actor. No tool
names, descriptions or schemas enter it.

### Browser and doctor

The UI serves hashed assets under `/ui/assets/*` with immutable caching; HTML
is uncached. A pinned branding scheme, or the saved preference, applies before
the first frame, and Appearance is read-only when a scheme is pinned. A bearer
token is not remembered when browser storage fails. One
request layer sends every authenticated read and write: it attaches the
session's bearer or Clerk token (Cloudflare Access sends its cookie), refuses
requests the contract on screen does not allow, drops responses once it has
seen the identity change, and checks again at send time, so a write approved
under one identity is never sent under another it has observed. Typed secrets
and issued tokens are held only by their input or dialog and that layer, never
in page state or messages. A connection write keeps running when the operator
navigates away. The UI keeps no query cache and never replays a write. An
Access-only shell selects Access without trusted HTML context; only
authenticated API responses establish the session. Token acquisition, fetches
and response bodies share a 15-second admission deadline, and connector detail
reads, which have their own deadlines, cannot withdraw admission. The
`OperatorPage` union is exported from `@zackbart/connecta/ui`.

`connecta doctor --config` fetches this contract and prints a maintainer's
`config` as indented JSON; a member's view has none. It needs the UI module and
the doctor authentication variables, runs no diagnostic program, follows no
redirects and prints no raw HTTP failure body.

### Opt in to operation history

Set `operations: true` on the existing activity module, for example
`activity: activityHistory({ store, operations: true })`. Off by default, when
the only operation rows are one `program` row per budget-stopped run (below).
On, each admitted search, describe, result page, skill read,
`authorize_connector` call and whole program adds one event through the
detached sink (attached to `waitUntil` on Workers, not awaited in the response
path on Node), which costs a storage write and retention cleanup per operation.
Existing D1 and SQLite tables need no new columns.

Rows use `kind: "operation"` and a fixed name (`search`, `describe`, `result`,
`skill`, `program`, `authorize`, `refresh`, `link`, `download`), with `source` `execute_read_code` for a read
program and its operations, else `execute_code`. They hold duration,
outcome, a checked error code, measured page bytes, and for a program its
host-call counts (`attempted`, `admitted`, `succeeded`, `failed`) and write
counts (`succeeded`, `failed`, `unknown`). No query, caller-supplied address,
connector named in an argument, authorization link, skill name, result id,
code, arguments, results or raw error text enters a row.

A run a host-call, notice or emission-attempt budget ended always adds its one
`program` row with `errorCode: "budget_exceeded"`, even with `operations` off
and even when the result reports `write_outcome_unknown` (`writes.unknown`
counts those writes); a host-call stop records `hostCalls.attempted` above
`admitted`. Write-budget refusals are ordinary call rows. Custom
history readers must exclude operation rows from call and friction counts, and
exhaustive consumers of the activity kind union need an `"operation"` case.

Operation disclosure:

- The maintainer permission and optional `readGate` apply.
- A row's scope is every connector visible to the admitted endpoint. Every
  connector in it must be visible to both the reader and the recorded pool
  through a whole-connector grant; address-only grants disclose nothing, and a
  removed pool or connector or invalid scope withholds the row.
- Human operations are owner-only, as are scopes with personal auth,
  caller-bound auth or a dynamically discovered catalog. Owner-only rows need
  a checked recorded principal basis matching the reader's admitted principal id and
  namespace; an agent without a provable human owner has them withheld.
- Shared machine operations over static catalogs are visible to maintainers
  only when the whole scope passes, which can withhold single-connector work on
  a mixed endpoint.

### Activity actor labels

Activity label resolvers receive an optional `AbortSignal`. Pass it to user-directory
fetches and stop work when it aborts: the reader has left or the label lookup
budget has expired. Clerk label lookups follow the same lifetime and discard
late answers after cancellation.
