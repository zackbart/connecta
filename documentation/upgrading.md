# Upgrading a deployment

## Support floor

These docs support upgrades from 0.52.0 or later. A deployment below 0.52.0
first upgrades to the latest 0.52.x with the
[full changelog](https://github.com/zackbart/connecta/blob/v0.63.0/CHANGELOG.md)
and the migration guides at the v0.63.0 tag, then follows this page. Links in
those files that go through `main` no longer resolve; open the same path at the
tag. The guides:

- [Retired layout migrations](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/migration-retired-layouts.md): Node JSON
  state, Workers KV state and layout-2 OAuth grants must be converted on 0.37.1
  first. Later releases cannot read that state and treat such a grant as
  absent, so the connection must be authorized again.
- [Migration to 0.33](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/migration-0.33.md) and
  [0.34](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/migration-0.34.md): maintainers, pool members, agents and agent
  endpoints.
- [Provider auth migration](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/provider-auth-migration.md) (0.31),
  [provider migration for 0.29](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/provider-migration-0.29.md) and
  [for 0.35](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/provider-migration-0.35.md), and
  [hosted MCP presets](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/hosted-mcp-migration.md) (0.35).
- [Split mixed pools](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/pool-membership-upgrade.md) (0.39) and
  [move people to plain `/mcp`](https://github.com/zackbart/connecta/blob/v0.63.0/documentation/plain-mcp-upgrade.md) (0.52).

## Upgrade from 0.52.0 or later

1. Read `CHANGELOG.md` (it ships in the package) for every release after the
   installed version, up to and including the target. Apply what each
   release's opening paragraphs require and every entry marked
   `**Breaking:**`, in the deployment's code before it starts the new version.
   The opening paragraphs also name changes that can stop an upgrade without a
   breaking mark.
2. Bump the exact pin: `npm install --save-exact @zackbart/connecta@<version>`.
   A deployment that installs `effect` itself pins it, and
   `@effect/platform-node` and `@effect/sql-d1` wherever it installs them (an
   Alchemy Worker installs all three), to exactly the target's Effect version
   (`npm view @zackbart/connecta@<version> dependencies.effect`) in the same
   change, then confirms `npm ls effect` shows one copy. A Node deployment
   installs the target's `undici` peer at its exact version
   (`npm view @zackbart/connecta@<version> peerDependencies.undici`). A Worker
   deployment upgrades `@cloudflare/codemode` into the target's peer range
   (`npm view @zackbart/connecta@<version> peerDependencies`).
3. `connecta init` does not merge into an existing deployment. Compare the
   target's `templates/node/` or `examples/worker/` with the deployment and copy
   the changes it needs. On Node, keep the template's `listen` entrypoint and
   the [Node transport and proxy requirements](./deploying.md#start-on-node).
4. Reuse the same storage and vault key (`CREDENTIAL_ENCRYPTION_KEY` in the
   Worker example); a new store or key loses tokens, grants and vault
   credentials.
5. Typecheck, restart Node or redeploy the Worker, and run `connecta doctor` as
   in [Verify and diagnose](./deploying.md#verify-and-diagnose).

A `cta_` token issued before agents existed is refused until it is bound once
to a declared agent. On the Node template, `npm run adopt-token` lists the
tokens that can be adopted and `npm run adopt-token -- <token-id> <agent>` binds
one, keeping its secret; elsewhere, call `AccessTokenManager.adopt`. A
human-bound token cannot be adopted: issue the agent a new token. See
[Agent tokens](./auth.md#agent-tokens).

A Worker still deployed with Wrangler moves to Alchemy once; see
[the Worker example](../examples/worker/README.md#moving-a-wrangler-deployed-worker-to-alchemy).
