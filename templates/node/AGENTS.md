# Working on this Connecta deployment

This repository is deployment configuration, not a copy of Connecta itself.

Start every operator task at
`node_modules/@zackbart/connecta/documentation/README.md#operator-tasks`.
That installed index routes adding/removing connectors, organizing agent pools,
adding people, connecting shared credentials, issuing/rotating/revoking agent
tokens, upgrading, and diagnosis with `connecta doctor` to their procedures.

- Edit `src/connecta.config.ts` for connectors, authentication, storage, public
  URL, and optional modules. `src/index.ts` only starts it.
- Keep `executor: quickJsExecutor()` for the prescribed code-first
  meta-tool surface. Keep the required `readOnly` choice in the config: `false` lets
  `call_destructive_tool` and programs write and annotates `execute_code` as
  a write, with `execute_read_code` listed for read-only programs at `/mcp`. Named pools inherit it unless they set their own `readOnly`. Meta search and
  describe show in-scope refused writes as `callable: false`; native listings
  omit them. Read-only pools may grant exact writes. See the
  [endpoint and grant contract](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#writable-and-read-only-endpoints).
  Approval belongs to the MCP host. Do not configure the removed `trust` or
  `execute.approval`.
- Keep credentials in environment variables or an external secret store.
  Never commit `.env`, `.connecta.sqlite` (and its `-wal`/`-shm` files),
  tokens, or credential values.
- Add application logic only inside deliberate `api()` connector handlers.
  Do not copy or modify Connecta package internals here.
- Prefer `api()` when the agent must see an exact reviewed capability surface;
  `remoteMcp()` follows the downstream server's evolving tool catalog.
- Optional modules (Clerk sign-in, credential vault, activity history) are type-checked code in `src/connecta.config.ts`, switched on by
  their environment variables. Follow README "Select optional modules". Shared auth management
  requires a signed-in maintainer, and a pool member manages only their own
  account on a personal connector in their pool; visibility alone never grants it. Clerk supplies human identity; machine clients are the
  `agents` declared by name in `src/connecta.config.ts`, each with one `cta_` token.
  Keep `accessTokens(storage)` installed even before the first token exists.
  Follow the [private token handoff](./README.md#agent-tokens) to issue or rotate a token with `npm run --silent rotate-token -- <agent>`
  against the same configuration and database the server uses; bind a token
  from before agents once with `npm run adopt-token -- <token-id> <agent>`.
  Plain `/mcp` gives maintainers the connectors their membership permits without a pool filter.
  A pool defines the upper access bound for its members, subject to connector membership, identity and write policy; maintainers belong to no pool, and a person belongs to at
  most one, so construction throws on a maintainer in `members` or a person
  in two pools. Agents reach `/agent/<pool>` for each pool listing them in
  `members` (`npm run doctor` checks `/agent/local-machine`). Human endpoints refuse `cta_` tokens. `CONNECTA_TOKEN` is only for clients and doctor; never add a configured
  static bearer or an open startup mode.
  All state, activity included, lives in the one SQLite file `CONNECTA_DATABASE`
  names, through `@zackbart/connecta/sqlite`.
- Organize agent pools by connecta's agent pool layout:
  `node_modules/@zackbart/connecta/documentation/auth.md#organizing-an-agents-pools`
  ([online](https://github.com/zackbart/connecta/blob/main/documentation/auth.md#organizing-an-agents-pools)).
  Each agent keeps one Connecta connection whose harness, never the model,
  picks the pool per turn. Tiers are nested pools of shared connectors with
  no `owner`, each spreading the tool list below. Recommended names are
  `<agent>` for the lowest and `<agent>-<tier>` above it. Every pool lists
  only people or only `agent:` references; mixing them throws at
  construction. Tiers and `<agent>-<user>` pools list only the agent. People
  with a tier's reach get their own people-only pool (for example `team`
  beside `assistant-team`) spreading the same tool-list constant. A chat gets
  the most capable tier everyone present is cleared for, and the lowest when
  anyone present is unknown. `<agent>-<user>` (that user's highest tier plus
  their own connector ids, `owner` set to their Workspace address) is used
  only in a one-on-one with that user. Never add a second Connecta connection
  or mount downstream tools directly.
- Brand the operator UI in `operatorUi({ branding })`: product and owner names,
  description, favicon, and `theme` (`accent`, `radius`, `fontFamily`,
  `monoFamily`, `colorScheme`). Ask the deployment's owner for their brand
  rather than leaving the default. README "Select optional modules" shows the
  shape.
- Run `npm run typecheck` after configuration changes. With the server running,
  follow [verification](./README.md#deployment-contract) before calling setup complete.
- `Dockerfile` and `docker-compose.yml` containerize _this_ source; they are
  the same deployment, not a second one. Configuration belongs in `.env` and
  `src/connecta.config.ts`, never in a divergent container entrypoint.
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
