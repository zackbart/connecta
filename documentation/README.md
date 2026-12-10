# Agent documentation

Start here when operating a deployment installed with `@zackbart/connecta`.
All operator procedures below are available in the installed package; paths in
this directory are relative to `node_modules/@zackbart/connecta/documentation/`.
For an existing endpoint, start with [Operating an endpoint](./operating.md).
For a new deployment, start with [Deploying Connecta](./deploying.md).

## Operator tasks

| Task                                               | Self-contained procedure                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Add or remove a connector                          | [Change the connector roster](./integrating.md#add-or-remove-a-connector)                                      |
| Set up a maintained provider                       | [Maintained provider setup](./providers.md)                                                                    |
| Connect one Google account to every Google product | [Google account](./providers.md#google-account)                                                                |
| Inspect maintained API sources and tools           | [API sources and tool inventory](./providers.md#api-sources-and-tool-inventory)                                |
| Organize an agent's pools and tiers                | [Organizing an agent's pools](./auth.md#organizing-an-agents-pools)                                            |
| Limit a connector to some people or agents         | [Connector members](./auth.md#connector-members)                                                               |
| Add a person (maintainer or pool member)           | [Add a person](./auth.md#add-a-person), [member page](./operator-ui.md#use-the-member-page)                    |
| Connect Google hosted MCP with a service account   | [Google tokens and shared-agent/personal-people setup](./auth.md#google-service-account-tokens-and-hosted-mcp) |
| Connect a shared credential                        | [Connect a shared credential](./auth.md#connect-a-shared-credential)                                           |
| Read a shared credential from a secret store       | [Secret sources](./auth.md#read-a-credential-from-a-secret-source)                                             |
| Issue, rotate, or revoke an agent token            | [Manage an agent token](./auth.md#issue-rotate-or-revoke-an-agent-token)                                       |
| Upgrade between versions                           | [Upgrade an existing deployment](./deploying.md#upgrade-an-existing-deployment)                                |
| Diagnose with `connecta doctor`                    | [Verify and diagnose](./deploying.md#verify-and-diagnose)                                                      |
| Serve a team's Agent Skills from GitHub            | [GitHub skill source](./meta-tools.md#github-skill-source)                                                     |
| Connect a client with tool search                  | [Native tool surface](./meta-tools.md#native-tool-surface), [Eve agents](./meta-tools.md#eve-agents)           |
| Configure a specific MCP host                      | [Connect an MCP host](./deploying.md#connect-an-mcp-host)                                                      |
| Upgrade from removed hosted MCP presets            | [Migrate hosted MCP presets](./hosted-mcp-migration.md)                                                        |
| Replace a removed API provider (0.35)              | [Provider migration for 0.35](./provider-migration-0.35.md)                                                    |
| Upgrade pre-0.29 storage or OAuth grants           | [Retired layout migrations](./migration-retired-layouts.md), on 0.37.1 before going further                    |
| Authenticate a Vercel-hosted agent without a token | [Vercel workload credentials](./auth.md#vercel-workload-credentials)                                           |
| Size request admission and body limits             | [Request admission and body limits](./operating.md#request-admission-and-body-limits)                          |

The separate `@zackbart/connecta-eve` helper's
[package guide](https://github.com/zackbart/connecta/blob/main/packages/connecta-eve/README.md)
owns its installation, supported Node and Eve versions, and token-source setup.

## Contract reference

| Guide                                                       | Owns                                                                                                 |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [Operating an endpoint](./operating.md)                     | Call paths, results, recovery, failure records, request admission and timing traces                  |
| [Deploying Connecta](./deploying.md)                        | Deployment shapes, capabilities, host setup, verification, and upgrades                              |
| [Integrating services](./integrating.md)                    | Connector roster, `remoteMcp()`, `api()`, and custom connectors                                      |
| [Maintained providers](./providers.md)                      | Maintained provider setup and tool inventories                                                       |
| [Meta-tools](./meta-tools.md)                               | Meta and native tool surfaces, discovery, direct calls, paging, skills, and recovery                 |
| [Code mode](./code-mode.md)                                 | JavaScript guest API, executor requirements, output, retries, cancellation, limits, and writes       |
| [Auth](./auth.md)                                           | Inbound identity, maintainers, pools and members, agents, credential ownership, and downstream OAuth |
| [Operator UI](./operator-ui.md)                             | Optional UI setup, scoped configuration and live-data contract, and activity disclosure              |
| [Retired layout migrations](./migration-retired-layouts.md) | Required 0.37.1 bridge for KV, JSON state, and OAuth layout-2 grants                                 |
| [Migration to 0.33](./migration-0.33.md)                    | Upgrade actions from 0.32 options to maintainers, members, agents, agent endpoints, and pool owners  |
| [Provider migration for 0.29](./provider-migration-0.29.md) | 0.29 `surface` and wrapper mappings                                                                  |
| [Provider migration for 0.35](./provider-migration-0.35.md) | Provider upgrade actions for 0.35.0                                                                  |
| [Provider auth migration](./provider-auth-migration.md)     | 0.30 to 0.31 selector mappings                                                                       |

Each long contract starts with task routes; follow those links before reading
the whole guide.
