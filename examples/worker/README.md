# connecta — Cloudflare Worker example

Agent setup guide for the Worker deployment. This README and
[local agent instructions](./AGENTS.md) own the runnable Worker steps. For
deployment choices and upgrades, use
[Deploying Connecta](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md);
for connector changes,
[Integrating services](https://github.com/zackbart/connecta/blob/main/documentation/integrating.md);
the [agent index](https://github.com/zackbart/connecta/blob/main/documentation/README.md)
routes everything else.

A deployable Worker that aggregates a hosted Notion MCP server and an in-code
HTTP API connector behind Cloudflare Access. It uses one D1 database
(`CONNECTA_DB`) for all state, the Worker Loader binding (`LOADER`, Workers
Paid plan) for code mode, and one secret, `CREDENTIAL_ENCRYPTION_KEY`, for the
credential vault, which also seals downstream OAuth grants. A real deployment
is its own repository that pins an exact `@zackbart/connecta` version and owns
only its connectors, auth policy, domain, bindings and secrets.

## Files

- `src/index.ts`: the entrypoint. It constructs Connecta once per isolate and
  passes `ctx` through to `fetch`.
- `src/connecta.config.ts`: connectors, auth, storage and optional modules, as
  `defineConfig((env) => …)`.
- `alchemy.run.ts`: the deployment: Worker, vars, secrets, D1, Worker Loader
  and both Access applications.
- `wrangler.jsonc`: local `wrangler dev` only; never used to deploy.
- `gitignore`: the copied deployment's `.gitignore`, renamed on copy because
  npm strips `.gitignore` ([Copied into its own repository](#copied-into-its-own-repository)).

Keep these compatibility flags in both `alchemy.run.ts` and `wrangler.jsonc`:

- `enable_request_signal`, so a client disconnect aborts its request and
  returns the admission permit. `admission.requests.maxDurationMs` (default
  300,000 ms) reclaims a permit workerd never signals; set it above the
  longest authorization, tool call and response delivery you serve.
- `enable_weak_ref`, so an authentication slot whose work workerd cancelled is
  eventually released
  ([authentication capacity](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#authentication-capacity-and-ingress-limiting)).
- `unhandled_rejection_after_microtask_checkpoint`, which avoids false
  unhandled-rejection reports
  ([Cloudflare flag](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#defer-unhandled-rejection-processing-to-after-microtask-checkpoint)).

## Deploy

With `cf` profiles, check `cf auth whoami --profile <deployment-profile>`
against the intended account and use that profile for every account command.

[Alchemy](https://alchemy.run) deploys the Worker, every binding, the D1
database, vars and secrets, the Worker-level Access application with Managed
OAuth and [the agent bypass](#let-agents-through-access). Each deploy
reconciles all of them, so change the stack and redeploy instead of editing
resources in the dashboard. Effect and every `@effect/*` package must match
connecta's exact pin; `npm ls effect` must show one copy. Alchemy's CLI needs
Node 24.11.1 or later.

Before the first deploy, edit `alchemy.run.ts`:

- Replace `signIn` with the deployment's Access rule, for example
  `{ email: "alice@example.com" }` or `{ emailDomain: "example.com" }`.
- Set `CONNECTA_MAINTAINERS` to the maintainers' Access user ids (`user_uuid`,
  else email), comma-separated.
- Keep `name: "connecta"` on the D1 database only if no other database in the
  account has that name: the first deploy takes over a same-named database
  without asking.

Supply `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and
`CREDENTIAL_ENCRYPTION_KEY` through an approved secret store or a private,
untracked `.env` beside `alchemy.run.ts`. The account API token needs Workers
Scripts Write, D1 Write, Access: Apps and Policies Write, and Access:
Organizations, Identity Providers, and Groups Read. Generate the encryption
key as in [UI and encrypted credentials](#ui-and-encrypted-credentials). Then,
from the folder holding `alchemy.run.ts`:

```sh
npx alchemy deploy --stage production
```

In the source checkout, run the same commands as `pnpm exec alchemy …`. Pass
the same `--stage` to every `deploy`, `plan` and `destroy`; another stage does
not own the deployment's resources. `npx alchemy plan --stage production`
(source checkout: `pnpm exec alchemy plan --stage production`) previews
changes. Updates use the same deploy command, and the Worker keeps its
script tag, so Access keeps covering it.

The hosted Notion connector uses shared OAuth: after deploying, a maintainer
connects one Notion account in the operator UI and every caller acts as it.
Set `authScope: "personal"` for each Access user to connect their own.

`PUBLIC_URL` is `Cloudflare.Worker.URL`: the first custom domain, else the
`workers.dev` URL. A custom domain (`domain: "connecta.example.com"`) has not
been verified with connecta: before agents use it, run every check in
[Verify after deploying](#verify-after-deploying) against it, and confirm
`/agent/ci` on the `workers.dev` hostname now gets Access's refusal.

### Secrets and state

- **Declare every secret in `alchemy.run.ts`.** Each deploy replaces the
  Worker's whole binding set, so a secret set another way, such as
  `cf workers secrets put`, is deleted by the next deploy.
- **Never commit `.alchemy/` or `.env`.** `.alchemy/state/` holds the plaintext
  value of every secret, `CREDENTIAL_ENCRYPTION_KEY` included: protect and back
  it up like the secrets. Keep Alchemy's run logs under `~/.alchemy/logs/` off
  shared machines.
- Local state belongs to one machine. To deploy from CI or several machines,
  replace `Alchemy.localState()` with `Cloudflare.state()`, an account-level
  state-store Worker encrypted with a key in the account's Secrets Store;
  retain both, because deleting them loses Alchemy's record of what it owns.
  This has not been verified with connecta: try a throwaway account first and
  run [Verify after deploying](#verify-after-deploying).

### Destroying and recovering

The D1 database is declared with `Alchemy.RemovalPolicy.retain()`:
`npx alchemy destroy --stage production` (source checkout:
`pnpm exec alchemy destroy --stage production`) deletes the Worker and both Access
applications but only forgets the database, and the next deploy adopts it by
name with its data. Delete a retained database deliberately, after a backup,
with `cf d1 delete --profile <deployment-profile> <database-id>`. Keep the
policy on any R2 bucket you add.

If local state is lost, the next deploy adopts the database and Worker but
cannot find the Access applications. Set `applicationId` on each
`Cloudflare.Access.Application` to its existing id
(`cf zero-trust access applications list --profile <deployment-profile>`) and
deploy, which keeps its AUD; then remove both `applicationId` values and deploy
again.

### Verify after deploying

Access changes take time to settle. Repeat until the checks agree for several
consecutive rounds:

- `/mcp` and `/` without credentials get Access's refusal: with Managed OAuth,
  a 401 whose `WWW-Authenticate` names `realm="OAuth"` and whose body is
  `{"error":"invalid_token",…}`.
- `/agent/ci` without credentials reaches connecta: a 401 with bare
  `WWW-Authenticate: Bearer` and body `{"error":{"code":"host_auth_required",…}}`.
- With Access service-token headers, `/health` returns 200 and `/ui/api/config`
  returns 403 `Cloudflare Access human identity required`, proving the Worker
  received `ctx.access`; a 401 means it did not.
- The Worker has no Cron Triggers: the dashboard lists none and
  `GET /accounts/{account_id}/workers/scripts/connecta/schedules` returns an
  empty `schedules` list. A leftover trigger fails every tick with
  `Handler does not export a scheduled() function`, which doctor cannot see.

The service-token checks and doctor need a service token the Worker-level
application admits. Create it with
`cf zero-trust access service-tokens create --profile <deployment-profile> --name connecta-doctor`,
capture the one-time response privately straight into the deployment secret
store, and keep it out of logs and the repository. Add only its resource ID to
`ConnectaAccess` as a second policy, as the comment in `alchemy.run.ts` shows;
connecta still refuses that service identity on every MCP and operator route.
Then sign in as a maintainer, issue the `ci` token, and run
[`connecta doctor`](#client-authentication-and-activity).

### Local development

`wrangler.jsonc` exists only for `wrangler dev`, with local D1 and no
Cloudflare login. Its `access.dev` block (Wrangler 4.123.0 or later) gives
every local request a simulated operator identity; remove it to test the
missing-Access refusal. Keep its `PUBLIC_URL` at `http://localhost:8787` so
local requests reach Access admission and the UI instead of redirecting to
HTTPS. Keep its vars, flags and bindings in step with
`alchemy.run.ts`, and never deploy with it: Alchemy would replace a
Wrangler-deployed Worker on its next deploy. `alchemy dev` supplies no
`ctx.access`, so human routes return 401 there.

### Cloudflare Access

`ConnectaAccess` in `alchemy.run.ts` is attached to the Worker itself through
its `access` property (Alchemy adds the `worker` and `preview_worker`
destinations). Only that attachment supplies `ctx.access`; a hostname
application does not. Its `signIn` policy decides who may sign in. **Managed
OAuth** is enabled with Dynamic Client Registration, and its **Allowed redirect
URIs** must include these three, which are application settings, not an Access
Allow policy:

```text
https://claude.ai/api/mcp/auth_callback
https://chatgpt.com/connector_platform_oauth_redirect
https://chatgpt.com/connector/oauth/*
```

In the stack they are `oauthConfiguration.dynamicClientRegistration.allowedUris`;
in the Access API:

```json
{
  "oauth_configuration": {
    "enabled": true,
    "dynamic_client_registration": {
      "enabled": true,
      "allowed_uris": [
        "https://claude.ai/api/mcp/auth_callback",
        "https://chatgpt.com/connector_platform_oauth_redirect",
        "https://chatgpt.com/connector/oauth/*"
      ]
    }
  }
}
```

An empty list lets discovery work but makes registration fail. For a new
client callback, add its exact URI from the registration attempt, never a
whole origin. A cron job or CI client is an agent, not an Access identity: see
[Machine tokens](#machine-tokens).

Cloudflare can omit `ctx.access` on a fresh isolate's first request, which
returns a retryable 503 (or 401 with no forwarded assertion). Configure
`cloudflareAccessAuth({ assertion: { teamDomain, audience } })` with the team
domain and `ConnectaAccess`'s AUD tag so connecta verifies the forwarded
assertion instead
([verify the assertion](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#verify-the-assertion-when-access-context-is-missing)).
Cloudflare's [Worker Access guide](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
and [Managed OAuth guide](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
own the vendor side.

### Let agents through Access

`ConnectaAgents` in `alchemy.run.ts` declares the primary-host agent bypass.
For more agent hosts, add public `<host>/agent/*` destinations to it and
redeploy the same stage. Keep its single Everyone Bypass policy and path
boundary. Verify every host in use; after a primary-only custom-domain move,
verify the old host stays protected. See
[Agent endpoints behind Cloudflare Access](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md#agent-endpoints-behind-cloudflare-access),
and repeat [Verify after deploying](#verify-after-deploying) after Access
changes.

### Moving a Wrangler-deployed Worker to Alchemy

Take an existing Wrangler deployment over once, in a quiet period, so the
Worker keeps its script tag and the Access applications keep their AUD and
client registrations. Back up D1 with a D1 export first.

1. Set `name` on the Worker and the D1 database to their existing names; the
   database is adopted by name.
2. Wrap the Worker in `.pipe(Alchemy.AdoptPolicy.adopt(true))` to take over a
   Worker without Alchemy's ownership tags.
3. Set `applicationId` on `ConnectaAccess` and `ConnectaAgents` to the existing
   Worker-level and `/agent/*` application ids
   (`cf zero-trust access applications list --profile <deployment-profile>`).
4. Declare every existing secret and var in `env` with the same values; the
   first deploy deletes any binding the stack does not declare.
5. Delete any Cron Trigger the Worker still has in its dashboard settings, and
   confirm it is gone: Alchemy never removes one it did not create.
6. Run `npx alchemy plan --stage production` (source checkout:
   `pnpm exec alchemy plan --stage production`), compare it with the live
   resources, deploy, and repeat [Verify after deploying](#verify-after-deploying).
7. Remove the `adopt(true)` pipe and both `applicationId` values.

Taking over an untagged Worker was checked against Alchemy's source only; D1
and Access adoption were verified on throwaway deployments.

### Copied into its own repository

Inside the connecta repository, the root `pnpm install` provides every
dependency and `pnpm exec alchemy` works from `examples/worker`. A separate
deployment starts from the published package. Rename `gitignore` before the
first `git add`, or `.alchemy/` state with plaintext secrets, `.env` and
`.dev.vars` get committed:

```sh
npm pack @zackbart/connecta@<version>
mkdir connecta-worker
tar -xzf zackbart-connecta-<version>.tgz -C connecta-worker --strip-components=3 package/examples/worker
rm zackbart-connecta-<version>.tgz
cd connecta-worker
mv gitignore .gitignore
git init
```

The `.gitignore` excludes `.alchemy/`, `.env*`, `.dev.vars*`, `.wrangler/` and
`node_modules/`; add any other local secret file. Then install Connecta, the
`@cloudflare/codemode` optional peer (its supported range is connecta's
`peerDependencies`) and the deployment tooling:

```sh
npm install --save-exact @zackbart/connecta@<version>
npm install @cloudflare/codemode
npm install --save-dev --save-exact alchemy@2.0.0-beta.87 @alchemy.run/cloudflare@2.0.0-beta.87 effect@4.1.7 @effect/platform-node@4.1.7 @effect/sql-d1@4.1.7
npm install --save-dev wrangler @cloudflare/workers-types typescript @types/node
npm ls effect   # one resolved copy
```

The tooling runs on the operator's machine with the account API token and is
not bundled into the Worker; Connecta's release audit does not cover it. Run
`npm audit` in the deployment and review it, run Alchemy and Wrangler only on a
trusted machine, keep `alchemy dev` and `wrangler dev` bound to localhost, and
give the API token only the four permissions in [Deploy](#deploy) and a short
expiry.

This `tsconfig.json` lets `npx tsc --noEmit` check the source and the stack:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "Bundler",
    "lib": ["ES2022"],
    "types": ["@cloudflare/workers-types", "node"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts", "alchemy.run.ts"]
}
```

The Worker uses `cloudflareAccessAuth()` and no Clerk; Docker deployments keep
the Clerk path in the Node template. List the maintainers in
`CONNECTA_MAINTAINERS`, deploy, and point a maintainer's MCP client at
`<PUBLIC_URL>/mcp`. Every other person uses the same URL, which serves the one
pool listing them; agents use `<PUBLIC_URL>/agent/<pool>`. The operator UI at
`<PUBLIC_URL>/` shows endpoints and client setup commands (with no token), each
connector's Connection tab (`/connectors/<id>`) holds its authentication
controls, and the Tokens page lists one slot per declared agent for signed-in
maintainers.

## Select optional modules

`cloudflareAccessAuth()` reads trusted identity after Access admits the
request. Keep users, groups and admission in Access, and visibility and
management in `src/connecta.config.ts`: `maintainers` use plain `/mcp` and the
operator pages and alone administer shared credentials, OAuth grants, agent
tokens and activity; a person belongs to at most one pool, also at `/mcp`;
agents use `/agent/<pool>`. A pool member connects their own account only on
`authScope: "personal"` connectors in their pool. Access service headers alone
never grant MCP access. See
[inbound identity](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#principals-visibility-and-operators).

### Machine tokens

Machine clients are the `agents` in `src/connecta.config.ts` (`ci` here), each
with one `cta_` token held by `accessTokens(storage)` in `CONNECTA_DB`. An agent
with no issued token admits nothing. A maintainer opens `<PUBLIC_URL>/`,
selects Tokens and issues the token; save the secret privately, because it is
returned once. Rotating replaces it immediately, and removing a name from
`agents` stops its token on the next request. An agent never has personal
connectors or operator authority.

An agent connects to `<PUBLIC_URL>/agent/<pool>` for a pool that lists it with
one header:

```text
Authorization: Bearer <stored-cta-token>
```

[The agent bypass](#let-agents-through-access) lets it past the edge, and
connecta verifies the bearer against D1, ignoring any Access context. `/mcp`
refuses the token.

Trusted provisioning code that holds this deployment's D1 binding can issue a
token through the published API:

```ts
import { AccessTokenManager } from "@zackbart/connecta/auth/access-tokens";
import { d1Storage } from "@zackbart/connecta/d1";

const manager = new AccessTokenManager(d1Storage(env.CONNECTA_DB), { agents: ["ci"] });
const { token } = await manager.rotate("ci", "trusted-provisioning");
// Deliver token once to the client's secret store, outside logs and source control.
```

Never expose this as a public route or rotate a token at startup. Tokens issued
before agents existed stop admitting until trusted tooling binds each once
with `manager.adopt(tokenId, "ci")`, which keeps its secret; human-bound tokens
cannot be adopted.

### UI and encrypted credentials

The example sets `ui: operatorUi()` from `@zackbart/connecta/ui`; omit it to
serve no UI routes (OAuth callbacks still work). Brand it with
`operatorUi({ branding })`, including `branding.theme` (`accent`, `radius`,
`fontFamily`, `monoFamily`, `colorScheme`); an invalid value falls back to the
default with a startup warning.

The vault is
`vault: encryptedCredentialVault(storage, env.CREDENTIAL_ENCRYPTION_KEY)` from
`@zackbart/connecta/credentials`. Generate 32 cryptographically random bytes,
base64-encode them, and capture the result directly in the approved secret
store as `CREDENTIAL_ENCRYPTION_KEY`. Keep it outside D1, since it protects a
copied database, and reuse the same key and database across upgrades. Only a
deployment that uses no OAuth connector, unlike this example's Notion entry,
should run without the vault: remove the binding from `alchemy.run.ts` and its
value, and keep the old key if you may need credentials already sealed in D1.
Sealed OAuth grants need their original key, and grants saved without a vault
are plaintext
([downstream OAuth storage](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#downstream-oauth-state-at-rest)).
Credential slots are unmanageable while the vault is off. A replacement takes
effect on the next call. To exercise a slot, declare `credential` on an `api()`
connector or use a provider that declares its own.

### Client authentication and activity

Interactive MCP clients use Access Managed OAuth; the `ci` client sends its
`cta_` bearer to `/agent/ci`. Activity is optional; see
[Activity history](#activity-history-optional).

For doctor, inject `CONNECTA_TOKEN`, `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET` from an approved secret store, or use
`--dotenv <ignored-file>` with a private, Git-ignored file. Doctor reads
`/health` through Access with the service credentials, then checks `/agent/ci`
with the token alone:

```sh
npx connecta doctor --url https://connecta.example.workers.dev --pool ci
```

It reports the `DynamicWorkerExecutor` that ran. Verify the UI separately as a
human: visible connections, shared and personal auth controls, and Activity
when enabled. See
[verification and diagnosis](https://github.com/zackbart/connecta/blob/main/documentation/deploying.md#verify-and-diagnose).

## Code mode

The Dynamic Worker sandbox requires the
[Workers Paid plan](https://developers.cloudflare.com/dynamic-workers/pricing/).
The Worker Loader binding is declared in `alchemy.run.ts`, and in
`wrangler.jsonc` for local development:

```ts
LOADER: Cloudflare.WorkerLoader(),
```

`src/connecta.config.ts` uses `workerExecutor({ loader: env.LOADER })` from
`@zackbart/connecta/worker`, with `@cloudflare/codemode` installed as its
optional peer. Its admission pool is per isolate: two runs, eight queued for up
to 60 seconds, then a retryable `executor_overloaded`; pass `admission` to
change it ([code mode](https://github.com/zackbart/connecta/blob/main/documentation/code-mode.md#deploy-time-capability)).
Never add `bindings`, `modules` or `globalOutbound`: they grant guest code
ambient authority.

## Storage

All connecta state lives in the D1 database bound as `CONNECTA_DB`, through
`d1Storage` from `@zackbart/connecta/d1`, which creates its tables on first
use; there is no schema to apply. A deployment below 0.52.0 follows the
[support floor](https://github.com/zackbart/connecta/blob/main/documentation/upgrading.md#support-floor)
first. That includes every 0.28 storage shape: Workers KV, separate activity
and storage databases, or a copied `d1-storage.ts`. Convert and verify storage
on the existing Wrangler deployment as the
[0.37.1 Worker README's "Upgrading from 0.28"](https://github.com/zackbart/connecta/blob/v0.37.1/examples/worker/README.md#upgrading-from-028)
describes, removing any `pruneActivity` cron and its Cron Trigger in the same
change, before [moving to Alchemy](#moving-a-wrangler-deployed-worker-to-alchemy).
Never copy stale KV into a live database.

## Activity history (optional)

`src/connecta.config.ts` records activity only when the `CONNECTA_ACTIVITY` var
is `"on"`, because retention is the deployment's decision:

```ts
activity: env.CONNECTA_ACTIVITY === "on"
  ? activityHistory({
      store: d1ActivityStore(env.CONNECTA_DB, { retentionDays: 90 }),
      deploymentId: "production",
    })
  : undefined,
```

`activityHistory` comes from `@zackbart/connecta/activity` and
`d1ActivityStore` from `@zackbart/connecta/d1`, in the same database. Each
write prunes rows older than `retentionDays`, so no Cron Trigger is needed.
Events carry no arguments, results, generated code or raw error messages.
`logger: "silent"` suppresses diagnostics separately.
