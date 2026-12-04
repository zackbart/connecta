# @zackbart/connecta-eve

Connect an Eve agent to a Connecta agent pool and load its endpoint instructions
once per turn. The helper runs in the Eve app; the Connecta server
runs separately. No `@zackbart/connecta` dependency is installed by this package.

Requires **Node 24+** and **Eve 1.0.2 or a later 1.x release**. Development and
consumer checks use Eve 1.7.0 exactly; the helper's suite and packed-consumer
smoke also pass on Eve 1.0.2, the lowest supported release. Helper releases share Connecta's version
and tag; choose the helper version matching your server release.

## Install and add two files

```sh
npm install @zackbart/connecta-eve eve@^1.7.0
```

The server must declare your agent, admit it to the named pool and issue its
agent token. See Connecta's [agent token setup](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#issue-rotate-or-revoke-an-agent-token).

Set the public `CONNECTA_URL` in the Eve app's environment, for example
`https://connecta.example.com`. Inject `CONNECTA_ACCESS_TOKEN` from the app's secret store or supply it through `getToken`.

Create `agent/connections/connecta.ts`:

```ts
import { connectaConnection } from "@zackbart/connecta-eve";

export default connectaConnection({ pool: "assistant" });
```

Create `agent/instructions/connecta.ts`:

```ts
import { connectaInstructions } from "@zackbart/connecta-eve";

export default connectaInstructions({ pool: "assistant" });
```

`description` is optional. Eve shows it in its catalog listing and matches its
words against every search query for every tool of the connection, so the default
is a fixed neutral line. If you set one, describe the domain in prose, such as
`"Member records, giving and event registration."`. Do not list connectors or
operations: on a three-connector meta pool, `"CRM, invoices and tickets"` made the
query `"invoices"` return every routing tool, 9.4 KB measured with six, and tells the
model nothing about the operations behind them. The instructions carry the roster.
A string such as
`"Company tools through Connecta"` tells the model nothing, so the helper warns
at startup.

Eve names a connection after its file. If yours is not `connecta.ts`, say so in
the instructions, or the model is told tool names that do not exist:

```ts
// agent/connections/workspace.ts gives the model workspace__* tools.
export default connectaInstructions({ pool: "assistant", connection: "workspace" });
```

Both factories accept `url` to override `CONNECTA_URL`. With `pool`, the URL is
`<url>/agent/<pool>`; without `pool`, supply the complete endpoint URL. Pool
names must match `[a-z0-9_-]+`. `connectaEndpoint({ url, pool })` returns the same
URL for other clients. Keep both files pointed at the same endpoint and token
source.

Auth is app-owned. The default token comes from `CONNECTA_ACCESS_TOKEN`. The
helper reads it again for each guidance or skill request, and Eve asks for it
on first use in each step and reuses it within that step. The helper reads the
app's current value again as described above. Propagate each rotation to the
running app. If the host injects environment only at startup, roll the app or
supply `getToken` backed by a store that refreshes without restarting. A `getToken`
callback can return a string or a promise of one; it overrides the environment.
No user's identity is forwarded.

`headers` adds request headers beside the bearer, such as a service token for an
edge in front of Connecta. Pass the same value to every factory. A function runs
for each request, reading the app's current values. Propagate rotations to the
running app; if its environment is injected only at startup, roll the app or
read from a store that refreshes without restarting. On guidance and skill
requests, the helper's own `Authorization` and MCP protocol headers always win.

```ts
const headers = () => ({ "X-Edge-Token": process.env.EDGE_TOKEN ?? "" });
export default connectaConnection({ pool: "assistant", headers });
```

## Choosing the pool at runtime

Pass the same selector to both factories when the pool depends on the chat.
For example, an app that sets trusted `direct` channel metadata can keep its
choice fixed for a turn:

```ts
import type { DynamicContext } from "eve/connections";

export const selectPool = (ctx: DynamicContext) =>
  ctx.memo(["connecta-pool", ctx.turn?.id ?? null], () =>
    ctx.channel.metadata.direct === true && ctx.session.auth.current?.principalId === "alice"
      ? "notes_alice"
      : "assistant",
  );
```

Use `pool: selectPool` in both `connectaConnection` and `connectaInstructions`.
Eve evaluates the dynamic connection before every model call; the selected
pool is its `instanceKey`, so a parked call cannot replay against a changed
pool. A string still creates the same static connection.

Both factories call the selector independently. The helper never memoizes its
result. Memoize selector I/O with `ctx.memo` for your policy's lifetime so the
connection and instructions agree and repeated evaluations avoid repeated
lookups. Eve scopes memos per definition, so the two factories each perform
their first lookup. A turn key fixes each choice for that turn; omit the memo
to choose again at every evaluation. Ensure both lookups use consistent
app-owned policy data.

Each selected name must match `[a-z0-9_-]+`. A throwing selector or an invalid
name fails the turn, even when guidance is cached. Handle lookup failures in
your selector if it should fall back to a least-privileged pool.

## Gating guidance and connections

Pass `when(ctx)` to load guidance only for eligible callers or turns. The helper
runs this predicate inside Eve's dynamic definition before selecting a pool,
reading a token, or using cached guidance. False or a thrown/rejected predicate
returns no guidance and performs no guidance fetch. It is evaluated before
every model call, including repeated evaluations within a turn.

```ts
export default connectaInstructions({
  pool: "assistant",
  when: (ctx) => ctx.session.auth.current?.principalId === "alice",
});
```

`connectaConnection` accepts the same predicate and returns a dynamic connection
when it is provided. False or a policy failure removes that connection for the
current evaluation. The two factories evaluate their predicates independently;
use consistent trusted policy data as with a dynamic pool selector. This policy
controls what the app offers; Connecta still enforces endpoint authorization.
No Eve dynamic-value unwrapping is required.

## Upgrading to Eve 1.7

Update the app to `eve@^1.7.0`, reinstall to refresh its lockfile, then rebuild
and test it before deploying. The helper's APIs and behavior are unchanged and
need no authoring changes. Apps going directly to 1.7 must complete the earlier world and session prerequisites before deploying it.

What carries over depends on where sessions are stored. In a durable Workflow
world (Vercel, Postgres, or the local world under `eve start`), sessions continue
after the upgrade, including a turn waiting for approval. Eve 1.7.0 keeps the 1.6
session checkpoint format (version 19, reading 18 and 19), the same `@workflow`
packages and no new world migration. `eve dev` is different: 1.7.0 keeps its
session inboxes and event streams in memory, not in 1.6's on-disk local world.
Local dev sessions from 1.6 cannot be resumed or read after the upgrade, and no
`eve dev` session survives a restart: a turn waiting for approval is lost with
its process. `--resume` is still accepted but recovers nothing. Review Eve's release notes for
[1.6.1](https://github.com/vercel/eve/releases/tag/eve%401.6.1) and
[1.7.0](https://github.com/vercel/eve/releases/tag/eve%401.7.0). These change
app-owned code and deployments the helper does not manage:

- **Approvals.** A call that resumes after a connection sign-in runs its approval
  policy again and asks a person when the policy now requires one, instead of
  running it unapproved. An approved call that has not started survives a step
  retry and runs without asking again. An approval answer's `clientContext` no
  longer schedules extra model steps (1.7.0). The helper's connection uses
  app-scoped tokens and never starts a sign-in, so `gateWrites` asks exactly as
  before; other connections in the app may now ask where they did not. On a
  connection whose sign-in callback is single-use, a call can ask for sign-in,
  then approval, then sign-in again: the first callback is spent before the
  approval pauses the turn. The app's UI should expect that second sign-in.
- **Dynamic definitions.** Eve evaluates them again after compacting in the middle
  of a turn, and drops their cached results when the turn settles, so a selector
  or predicate runs more often. Memoize lookups with `ctx.memo`, as above. A
  definition that throws after a compaction fails the turn (1.7.0). Independent
  dynamic instructions, context and announcements evaluate concurrently, so one
  must not depend on another's side effects (1.6.1).
- **MCP connections.** Discovery follows `tools/list` pagination up to 100 pages
  and fails on a repeated cursor, so a server that paginates now exposes every
  page to `eve__search`. Parallel calls that share one interactive sign-in reuse
  it (1.7.0). Connecta answers in one page.
- **Channel auth.** `httpBasic()` refuses every request, and logs once, when its
  username or password is unset, empty or whitespace; `verifyHttpBasic()` returns
  `{ ok: false }` (1.7.0). Set both in every environment before deploying.
- **Model errors.** On a per-user model, a provider `4xx` other than `401` fails
  the turn with `MODEL_CALL_FAILED` and the provider's message, not
  `MODEL_AUTHORIZATION_FAILED`. OpenAI `invalid_prompt` and Azure OpenAI
  `content_filter` refusals fail only their turn (1.7.0). Update code that
  matches those codes.
- **Compaction.** OpenAI Responses models, `openai/` on AI Gateway included,
  compact on OpenAI and keep its encrypted record instead of a text summary; set
  `compaction.model` or use `textCompaction()` to keep text summaries. The
  experimental `experimental.compaction` strategy is opt-in (1.7.0).
- **Sessions and builds.** `sessions.attach(id).stream()` from `eve/server` rejects
  stranded, expired and unknown sessions when following; read a predecessor with
  `follow: false`. Extension mounts that import an undeclared package subpath fail
  discovery. `installCodeTooling()` and the `eve-git` image need GitHub CLI 2.82.1
  or later (1.7.0).
- **Local development.** `eve dev` runs the agent in its own process. It binds its
  port before it can answer, and never answers a request that arrives in that
  window; `Client.health()` accepts no abort signal. A test harness should wait
  for the `[DEV] ready at <url>` line, or poll with a per-request timeout through
  `client.fetch("/eve/v1/health", { signal })` (1.7.0).

## Upgrading to Eve 1.6

Update the app to `eve@~1.6.0`, reinstall to refresh its lockfile, then rebuild
and test it before deploying. The helper's APIs and behavior are unchanged and
need no authoring changes. Review Eve's release notes for
[1.1.0](https://github.com/vercel/eve/releases/tag/eve%401.1.0) through
[1.6.0](https://github.com/vercel/eve/releases/tag/eve%401.6.0). These change
app-owned code and deployments the helper does not manage:

- **Workflow worlds.** The local world moves to one SQLite database and does not
  migrate run data, so local sessions in progress before the upgrade cannot
  resume; `eve start` refuses `WORKFLOW_QUEUE_AUTH=off` (1.1.0). With
  `@workflow/world-postgres`, run its `bootstrap` before deploying 1.2.0
  (migration 0032) and again for 1.5.0 with world-postgres 5.5.0 (migration
  0033). From 1.5.0 new runs use Workflow's default spec version, spec 10;
  set `WORKFLOW_SPEC_VERSION=8` to keep creating spec 8 runs. A deployment
  that stays on `@workflow/world-postgres` 5.1.0 through 5.4.0 keeps creating
  spec 8 runs by default.
- **One Eve version per deployment.** Vercel builds fail when the agents in one
  deployment would run different Eve versions (1.6.0). Declare `eve` once, in
  the root `package.json`. The helper only declares Eve as a peer.
- **MCP connections.** Tool calls reuse the connection that earlier steps of
  the same turn opened instead of repeating `initialize` and `tools/list`
  (1.4.0). Connecta endpoints need no change. MCP `experimental.events`
  subscription tools are replaced by `eve__subscribe` and
  `eve__subscription_stop`, found with `eve__search` (1.6.0); the helper's
  connection declares no events.
- **Steered turns.** With `turnPolicy: { mode: "steer", principal: "retain" }`,
  `ctx.session.auth.current` stays the turn's caller while another person
  steers it, and user-scoped connection tokens fail with `turn_steered`
  (1.4.0). The helper's connection uses app-scoped tokens, and a dynamic pool
  or `when` predicate that reads `ctx.session.auth.current` sees the caller, so
  a steered turn keeps the caller's pool while another person's messages drive
  it. Eve cannot see that choice. In an app that opts into `"retain"`, read
  `ctx.session.auth.steeredBy` in the selector to fall back to a
  least-privileged pool or in the `when` predicate to hide the connection. Or
  keep `gateWrites: true` and add `approval: steered()` from
  `eve/tools/approval` to the agent in `agent.ts`. Eve applies the stricter of
  the agent's and the connection's policies, so every turn still asks before a
  write, and on a steered turn only the caller can approve any tool call.
  [Approval and writes](#approval-and-writes) shows a connection-only version.
  Don't set `steered()` as the connection's own `approval`: it replaces
  `gateWrites`, and on a turn nobody steered it makes no decision, so writes
  run without asking.
- **Channel auth.** `routeAuth` honors only thrown `HttpError` instances, not
  any object with a `response` property (1.5.0).
- **CLI and sandboxes.** `eve dev --no-ui` prints `[DEV] ready at <url>`
  instead of `[DEV] server listening at <url>` (1.1.0). Eve stops a session's
  Vercel Sandbox or Docker sandbox after 5 idle minutes; `idleTimeoutMs` on the
  sandbox environment sets the window and `false` restores the provider's own
  timeout. Eve stops a custom sandbox provider's idle compute only when the
  provider implements `onSessionIdle`; without it the provider's own lifecycle
  applies (1.1.0). A test fixture
  that builds a `ChannelEventContext` by hand adds `waitUntil` (1.1.0). Local
  self-modification's subagent is renamed from `agent` to `modify` (1.6.0).

## Upgrading to Eve 1.0

Update the app to `eve@~1.0.2`, reinstall to refresh its lockfile, then rebuild
and test it before deploying. The helper's connection, dynamic pool,
instructions, skill and approval APIs use Eve's stable entry points and require
no authoring changes. Eve's
[1.0 stability policy](https://eve.dev/docs/reference/typescript-api#stability-policy)
does not cover `experimental` fields or internal modules.

From rc.10, review Eve's release notes for
[rc.11](https://github.com/vercel/eve/releases/tag/eve%401.0.0-rc.11) through
[1.0.2](https://github.com/vercel/eve/releases/tag/eve%401.0.2); the
[1.0.0 notes](https://github.com/vercel/eve/releases/tag/eve%401.0.0) collect
every candidate since 0.91. These change app-owned code and deployments the
helper does not manage:

- **MCP discovery.** A Streamable HTTP connection whose `server/discover`
  request fails before the server answers now fails instead of retrying with
  `initialize` (rc.17). Connecta answers `server/discover`, so its connections
  are unaffected; set `protocolVersionDiscovery: false` on another server that
  cannot handle it.
- **Node.js 26.** New Eve projects target Node.js 26, and Eve moves an existing
  project's `engines.node` pin to `26.x` when it updates `package.json` (rc.13).
  Eve and this helper still run on Node 24.
- **Dynamic schedules.** An `auth` callback that returns `null` now fails the
  occurrence without a retry (rc.11); throw on a failed lookup instead.
- **Web search.** Agents without `agent/tools/web_search.ts` search with Parallel
  instead of Exa on AI Gateway models (1.0.1).
- **Slack.** Approvals render as one card. For an approval with tool input,
  `renderInteractionBlocks` returns a `container` whose `child_blocks` hold the
  preview and actions (rc.12).
- **Connect.** Eve no longer declares `@vercel/connect` as an optional peer
  (1.0.1); an app that imports `@vercel/connect/eve` still installs 2.7.0 or later.

From rc.4, also review Eve's release notes for
[rc.5](https://github.com/vercel/eve/releases/tag/eve%401.0.0-rc.5) through
[rc.10](https://github.com/vercel/eve/releases/tag/eve%401.0.0-rc.10).
These change app-owned code and deployments the helper does not manage:

- **Subagent model choice.** `agentWithModel` is gone (rc.6). Replace
  `export { agentWithModel as default } from "eve/tools/agent"` with
  `export default agent({ models: { ... } })`, which lists the models a task may
  run on.
- **Workflow worlds.** New sessions claim their address atomically (rc.6). Eve
  now requires the local world, Vercel Workflow, or `@workflow/world-postgres`
  5.1.1 or later; run that package's `bootstrap` before deploying. Finish or end
  sessions owned by Eve before 0.83 first.
- **Schedules.** Agents deployed to Vercel run schedules with Vercel Schedules
  instead of Cron Jobs (rc.10). Building a `withEve` app needs Vercel CLI
  65.14.0 or later.
- **Workflow tool state.** Reading or updating a `defineState()` handle inside a
  workflow tool's `"use step"` function now throws (rc.9).

From rc.1, also review Eve's
[rc.2](https://github.com/vercel/eve/releases/tag/eve%401.0.0-rc.2),
[rc.3](https://github.com/vercel/eve/releases/tag/eve%401.0.0-rc.3) and
[rc.4](https://github.com/vercel/eve/releases/tag/eve%401.0.0-rc.4) release notes.
These change app-owned code and deployments the helper does not manage:

- **Rollback.** Session checkpoints move to version 19 (rc.3). A deployment from
  before rc.3 refuses to take over a session rc.3 or later wrote, so that session
  stays on the deployment that wrote it. New runs also use Workflow spec 9; set
  `WORKFLOW_SPEC_VERSION=8` to keep creating spec 8 runs.
- **File tools.** Every agent gets a default `edit_file` tool (rc.4) that changes
  sandbox files without `write_file`. If you disable, wrap or gate `write_file`,
  do the same for `edit_file`. Connecta's own tools are unaffected.
- **Builds.** Eve moves to a Nitro 3 release candidate and declares Rolldown
  itself (rc.3). Importing `nitro/storage`, `nitro/kv` or `nitro/database` from
  agent code now fails the build, as does an asset import that leaves the authored
  package.
- **Code extension.** `code__grep`, `code__worker` and `code__apply_patch` are gone
  (rc.3, rc.4). Follow Eve's notes if your app mounts `eve/extensions/code`.
- **Dynamic tools.** A dynamic tool no longer replaces a static tool of the same
  name (rc.3). Dynamic connections, including this helper's, still override a
  static connection of the same name.

From 0.90, also review the
[rc.1 release notes](https://github.com/vercel/eve/blob/eve%401.0.0-rc.1/packages/eve/CHANGELOG.md):
`session.clear()` now cancels running turns and tasks, and object-form connection
approvals are now preserved at runtime. RC.1 also requires `@vercel/connect`
`^2.7.0` when that optional integration is installed; older Connect releases
reject the prerelease Eve peer.

For older apps, follow Eve's [Upgrade to 1.0](https://eve.dev/docs/guides/upgrade)
guide for event consumers, saved history, extensions and client APIs.
Build and test the app before deploying it. The helper does not migrate those
app-owned surfaces.

## Upgrading from Eve 0.86

Eve 0.88.1 and later pin undici 8.12.3, so the app no longer needs its own undici
override. Remove `"eve": { "undici": "8.12.3" }` from an npm app's `overrides`, or
`"eve@0.86.0>undici": "8.12.3"` from a pnpm app's `pnpm-workspace.yaml`, then
reinstall, commit the lockfile and audit the app. The server's optional undici
6.29.1 peer is a separate dependency and keeps its exact pin.

Eve 0.87 through 0.90 also changed app code the helper does not own. Review every
intervening release in the
[Eve 0.90.0 changelog](https://raw.githubusercontent.com/vercel/eve/refs/tags/eve%400.90.0/packages/eve/CHANGELOG.md);
an app on Eve 0.84 or 0.85 must also review those releases. Notable changes:

- Builds reject connection definitions not made by Eve's own factories, and
  `defineDynamic()` values are opaque (0.87). `connectaConnection()` and
  `connectaInstructions()` already return values made by Eve's factories.
- Several client, workflow and channel APIs moved (0.87).
- Grant-bearing `vercelOidc` auth becomes `eveVercelOidc`, auth callbacks that
  returned `allowToolStubs` become `EveAuthFn`, and `/info` access is restricted
  (0.90). Identity-only `vercelOidc()` calls need no rename.

Build and test the app on the new Eve before deploying it.

## Approval and writes

The default policy is Eve's `never()`: authorized writes run unattended. Use a
[read-only pool](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#writable-and-read-only-endpoints) with no `writes` grants to refuse calls Connecta classifies as writes.
Classification can be stale or wrong, so restrict downstream permissions as an
additional boundary. For an interactive
agent, add `gateWrites: true` to the connection to request user approval before
any tool whose `readOnlyHint` is not `true`, including writable `execute_code`.
On a writable meta pool, `call_tool` and `execute_read_code` stay read-only and
unprompted; Connecta refuses calls classified as writes before dispatch, subject
to the documented classification and read-repeatable rules. Write routes reach
the gate through `execute_code` and `call_destructive_tool`.
`gateConnectaWrites` exports that policy for composition. An explicit Eve
`approval`, either a policy or an approval configuration, takes precedence over
`gateWrites`.

An agent-wide `approval` in Eve's `agent.ts` runs beside the connection's policy
and the stricter result wins. It can add a gate to Connecta tools, including under
the default `never()`, and cannot remove one that `gateWrites` set.

To add a rule to the connection alone, compose a policy that falls through to
`gateConnectaWrites`. For example, with Eve 1.4 or later, this asks the caller
for every call on a steered turn and gates writes on every other turn:

```ts
import { steered } from "eve/tools/approval";
import { connectaConnection, gateConnectaWrites } from "@zackbart/connecta-eve";

const onlySteered = steered();

export default connectaConnection({
  pool: "assistant",
  approval: async (ctx) => (await onlySteered(ctx)) ?? gateConnectaWrites(ctx),
});
```

The gate uses the host's cached annotations. Once Connecta's catalog classifies a native tool as a write, its previous read name is refused before dispatch. Vendor changes take effect when Connecta refreshes its catalog. Refresh `tools/list` and use the write's name; approval follows the host's policy. See the [catalog freshness limit](https://github.com/zackbart/connecta/blob/main/documentation/meta-tools.md#tool-presentation).

## Endpoint instructions

Eve hides MCP tools behind `eve__tool` under a `<connection>__` prefix, and
`eve__search` covers listed tools only. Connecta's text is host-neutral, so the
helper places an Eve guide before it, built from the endpoint's
[facts](https://github.com/zackbart/connecta/blob/main/documentation/meta-tools.md#endpoint-facts):

- **Meta pools:** call `eve__tool({ name: "connecta__execute_code", input })`
  directly, with a short example program. When the facts say `execute_read_code`
  is listed, every program that writes nothing goes to
  `connecta__execute_read_code` instead, even where other instructions name
  `execute_code`, and only changes go to `connecta__execute_code` or
  `connecta__call_destructive_tool`. `eve__search` sees the routing tools and
  never a downstream operation, so its empty result does not mean a capability is
  missing. Reachable connectors are listed by id. For a single known meta read,
  use `eve__tool({ name: "connecta__call_tool", input })`. For discovery, multiple operations
  or reductions, use the program route. Search with
  `async () => await connecta.search({ query: 'list invoices', safety: 'readOnly', includeSchemas: 'compact' })`;
  choose a matching callable result and use its schema or `connecta.describe`
  before calling when arguments are unknown. The helper's current sample uses
  a first search result directly; supply this guidance until it is updated.
- **Native pools:** The helper currently suggests constructing native names and
  promises an authorization link. Supply the following corrected guidance in
  your agent instructions until the helper is updated. Under a connection named `connecta`, names usually look like
  `connecta__<connector>__<tool>` for reads and `connecta__<connector>__WRITE__<tool>`
  for writes. Search for the operation and connector, scope to `connecta__`, and
  use the exact Eve tool name and input schema returned by discovery for a
  native read. Use
  `execute_code` for several, dependent or reduced calls when available. If all
  tools for a granted connector are missing, call `connecta__authorize_connector`
  with its ID unless `nextAction` already supplies a handoff. Follow the typed
  result and relay its URL and instructions; for `unavailable`, relay the reason
  without promising a link. Authorizing cannot add tools to the pool. Eve lists
  tools again on each turn, so search again after repair.
- **Older servers without facts:** only the naming rule.

On a writable meta pool,
name `execute_read_code` for questions, lookups and reports, and `execute_code`
only for programs that change something. Instructions that send every question
to `execute_code` keep the agent on the write route for work that writes
nothing. A helper older than 0.48 does not read `executeReadCode` and sends every
program to `execute_code`; install the helper matching your server.

The guide adds about 600 bytes with three connectors, and about 875 with
`execute_read_code`. Its roster takes up to 2,048 UTF-8
bytes by default: titles and account labels go first, then product headings, then
whole entries give way to a `+N more` count. Connectors whose endpoint facts share an
`account.product` are one entry that names each account's connector id, such as
`Gmail: personal_gmail, work_gmail`; a server without that field lists them separately. Set
`rosterMaxBytes` on `connectaInstructions` to change that cap; it must be a
positive integer. Connectors the pool lists in `unlisted` never appear in the
roster or the guide, so connectors only the agent's own code calls cost the
model nothing; they stay callable at the same endpoint. Connecta's own
instructions and `execute_code` inventory still name them. Names
in Connecta's text and in `nextAction` stay unprefixed, and the guide says so.
The helper warns once per endpoint when a server named `connecta` is on a
different major or minor release from the helper.

Instructions use `server/discover` (MCP 2026-07-28), falling back to legacy
`initialize` when discovery returns a response without guidance, including a
non-OK status or an unsupported-method response. Network errors and timeouts
never trigger initialize. Both JSON and SSE replies are accepted. Each request
has a five-second timeout. Successful guidance is cached for ten minutes per
endpoint in each resolver; `ttlMs` overrides that duration. Eve evaluates
instructions before every model call; the helper keeps one result per endpoint
and turn in Eve's memo, with at most one refresh for that endpoint while its
memo is retained. Switching pools selects that endpoint's guidance, never the
previous pool's. A failed refresh keeps that endpoint's last copy, or adds
nothing if none has succeeded, and waits 30 seconds before retrying it. Other
endpoints keep their own TTL and backoff. Eve retains only memo keys used by the
latest evaluation; returning to a pool can refresh again if its cache expired.
When Eve cancels an evaluation, the helper rethrows the cancellation instead of
counting it as a failure: nothing is kept for that turn and no wait starts.
Tools remain usable. Instructions do not grant access.
Set `clientName` on `connectaInstructions` to identify its requests in server
logs; the default is `connecta-eve-instructions`.

## Vercel OIDC token source

This variant requires a **Connecta 0.35.0 or later** deployment with Vercel
workload admission configured for this agent. Workload admission was added in
[#975](https://github.com/zackbart/connecta/pull/975) and is available from 0.35.0.
Earlier releases require agent tokens.
Once configured, use Vercel's token resolver in **both** files:

```ts
import { getVercelOidcToken } from "@vercel/oidc";
import { connectaConnection } from "@zackbart/connecta-eve";

export default connectaConnection({
  pool: "assistant",
  description: "Shared CRM and tickets for the assistant.",
  getToken: getVercelOidcToken,
});
```

```ts
import { getVercelOidcToken } from "@vercel/oidc";
import { connectaInstructions } from "@zackbart/connecta-eve";

export default connectaInstructions({ pool: "assistant", getToken: getVercelOidcToken });
```

Install `@vercel/oidc` in the Eve app when using this variant. The helper has no
dependency on it and never switches credential types automatically.
Use the default workload audience: Connecta refuses tokens exchanged for a
custom audience, even when Vercel signed them.

## Deferred connector guide (opt-in)

In `agent/skills/crm.ts`:

```ts
import { connectaSkill } from "@zackbart/connecta-eve";

export default connectaSkill({
  pool: "crm",
  name: "connector:crm",
  description: "Use when working with CRM person identifiers and conventions.",
  when: (ctx) => ctx.session.auth.current?.principalId === "alice",
});
```

This uses Eve 1.0's public `defineSkill` and `defineDynamic`
APIs. Eve's deferred discovery searches the description; loading adds only
instructions. It never installs tools. When this gate is part of your policy, import one shared caller predicate into
the connection, instructions and skill modules. Use the same pool selector. A false or throwing predicate skips selection,
token resolution and fetching. The public API accepts content rather than a
load callback, so fetching happens once per endpoint/guide/turn through Eve's
session memo; inclusion in model context is lazy. Failed responses omit the
skill, including network, timeout and malformed-response failures; turn
cancellation still propagates. A successful guide can be reused while the same
endpoint/guide/turn memo is retained. A new turn fetches again; failure removes
the skill rather than serving the prior turn's guide. The guide must already be visible through that endpoint's `skills` tool.

## Contributor validation

In a source checkout with dependencies installed and both packages built, run
`pnpm --filter @zackbart/connecta-eve run probe:catalog --output /absolute/path/outside/checkout`
on Node 24. This boots real Eve 1.7.0 with a packed, installed helper against
seeded local catalogs of 40, 100, 250, 500, and 1,000 downstream tools on the
meta, native, and native-plus-code surfaces. Native listings include three
Connecta tools beyond the downstream count. A 1,001-tool native catalog must
refuse listing. `--counts 40,1000` selects a smaller matrix.

The probe uses Eve's public language-model interface with a deterministic local
transport, without model credentials or paid calls. It measures construction,
cold and warm discovery, schema and result bytes, call counts, concurrent-call
isolation, bounded-result paging, and process memory. Fresh child processes
isolate each matrix cell; Eve startup is separate from turn latency. Each turn
also checks what the helper's guide claims about Eve: every model call carries the
guidance once in its system prompt, `eve__search` on a meta pool reaches only
routing tools, native fixture writes use the listed `connecta__<connector>__WRITE__<tool>` names, and
the turn lists tools. Reports retain actual Eve events and transport inputs. Token usage and model task
quality remain unmeasured; these results establish local runtime contracts,
not live Vercel workload admission or production model performance.

For a disposable workload check, use the
[contributor fixture recipe](https://github.com/zackbart/connecta/blob/main/packages/connecta-eve/scripts/workload-fixture/README.md) from a source
checkout. Its preparation command packs and installs the current core/helper,
checks local signed controls and cancellation, and creates no live resources.
Live execution requires separate owner authorization for the concrete account,
project, bounds, cost ceiling and cleanup. Keep its evidence outside the checkout.
