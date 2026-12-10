# Connecta deployment

Agent setup guide for the Node deployment and its Docker packaging. This README
and [local agent instructions](./AGENTS.md) own the runnable steps for a copied
Node deployment. For cross-platform setup and upgrades, use
[Deploying Connecta](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md);
for connector changes,
[Integrating services](https://github.com/zackbart/connecta/blob/main/documentation/integrating.md);
the [agent index](https://github.com/zackbart/connecta/blob/main/documentation/README.md)
routes everything else.

Install, issue the declared `local-machine` agent's token through the
[private token handoff](#agent-tokens), then start:

```sh
npm install
npm run --silent rotate-token -- local-machine
# Send the one-time token directly to the client secret store.
npm start
```

Keep the pinned `undici` dependency and the `listen` import from
`@zackbart/connecta/node`, and follow the
[Node transport and proxy requirements](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md#start-on-node)
when changing `src/index.ts` or configuring egress. The manifest approves only
`esbuild@0.28.2` to run its install script, which `tsx` needs; a later esbuild
needs a new review and an explicit approval of that exact version, never a
broad package-name approval.

Point an agent's MCP client at `http://localhost:8787/agent/local-machine` with
`Authorization: Bearer <returned-cta-token>`. Agents use only `/agent/<pool>`;
plain `/mcp` is for people and refuses `cta_` tokens. `CONNECTA_TOKEN` is a
client and doctor variable only and never configures server authentication.
With no issued token and no Clerk keys the server answers `/health` but
refuses every MCP request; there is no open startup or static bearer.

## Agent tokens

Machine clients are the `agents` declared in `src/connecta.config.ts`
(`local-machine` here), each with one token. From this project on a trusted
machine, `npm run --silent rotate-token -- <agent>` issues or rotates it; the
previous secret stops working on its next request. Its stdout is the raw
one-time bearer: send it directly to the client secret store through a private
session or non-logging importer, never logs or recordings. Only the hash
persists, so a lost secret needs a rotation. The script loads the server's own
configuration, so it refuses undeclared agents; if you override the database
path, use the same `CONNECTA_DATABASE` for rotation and startup:

```sh
export CONNECTA_DATABASE=/absolute/path/connecta.sqlite
npm run --silent rotate-token -- local-machine
npm start
```

`npm start`, `rotate-token`, `adopt-token` and `doctor` read `.env` from this
directory when present; a variable already in the environment wins. Running
`npx tsx`, `node` or `npx connecta doctor` without `--dotenv .env` skips it.

To stop an agent, remove it from `agents` and restart, or revoke its token
with `new AccessTokenManager(storage, { agents }).revoke(name)` against the
same storage. A signed-in maintainer can also issue, rotate and revoke from the
operator UI. Never expose these scripts as an HTTP route or run them at
startup. Tokens issued before agents existed must be bound once with
`npm run adopt-token -- <token-id> <agent>`; see
[upgrading](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#agent-tokens-and-upgrading-from-earlier-tokens).

## Run it in Docker

Same source and configuration, one long-lived service:

```sh
cp .env.example .env
# Configure any optional modules in .env
docker compose build
docker compose run --rm --no-deps connecta npm run --silent rotate-token -- local-machine
# Save the returned cta_ token privately for clients and doctor.
docker compose up -d
```

Keep `CONNECTA_DATABASE` under `/data` (default `/data/connecta.sqlite`),
including an exported value, which overrides `.env`. The rotation container
writes to the same named volume `connecta-state` as the service; an empty
volume admits no machine client. Compose publishes `PORT` (8787 by default)
and never passes `CONNECTA_TOKEN` to the server. `docker compose down` keeps
state; `down -v` wipes it. `/health` is always open, so the health probe
carries no token.

Commit the `package-lock.json` that `npm install` wrote, so every image build
takes the reproducible `npm ci` path.

## Storage

All state lives in one SQLite file, `CONNECTA_DATABASE`
(`./.connecta.sqlite` locally, `/data/connecta.sqlite` in the container),
through `@zackbart/connecta/sqlite` on Node's `node:sqlite` (Node 22.13 or
later; 22 and 23 print one experimental warning). Back up a running deployment
with SQLite's online backup API or `VACUUM INTO`. For a filesystem copy, stop
every process using the database first and keep any `-wal` with its database
file. State in the pre-SQLite JSON format must be converted first: follow the
[support floor](https://github.com/zackbart/connecta/blob/main/documentation/upgrading.md#support-floor)
before changing the pin.

## Select optional modules

Each optional module is code in `src/connecta.config.ts`, switched on by an
environment variable listed in `.env.example`; `npm run typecheck` checks every
module either way.

### Operator UI and Clerk

The template enables `ui: operatorUi()` from `@zackbart/connecta/ui` at
`http://localhost:8787/`; omit it for an API-only server (OAuth callbacks stay
in core). Agent `cta_` tokens are refused on every human route. Brand it with
`operatorUi({ branding })`: `productName`, `ownerName`, their URLs,
`description`, `pageTitle`, `favicon` and `theme` (`accent`, `radius`,
`fontFamily`, `monoFamily`, `colorScheme`). A value that fails validation falls
back to the default with a startup warning.

Managing connections needs an interactive identity. To enable Clerk:

1. Set both `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`, set `PUBLIC_URL`,
   and list maintainers' Clerk user ids in `CONNECTA_MAINTAINERS`
   (comma-separated). Startup refuses one key without the other, or Clerk
   without a maintainer.
2. Enable `aud_claim_enabled: true` in Clerk's instance OAuth application
   settings (`PATCH /v1/instance/oauth_application_settings`), then read it
   back. Enable the registration methods your hosts need (DCR or CIMD).
3. Leave `allowedOAuthClientIds` omitted or `[]` to require audience-bound
   tokens. An explicit list only admits unbound tokens from clients dedicated
   to this deployment and never overrides a mismatched audience.
4. Reconnect each host and confirm the token's `aud` matches the public `/mcp`
   URL, MCP initialization succeeds, and refresh keeps the same audience.
5. To share one Clerk instance across deployments, set
   `CLERK_ORGANIZATION_ID` to this deployment's own Organization
   ([Clerk Organizations](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#one-clerk-instance-one-organization-per-deployment)).

Maintainers use plain `/mcp` with no pool filter and alone administer shared
credentials, OAuth grants, agent tokens and activity. Add people to one pool's
`members`; a pool's `tools` and `writes` bound their access, and with
`authScope: "personal"` each member connects their own account. See
[inbound auth](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#clerk-oauth-tokens-and-operator-sessions),
the [endpoint contract](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#writable-and-read-only-endpoints)
and, for Vercel workloads,
[workload credentials](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#vercel-workload-credentials).

### Credential vault

Generate 32 cryptographically random bytes, base64-encode them, and capture
the result directly in the approved secret store as `CONNECTA_CREDENTIAL_KEY`;
`src/connecta.config.ts` then passes `encryptedCredentialVault(storage, key)`.
Keep the key outside the database and reuse it on upgrades: losing it makes
saved values unreadable. Declare a slot with `credential: { label: "API token" }`
on an `api()` connector and read it with `await ctx.credential?.get()`, or use
a provider that declares its own. Maintainers manage it on the connector's
Connection tab (`/connectors/<id>`). A saved replacement applies on the next
call.

### Activity history

Set `CONNECTA_ACTIVITY=on` to record activity with
`sqliteActivityStore(database, { retentionDays: 90 })` in the same database;
each write prunes older rows. It records no arguments, results, generated
code or raw errors. `logger: "silent"` suppresses diagnostics separately.

## Deployment contract

- Edit `src/connecta.config.ts` for connectors, auth, storage, the public URL
  and optional modules; `src/index.ts` only starts it.
- Keep `executor: quickJsExecutor()`.
- Keep secrets in environment variables or an external secret store.
- Set `PUBLIC_URL` once the deployment is reachable from another machine:
  downstream OAuth calls back to it.
- Add application code only inside deliberate `api()` connector handlers, and
  never copy Connecta package internals here.
- `AGENTS.md` is the canonical convention file; `CLAUDE.md` points to it.

Verify a change with `npm run typecheck`. With the server running and
`CONNECTA_TOKEN` injected from a secret store or a Git-ignored `.env`:

```sh
npm run doctor
```

Pass `-- --url http://localhost:9000` for another port or the public HTTPS
origin when deployed; remote URLs must use HTTPS. The shortcut selects
`local-machine`; for another pool run
`npx connecta doctor --dotenv .env --url <base-url> --pool <pool>`. Doctor reads
the bearer only from `CONNECTA_TOKEN`. The unmodified starter reports:

```text
Connecta doctor passed: 1 connector(s) reported by /health, QuickJS executed, prescribed 7-tool surface, MCP <version>, package <version>.
```

The connector count is health, not reach: verify reach with a bounded read
through the chosen pool. A read-only meta pool without write grants omits
`execute_read_code`, and a native pool reports `native tool surface`. Doctor
does not check the UI: sign in at `/`, confirm the visible connections and auth
controls, and check Activity only when enabled. See
[verification and diagnosis](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md#verify-and-diagnose).
