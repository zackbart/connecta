# Working on this Connecta Worker deployment

This repository is deployment configuration, not a copy of Connecta itself.

Start every operator task at
`node_modules/@zackbart/connecta/documentation/README.md#operator-tasks`,
which routes connectors, agent pools, people, shared credentials, agent
tokens, upgrades and `connecta doctor` diagnosis to their procedures.

- Edit `src/connecta.config.ts` for connectors, authentication, storage, public
  URL and optional modules (UI, vault and activity are explicit imports). Set
  the plain var `CONNECTA_ACTIVITY="on"` for preserved activity. `src/index.ts`
  only starts it.
- Keep `cloudflareAccessAuth()` for human identity and `accessTokens(storage)`
  always installed over the same `CONNECTA_DB` for machines. Access admits the
  request before the Worker runs; do not add JWT parsing or another identity
  gate.
- Attach Access to the Worker itself, not only its hostname: keep the Worker's
  `access` property pointing at the Worker-level application in
  `alchemy.run.ts`. Enable Managed OAuth on it, with CIMD and DCR as the
  fallback Access requires. Its **Allowed redirect URIs**
  (`oauth_configuration.dynamic_client_registration.allowed_uris`, not an
  Access Allow policy) must contain:

  ```text
  https://claude.ai/api/mcp/auth_callback
  https://chatgpt.com/connector_platform_oauth_redirect
  https://chatgpt.com/connector/oauth/*
  ```

  An empty list makes client registration fail with `redirect_uri` not allowed.
  For another client, add its exact callback from the failed registration,
  never a whole origin.

- Keep `workerExecutor({ loader: env.LOADER })` from
  `@zackbart/connecta/worker` loader-only: no bindings, modules or outbound
  access for generated code. Keep the `@cloudflare/codemode` optional peer
  installed.
- `readOnly: false` lets in-scope writes run; pools inherit it unless they set
  their own, and the MCP host decides on approval. See the
  [endpoint and grant contract](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#writable-and-read-only-endpoints).
- Deploy only with `npx alchemy deploy --stage production` from the folder
  holding `alchemy.run.ts`, passing the same `--stage` to every `plan`,
  `deploy`, and `destroy`. `wrangler.jsonc` is for `wrangler dev` only; never
  deploy with Wrangler. Change Workers, D1, Access applications, vars, and
  secrets in `alchemy.run.ts`, not in the dashboard or with other CLIs.
- Declare every secret in `alchemy.run.ts` `env` with `Config.Redacted`, its
  value supplied through the environment or an uncommitted `.env`. Each deploy
  deletes secrets set any other way. Never commit credential values, `.env`,
  `.alchemy/` (local state holds secret values in plaintext), Access
  service-token secrets, or `CREDENTIAL_ENCRYPTION_KEY`. Keep the
  `.gitignore` renamed from the example's `gitignore`; if it is missing,
  restore it before any `git add`.
- Keep `Alchemy.RemovalPolicy.retain()` on the D1 database and any R2 bucket,
  so `alchemy destroy` never deletes connecta's state.
- All state lives in the one D1 database bound as `CONNECTA_DB`, through
  `d1Storage` (and `d1ActivityStore`) from `@zackbart/connecta/d1`. Do not add
  a KV namespace, a second database, or a copied storage adapter; connecta
  creates its own tables. Pre-0.29 Workers KV state must be copied on
  Connecta 0.37.1 before upgrading past that bridge release; follow the installed
  package's `documentation/upgrading.md`. The current example
  includes no KV copy script or binding.
- Add application logic only inside deliberate `api()` connector handlers;
  never copy or modify Connecta package internals. Prefer `api()` when the
  agent must see an exact reviewed surface; `remoteMcp()` follows the
  downstream server's evolving catalog.
- Agents use `<PUBLIC_URL>/agent/<pool>` with their stored `cta_` bearer;
  `/mcp` refuses `cta_`. That needs the self-hosted Access application
  `ConnectaAgents` in `alchemy.run.ts`: one `<host>/agent/*` destination per
  agent hostname with a single Bypass policy (README "Let agents through
  Access"). Never bypass any other path. Vercel workloads can also
  authenticate ([workload credentials](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#vercel-workload-credentials)).
  Issue or rotate tokens on the operator Tokens page as a signed-in maintainer
  (README "Machine tokens"); never configure a static bearer or open startup.
  For `connecta doctor` behind Access, set `CF_ACCESS_CLIENT_ID`,
  `CF_ACCESS_CLIENT_SECRET` and `CONNECTA_TOKEN` together and pass `--pool ci`.
- Organize agent pools by connecta's agent pool layout:
  `node_modules/@zackbart/connecta/documentation/auth.md#organizing-an-agents-pools`.
  Each agent keeps one Connecta connection whose harness, never the model,
  picks the pool per turn. Never add a second Connecta connection or mount
  downstream tools directly.
- Brand the operator UI in `operatorUi({ branding })`; ask the deployment's
  owner for their brand rather than leaving the default.
- After configuration changes, typecheck: inside the connecta repository that
  is `pnpm run check:examples`; a copied deployment runs its own `npx tsc --noEmit`.
  After deployment, connect both Claude and ChatGPT to `<PUBLIC_URL>/mcp` and
  complete their browser authorization flows before calling setup complete.

Do not add alternate entrypoints, policy layers, generated connector catalogs,
or runtime connector registration. Keep the deployment small enough to review
as configuration.
