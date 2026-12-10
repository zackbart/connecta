# Working on this Connecta deployment

This repository is deployment configuration, not a copy of Connecta itself.

Start every operator task at
`node_modules/@zackbart/connecta/documentation/README.md#operator-tasks`,
which routes connectors, agent pools, people, shared credentials, agent
tokens, upgrades and `connecta doctor` diagnosis to their procedures.

- Edit `src/connecta.config.ts` for connectors, authentication, storage, public
  URL and optional modules (Clerk sign-in, credential vault, activity history,
  each switched on by its environment variables; README "Select optional
  modules"). `src/index.ts` only starts it.
- Keep `executor: quickJsExecutor()`. `readOnly: false` lets
  `call_destructive_tool` and programs write; pools inherit it unless they set
  their own, and approval belongs to the MCP host. See the
  [endpoint and grant contract](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#writable-and-read-only-endpoints).
- Keep credentials in environment variables or an external secret store.
  Never commit `.env`, `.connecta.sqlite` (and its `-wal`/`-shm` files),
  tokens, or credential values.
- Add application logic only inside deliberate `api()` connector handlers;
  never copy or modify Connecta package internals. Prefer `api()` when the
  agent must see an exact reviewed surface; `remoteMcp()` follows the
  downstream server's evolving catalog.
- Machine clients are the `agents` in `src/connecta.config.ts`, each with one
  `cta_` token at `/agent/<pool>`; human endpoints refuse `cta_` tokens. Keep
  `accessTokens(storage)` installed even before the first token. Issue or
  rotate one with `npm run --silent rotate-token -- <agent>` through the
  [private token handoff](./README.md#agent-tokens), against the server's own
  configuration and database. `CONNECTA_TOKEN` is only for clients and doctor;
  never add a static bearer or an open startup mode. All state lives in the
  SQLite file `CONNECTA_DATABASE` names.
- Organize agent pools by connecta's agent pool layout:
  `node_modules/@zackbart/connecta/documentation/auth.md#organizing-an-agents-pools`.
  Each agent keeps one Connecta connection whose harness, never the model,
  picks the pool per turn. Never add a second Connecta connection or mount
  downstream tools directly.
- Brand the operator UI in `operatorUi({ branding })`; ask the deployment's
  owner for their brand rather than leaving the default.
- Run `npm run typecheck` after configuration changes. With the server running,
  follow [verification](./README.md#deployment-contract) before calling setup
  complete.
- `Dockerfile` and `docker-compose.yml` containerize _this_ source. Keep
  configuration in `.env` and `src/connecta.config.ts`, never in a divergent
  container entrypoint.
- Moving this deployment to a newer Connecta is its own procedure, and it is
  not a re-`init` — `connecta init` refuses to merge into an existing path on
  purpose. Bump the exact `@zackbart/connecta` pin in `package.json`, then read
  the [changelog](https://github.com/zackbart/connecta/blob/main/CHANGELOG.md)
  for every release in between — it also ships at
  `node_modules/@zackbart/connecta/CHANGELOG.md`, and releases before 0.52.0
  are in the [full history](https://github.com/zackbart/connecta/blob/v0.63.0/CHANGELOG.md). Each release opens with what
  breaks and what a deployment can ignore.

Do not add alternate entrypoints, policy layers, generated connector catalogs,
or runtime connector registration. Keep the deployment small enough to review
as configuration.
