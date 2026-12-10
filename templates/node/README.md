# Connecta deployment

Agent setup guide for the Node deployment and its Docker packaging.
For cross-platform setup and upgrades, use [Deploying Connecta](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md).
For connector changes, use [Integrating services](https://github.com/zackbart/connecta/blob/main/documentation/integrating.md).
The [agent index](https://github.com/zackbart/connecta/blob/main/documentation/README.md) routes endpoint use and package
maintenance. This README and [local agent instructions](./AGENTS.md) own the
runnable steps for a copied Node deployment.

This is the prescribed Node deployment. It runs locally from source and as
a container. Install, issue the declared `local-machine` agent's token, then
start it. Follow the [private token handoff](#agent-tokens) when rotating:

```sh
npm install
npm run --silent rotate-token -- local-machine
# Send the one-time token directly to the client secret store.
npm start
```

Keep the template's pinned `undici` dependency and its `listen` import from
`@zackbart/connecta/node`. Follow the
[Node transport and proxy requirements](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md#start-on-node)
when changing `src/index.ts` or configuring egress.

The manifest approves only `esbuild@0.28.2` to run its install script. `tsx`
uses esbuild to run this TypeScript source, so that script is part of the
prescribed runtime path. npm 11 therefore installs without an unreviewed-script
warning, and npm 12 does not block the script. A later esbuild version needs a
new explicit review and approval; do not replace the pinned entry with a broad
package-name approval.

Point an agent's MCP client at `http://localhost:8787/agent/local-machine`, the agent
endpoint of the pool that lists `agent:local-machine`, with
`Authorization: Bearer <returned-cta-token>`. Agents use only `/agent/<pool>`:
plain `/mcp` is for people and refuses `cta_` tokens. `CONNECTA_TOKEN` is a client and
doctor variable only. Setting it never configures server authentication.

`accessTokens(storage)` is always installed. With no issued agent token and
no Clerk keys, the server can start and answer `/health`, but every MCP
request is refused. There is no open startup or configured static bearer
fallback.

## Agent tokens

Machine clients are agents, declared by name in `agents` in
`src/connecta.config.ts`; the template declares `local-machine`. Each agent
has one token. Rotation stdout is the raw one-time bearer: send it directly to
the client secret store through a private operator session or non-logging
importer. Keep it out of logs and recordings. Run `npm run --silent rotate-token -- <agent>` from this
project on a trusted machine to issue it, or to rotate it: the previous secret
stops working on its next request. `src/rotate-token.ts` loads the same
configuration the server does, so it uses the same database and refuses an
agent the configuration does not declare. If you override the database path,
use the same `CONNECTA_DATABASE` for rotation and startup:

```sh
export CONNECTA_DATABASE=/absolute/path/connecta.sqlite
npm run --silent rotate-token -- local-machine
npm start
```

`npm start`, `npm run rotate-token`, `npm run adopt-token` and `npm run doctor`
read `.env` from this directory when it exists and run unchanged without it.
A variable already set in the process environment wins over the same name in
`.env`.
Running `npx tsx src/...` or `node` directly skips `.env`, and so does
`npx connecta doctor` without `--dotenv .env`; use the npm scripts.
Compose reads `.env` for the container commands below. Keep the returned
secret in a client secret store and out of source control and logs. A
rotation cannot recover an old secret; only the hash persists. An agent has no
human principal, no personal connectors, and no interactive management
authority; deployment identity and pool rules decide its access on every
request through `identity.agent`. To stop an agent, remove its name from
`agents` and restart, or revoke its token with
`new AccessTokenManager(storage, { agents }).revoke(name)` against the same
storage. An explicitly permitted Clerk operator can also issue, rotate, and
revoke from the operator UI. Never expose these scripts as an HTTP route or
run them at startup.

### Tokens issued before agents

Tokens from earlier releases stay in storage but stop admitting until they are
bound to an agent. Declare the agent, then run `npm run adopt-token` with no
arguments to list the machine tokens that can be bound, and
`npm run adopt-token -- <token-id> <agent>` to bind one, so that machine's
existing secret keeps working. A token binds once, and only to an agent whose
token was never issued. Human-bound tokens issued from the operator UI cannot
be adopted and stay refused; issue the agent a new token instead.

## Run it in Docker

Same source, same configuration, one long-lived service. Follow the [private
token handoff](#agent-tokens) for the rotation command:

```sh
cp .env.example .env
# Configure any optional modules in .env
docker compose build
docker compose run --rm --no-deps connecta npm run --silent rotate-token -- local-machine
# Save the returned cta_ token privately for clients and doctor.
docker compose up -d
```

For Compose, keep the default `/data/connecta.sqlite` or choose another path
under `/data`. Apply the same rule to an exported `CONNECTA_DATABASE`, which
overrides `.env`.

The rotation container writes through the installed package API into the
same named volume and `CONNECTA_DATABASE` as the service. An empty volume
admits no machine client. Compose never passes `CONNECTA_TOKEN` to the server;
no environment value can substitute for a stored token.

Compose reads `.env`, publishes `PORT` (8787 by default), and keeps state on
the named volume `connecta-state`, mounted at `/data`. `docker compose down`
stops the service and keeps state; `down -v` wipes it. `/health` is always
open, so the container's health probe never carries the bearer token.

## Storage

Every piece of state lives in one SQLite file, `CONNECTA_DATABASE`
(`./.connecta.sqlite` locally, `/data/connecta.sqlite` in the container):
downstream OAuth grants, sealed vault credentials, catalogs, result paging,
access tokens and activity. `@zackbart/connecta/sqlite` uses
Node's built-in `node:sqlite` (Node 22.13 or later), creates its tables on
first use, and commits one row per write. Use SQLite's online backup API or
`VACUUM INTO` to back up a running deployment. For a filesystem backup, stop
every process that uses the database before copying it and retain any existing
`-wal` with its matching database file. Node 22 and 23 print an
experimental-feature warning for `node:sqlite` once at startup.

Upgrading from the pre-SQLite JSON state format requires importing it with
Connecta 0.37.1 before installing the release that removes migrations. The
current package has no `importStateFile` or `connecta migrate-state`; SQLite
never reads `.connecta-state.json`. Follow the installed package's
`documentation/migration-retired-layouts.md`, including opening every OAuth
grant on 0.37.1, before changing the pin.

A build with no lockfile in the context resolves the pinned Connecta version
itself, and a lockfile npm writes inside the image never reaches this project.
So commit the `package-lock.json` that the `npm install` above wrote on this
machine: from then on the build context carries it and every build takes the
reproducible `npm ci` path.

## Select optional modules

Every optional module is code in `src/connecta.config.ts`, switched by an
environment variable: set it and the module is on, leave it empty and it is
off. `.env.example` lists each one, and `npm run typecheck` checks every module
whether or not it is switched on.

The template explicitly enables `ui: operatorUi()` from
`@zackbart/connecta/ui`. Open `http://localhost:8787/` and sign in with
Clerk as a maintainer to inspect Connections and manage connections. Agent
`cta_` tokens are refused by every human route, the operator UI included. Omit that option and import for an API-only
server. OAuth callbacks remain in core even with no UI.

The page labels each tool as a read or write and each endpoint as writable or
read-only. `src/connecta.config.ts` must set `readOnly`: a read-only endpoint
marks in-scope refused writes `callable: false` in meta search and describe;
native listings omit them. A read-only pool can grant exact writes. The host
controls approval on a writable one. See the [endpoint contract](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#writable-and-read-only-endpoints). For
classified connection failures it offers a fixed repair prompt, and its
endpoint section has client setup commands for `/mcp` and any pool available
to the signed-in identity. Those commands contain no bearer token.

Branding belongs in `operatorUi({ branding })`: `productName`, `ownerName`,
their URLs, `description`, `pageTitle`, `favicon`, and `theme`. The theme is
five tokens — `accent`, `radius`, `fontFamily`, `monoFamily`, and
`colorScheme` — and every other color is mixed from them, so one accent themes
the whole page. A value that fails its gate falls back to the default, and the
startup warning names it. Pass it to `operatorUi()` in `src/connecta.config.ts`.

Connection management needs an interactive identity. A machine access token
never authorizes browser credential mutations. `@clerk/backend`
ships as a dependency of this template. To enable Clerk, set both
`CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` (one without the other refuses to
start), set `PUBLIC_URL`, and list your Clerk user id in `CONNECTA_MAINTAINERS`
(comma-separated; startup refuses Clerk without a maintainer). Maintainers and people listed in one pool both use plain `/mcp`. Pool members
receive that pool's permitted tools and Connections UI. Add people to the
pool's `members` in `src/connecta.config.ts`, and use `maintainers` for
deployment-wide administration.
Enable `aud_claim_enabled: true` in Clerk's instance OAuth application settings
(`PATCH /v1/instance/oauth_application_settings` in Clerk's Backend API), then
read the setting back. Both JWT and opaque OAuth tokens are supported.
Leave `allowedOAuthClientIds` omitted or `[]` to require bound tokens.
To share one Clerk instance across deployments, give each deployment its own
Clerk Organization and set `CLERK_ORGANIZATION_ID` to its `org_` id: only that
Organization's members sign in, and maintainers and pool members still come
from `src/connecta.config.ts`. [Clerk Organizations](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#one-clerk-instance-one-organization-per-deployment)
lists the Clerk setup and the isolation tradeoff.

Connecta's protected-resource metadata advertises the exact public `/mcp`
URL as `resource` and Clerk as the authorization server. MCP
hosts use that URL in their standard OAuth `resource` parameter. Enable the
Clerk registration methods your hosts need, including DCR or CIMD. Reconnect
after enabling audience issuance and confirm the new token's `aud` matches
the metadata URL, MCP initialization succeeds, and refresh retains the same
audience. Clerk's raw verification response exposes `aud` for opaque tokens.

An explicit `allowedOAuthClientIds` list is only a fallback for unbound tokens
from clients dedicated to this deployment. It never overrides a mismatched
audience. New DCR registrations need new entries, so prefer audience binding
for standard host onboarding. Clerk session tokens work only on operator
routes. [Inbound auth](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#clerk-oauth-tokens-and-operator-sessions)
explains configuration, verification, and fixed rejection reason codes.
Machine clients are the declared `agents`, each using a connecta-issued
`cta_` token through `accessTokens(storage)`, which `src/connecta.config.ts`
configures on the database. A signed-in maintainer issues, rotates, and
revokes them from the operator UI. Trusted local rotation above works without
Clerk and never requires opening the server.

Set who uses what in code: maintainers reach plain `/mcp` without a pool filter
and can use connectors their membership permits. The operator UI is the
deployment management view. A pool's `tools` and `writes` set an upper access
bound, subject to connector membership, identity and write policy. Maintainers
belong to no pool, and a person belongs to at most one. Agent endpoints publish
no protected-resource metadata. This starter uses a `cta_` bearer. To admit a
configured Vercel workload, follow [Vercel workload credentials](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#vercel-workload-credentials). Maintainers alone
administer shared credentials and OAuth grants, manage agent tokens, and read
activity. Use `authScope: "personal"` for a connector where each person should
connect their own downstream account: a member connects their own account on
the personal connectors in their pool.

### Credential vault

Set `CONNECTA_CREDENTIAL_KEY` to a base64 32-byte AES key and
`src/connecta.config.ts` passes `encryptedCredentialVault(storage, key)` over the
same database:

Generate 32 cryptographically random bytes, encode them as base64, and capture
the result directly in the approved secret store as `CONNECTA_CREDENTIAL_KEY`.

Keep this key outside the database. Losing it makes saved values unreadable;
upgrades must reuse it. The shipped `time` connector declares no credential
slot. Add `credential: { label: "API token" }` to an `api()` connector and read
it through `await ctx.credential?.get()`, or use a Stripe
connector with `auth: { type: "apiKey" }`, which declares its own slot. Maintainers manage the slot on that
connector's Connection tab (`/connectors/<id>`); there is no separate Credentials tab.

In 0.25.0, this vault also seals downstream OAuth tokens on their first read.
That is a one-way state migration for those tokens: rolling back to 0.24.x
requires authorizing each OAuth connector again. See the
[0.25.0 changelog](https://github.com/zackbart/connecta/blob/v0.63.0/CHANGELOG.md#0250--2026-09-23) before upgrading a
deployment with existing OAuth connections.

A saved replacement takes effect on the next call. Connecta tests credentials
only on an explicit action and otherwise fails at use. Without a vault or UI,
static credential recovery reports unavailable instead of offering a dead link.

### Activity history and diagnostics

Set `CONNECTA_ACTIVITY=on` and `src/connecta.config.ts` records activity with
`sqliteActivityStore(database, { retentionDays: 90 })` from
`@zackbart/connecta/sqlite`. The Activity tab appears for authorized readers.
Leave it empty to record no activity.

Activity shares the one database file. Each write prunes a bounded batch of
rows older than `retentionDays`, so nothing has to be scheduled; change the
number in `src/connecta.config.ts`. It records no arguments, results, generated code, or raw errors.

Diagnostics are independent. Keep the default logger or provide your own;
`logger: "silent"` suppresses diagnostic output explicitly.

The UI displays connections and current permissions. Configuration still owns
the connector set, tool definitions, and access rules. Access token management
requires a signed-in Clerk maintainer. There is no team roster or policy editor.

## Deployment contract

- Edit `src/connecta.config.ts` for connectors, auth, storage, the public URL,
  and optional modules. `src/index.ts` only starts it.
- Keep the required `executor: quickJsExecutor()` configuration; a deployment
  without an executor refuses to boot.
- Keep secrets in environment variables or an external secret store.
- Set `PUBLIC_URL` once this deployment is reachable from somewhere other than
  this machine: downstream OAuth calls back to it.
- Add application code only inside deliberate `api()` connector handlers.
- Do not copy Connecta package internals into this deployment.
- `AGENTS.md` is the canonical convention file; `CLAUDE.md` points to it.

Verify a change with `npm run typecheck`. With the server running, inject
`CONNECTA_TOKEN` from an approved secret store or use a private, Git-ignored
dotenv file; the npm shortcut reads `.env`. For the default localhost setup:

```sh
npm run doctor
```

For a custom local port use `npm run doctor -- --url http://localhost:9000`;
when HTTPS is configured pass its public origin, for example `npm run doctor --
--url https://connecta.example.com`. The shortcut always selects `local-machine`.
For another pool, run `npx connecta doctor --dotenv .env --url <base-url> --pool <pool>`
from the installed deployment. See [verification and diagnosis](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md#verify-and-diagnose).

Doctor checks health, the executor, and the exact prescribed meta-tool
model-facing surface by running a harmless sandbox program. It reads the bearer
from `CONNECTA_TOKEN`; it never accepts the secret as a command-line argument.
Remote URLs must use HTTPS.

The unmodified starter reports a line like this —
connector count, the executor, the tool count, the negotiated MCP version, and
the package version:

```text
Connecta doctor passed: 1 connector(s) reported by /health, QuickJS executed, prescribed 7-tool surface, MCP <version>, package <version>.
```

The count is deployment health, not proof of connector reach; verify reach with
a bounded read through the chosen pool. A read-only meta pool without write
grants omits `execute_read_code`. Doctor labels a native pool `native tool
surface` without a tool count.

`QuickJS` is this deployment's sandbox, reported by the deployment itself —
swap the executor and doctor names the one that actually ran the program.

Doctor verifies the MCP contract. Verify UI behavior separately: sign in at `/`,
confirm the visible connections and their permitted auth controls, and check
Activity only when you enabled a readable history store. A missing optional
feature should not leave a tab behind.

### Existing client tokens

Upgrading from v0.23 does not require rotating managed `cta_…` tokens. Import
`accessTokens` from `@zackbart/connecta/auth/access-tokens`, replace the old
`accessTokens: true` with `accessTokens: accessTokens(storage)`, and keep the
same persistent storage namespace. From 0.33 `maintainers` and pool `members`
replace `identity.connectorAccess` and every `grant`, and maintainers replace
the four `identity` management permissions; delete them and the `identity`
section, and follow the package's `documentation/migration-0.33.md`. From 0.33 a stored token admits only once it is bound to a
declared agent: follow "Tokens issued before agents" above. See the package's
`documentation/auth.md` for the migration and storage requirements.
