# Migration to 0.33

Apply the [general upgrade procedure](./deploying.md#upgrade-an-existing-deployment)
when moving from 0.32 to 0.33.

0.33 makes pools the access model.
Every deployment with inbound auth changes its configuration. Each removed
option fails construction with a message naming its replacement, so a
deployment that starts has no leftover option silently ignored. Work through
the sections in order, then [verify](#verify).

## Old option to new option

| 0.32                                                                                  | 0.33                                                                                                                                    |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `identity.connectorAccess`                                                            | A pool per audience, with `tools` and `members`. A guarded `{ tool, requireReadOnly: true }` grant becomes a pool with `readOnly: true` |
| Top-level `grant`                                                                     | `maintainers` for actual administrators                                                                                                 |
| Pool `grant`                                                                          | Pool `members`                                                                                                                          |
| `describeConfig().hasGrant` (root and pools)                                          | `describeConfig().maintainers` and each pool's `members`                                                                                |
| `identity.credentialAdministration`                                                   | `maintainers` (interactive)                                                                                                             |
| `identity.personalConnection`                                                         | Pool `members` for personal connectors in their pools; maintainers for their own                                                        |
| `identity.accessTokenManagement`                                                      | `maintainers` (interactive)                                                                                                             |
| `identity.activityAccess`                                                             | `maintainers`, still narrowed by `activity.readGate`                                                                                    |
| The `identity` section, even empty                                                    | Removed; delete it                                                                                                                      |
| `ConnectaIdentityConfig`, `ConnectorPermission` types                                 | Removed                                                                                                                                 |
| Tokens created or named in the UI, human-bound tokens                                 | `agents: ["<name>"]`, one token slot each                                                                                               |
| `accessTokens(storage, { maxActive })`                                                | `accessTokens(storage)`                                                                                                                 |
| `describeConfig().modules.accessTokens.maxActive`                                     | `describeConfig().agents`                                                                                                               |
| Node template `provision-token`                                                       | `npm run --silent rotate-token -- <agent>`; existing tokens: `npm run adopt-token`                                                      |
| A machine at `/mcp` or `/mcp/<pool>` with `cta_`                                      | `/agent/<pool>`, with `"agent:<name>"` in the pool's `members`                                                                          |
| Access service token plus `cta_` behind Cloudflare Access                             | `cta_` alone, through an `/agent/*` Access Bypass application                                                                           |
| Grant callbacks matching token record ids                                             | Membership by agent name; `identity.agent` in custom code                                                                               |
| A Workspace `subject` mapping that answered for machine tokens                        | The pool's `owner`                                                                                                                      |
| One Workspace connector per person (`gmail_alice`)                                    | One connector with a mapping `subject`, plus pool owners                                                                                |
| `POST`/`DELETE /ui/access-tokens/<agent>` without a body                              | `{ "expect": "<revision>" }` from `GET /ui/access-tokens`                                                                               |
| Operator contract `schemaVersion: 1`, `you.grants`, `you.permissions`, and `hasGrant` | `schemaVersion: 2` with `role`, `root`, `pools`, `agents`, `matrix`, and `connectors`; `OperatorUiContract` names v2                    |
| `OperatorViewer`, `OperatorPool` types                                                | Removed; `OperatorPoolV2`, `OperatorRootEndpoint`, `OperatorMemberConnector` and the other v2 types                                     |
| `/ui/data`, `/ui/connectors/<id>`                                                     | Maintainers only; members read their view from `/ui/api/config`                                                                         |
| A connector that connects with `startAuth` alone, or disconnects only alongside it    | Connect needs `startAuth`, `finishAuth`, and `verifyState`; disconnect needs only `disconnectAuth`                                      |
| `DELETE /ui/credentials/<id>` on an empty slot answering 204                          | 409 `{ "problem": "credential_required" }`                                                                                              |
| The `agent_not_maintainer` denial reason                                              | Removed; agents are refused at human endpoints before admission                                                                         |

This guide records the 0.33 migration. Current versions require every pool to
list only people or only agents. If a 0.33 deployment combined them, follow
[Split mixed pools](./pool-membership-upgrade.md) as well. Current versions
also serve people only at plain `/mcp`, keep maintainers out of pools, and
allow a person in at most one pool; the `/mcp/<pool>` steps below are
historical, so follow [Move people to plain `/mcp`](./plain-mcp-upgrade.md).

## Maintainers and pool members

The following describes the 0.33 layout.

0.32 combined an identity resolver, a top-level `grant`, and pool `grant`
callbacks. 0.33 reads access from two static lists in code:

- `maintainers` names the people who reach plain `/mcp`, which serves the
  whole catalog, and every operator route. It is required whenever an inbound
  provider that admits people is configured.
- Each pool's `members` names who reaches it: people at `/mcp/<pool>`, agents
  as `"agent:<name>"` at `/agent/<pool>`. A pool serves its `tools`. The legacy `identity.connectorAccess` intersection was removed. A maintainer opens no pool implicitly.

```ts
// 0.32
createConnecta({
  auth: clerkAuth({ publishableKey, secretKey }),
  grant: ({ principal }) => principal?.id === "user_alice",
  identity: { connectorAccess, credentialAdministration, activityAccess },
  pools: {
    support: { tools: ["tickets", "crm.search"], grant: ({ principal }) => support.has(principal?.id ?? "") },
  },
  // …
});

// 0.33
createConnecta({
  auth: clerkAuth({ publishableKey, secretKey }),
  maintainers: ["user_alice"],
  pools: {
    support: { tools: ["tickets", "crm.search"], members: [...support] },
  },
  // …
});
```

A reference is a bare principal id when the deployment has exactly one
interactive provider, `{ namespace, id }` otherwise, or `"agent:<name>"`.
Rewrite a predicate as the list it computed; ordinary code at construction
(`team.map(...)`) can build it. [Principals and operators](./auth.md#principals-visibility-and-operators)
owns the rules. A non-maintainer at `/mcp`, a non-member, and an undeclared
pool get the same 404.

### Preserve effective access

Before deleting `identity.connectorAccess`, compute what each audience could
actually use: its endpoint's tools intersected with that identity's old
connector permissions, including read-only guards. Write that effective set
into the new pool. Copying an old pool's broader `tools` verbatim would widen
access because 0.33 has no second intersection. A person previously admitted
to plain `/mcp` with restricted connector permissions belongs in a people pool.
A maintainer entry confers administrative authority. Connector `members` can
narrow the catalog for maintainers and pool members. Verify each caller’s
effective access under [connector membership](./auth.md#connector-members),
pool tool grants, and the applicable read-only and write rules.

For example, suppose Alice administered the deployment, while Bob's old team
pool listed `crm` and `tickets` but his `connectorAccess` allowed only
`{ tool: "tickets.search", requireReadOnly: true }`. The new configuration is:

```ts
maintainers: ["user_alice"],
pools: {
  team: { tools: ["tickets.search"], members: ["user_bob"], readOnly: true },
},
// Delete identity and grant callbacks. In 0.33 Bob uses /mcp/team; in 0.62.0 he uses /mcp with his one assigned pool.
```

In 0.33, a read-only guard applies to the whole endpoint; separate writable
tools and guarded reads into explicit pools. In current versions, use one
people pool with exact write exceptions instead:

```ts
team: { members: ["user_bob"], tools: ["tickets.search", "crm.update_contact"], readOnly: true, writes: ["crm.update_contact"] },
```

Put only previously allowed write addresses in `writes`, and the guarded read
in `tools`. See [pools](./auth.md#pools) to verify refused writes and
[plain MCP membership and reconnection](./plain-mcp-upgrade.md) for current clients.

## Management

The four management resolvers are gone, and the `identity` section with them.
[Management permissions](./auth.md#management-permissions) has the table:
interactive maintainers administer shared credentials and OAuth grants and
issue, rotate, and revoke agent tokens; maintainers read activity, within an
optional `readGate`; a pool member connects and disconnects their own account
on a personal connector in one of their pools. Agents manage nothing.

## Agents and their tokens

Machine clients are agents declared by name. Each has one token slot that a
maintainer issues, rotates, and revokes; nothing outside code adds, renames,
or rebinds one, and removing a name stops its token on the next request.

1. Add `agents: ["<name>", …]` and keep `accessTokens(storage)` on the same
   storage and key namespace. Drop `maxActive`. A Node template deployment
   from before 0.33 also copies `src/rotate-token.ts` and `src/adopt-token.ts`
   from `node_modules/@zackbart/connecta/templates/node/src/`, deletes
   `src/provision-token.ts`, and replaces the `provision-token` and `doctor`
   scripts with the installed template's `rotate-token`, `adopt-token`, and
   `doctor` (`connecta doctor --pool <pool>`) scripts.
2. Keep each machine's existing secret by adopting its token once:
   `npm run adopt-token` lists the tokens that can be adopted, and
   `npm run adopt-token -- <token-id> <agent>` binds one (Node template), or
   call `AccessTokenManager.adopt(tokenId, agent)` from trusted provisioning.
   Until then the token refuses.
3. A human-bound token, issued from the UI before 0.33, cannot be adopted and
   stays refused. Issue that agent a new token with
   `npm run --silent rotate-token -- <agent>` or from the Tokens page.
4. Clients that call the token routes send the slot's `revision`:
   `POST /ui/access-tokens/<agent>` (issue, rotate) and `DELETE` (revoke) take
   `{ "expect": "<revision>" }` from `GET /ui/access-tokens`, and a slot that
   changed answers 409 `slot_changed`. A missing `expect` is 400.
   `AccessTokenManager` takes the same optional `expect`.

### Programmatic token management

Trusted provisioning code that constructs its own `AccessTokenManager` must
pass the declared agents. The deployment's top-level `agents` does not bind a
separately constructed manager, so `new AccessTokenManager(storage)` knows no
agent and every `rotate` and `adopt` fails with `unknown_agent`.

| 0.32                                             | 0.33                                                                                                           |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `new AccessTokenManager(storage, { maxActive })` | `new AccessTokenManager(storage, { agents })`, with the same names as the deployment's `agents`                |
| `create(name, createdBy)`                        | `rotate(agent, issuedBy?, options?)`, returning `{ token, agent }`; the first rotation issues the slot's token |
| `rename(id, name)`                               | Removed; agents are named only in code                                                                         |
| `revoke(tokenId, revokedBy)`                     | `revoke(agent, options?)`, returning the slot                                                                  |
| `list()` of token records                        | `list()` of one slot per declared agent: `{ name, state, issuedAt?, revokedAt?, revision }`                    |
| (none)                                           | `adopt(tokenId, agent, options?)` and `unboundTokens()` for tokens issued before agents                        |

`options` is `{ expect?, signal?, deadline? }`. `expect` is the slot
`revision` read from `list()`; when given, a slot that changed since refuses
with an `AccessTokenError` whose `code` is `slot_changed`, and nothing is
minted or written. Without it the calls behave as before.

```ts
import { AccessTokenManager } from "@zackbart/connecta/auth/access-tokens";

const manager = new AccessTokenManager(storage, { agents: ["assistant"] });
const slot = (await manager.list()).find((agent) => agent.name === "assistant")!;
const { token } = await manager.rotate("assistant", "provisioning", { expect: slot.revision });
```

Rotation is an immediate cutover: the old secret refuses on its next request.
An agent has no principal, so personal connectors are absent for it.
[Agent tokens](./auth.md#agent-tokens-and-upgrading-from-earlier-tokens) owns
the slot, revision, and adoption contracts.

## Agent endpoints

Agents move from `/mcp/<pool>` to `/agent/<pool>`, and every human route
(`/mcp`, `/mcp/<pool>`, the operator pages and APIs, `/connect`, OAuth starts
and callbacks) refuses a `cta_` token before reading token storage. Agents are
never maintainers, so a machine that used plain `/mcp` moves to a pool that
holds its tools.

1. List `"agent:<name>"` in the `members` of each pool the agent uses.
2. Point its client at `https://<host>/agent/<pool>` with
   `Authorization: Bearer cta_…` as its only credential.
3. Behind Cloudflare Access, add one self-hosted Access application per agent
   hostname for `<host>/agent/*` with a single Bypass policy, beside the
   Worker-level application, then drop the agent's `CF-Access-Client-Id` and
   `CF-Access-Client-Secret` headers. The
   [deploying guide](./deploying.md#agent-endpoints-behind-cloudflare-access)
   has the steps and the checks to repeat until the change settles. Never
   bypass any other path.
4. Run `connecta doctor --url <deployment-url> --pool <pool>` with the agent's
   token in the environment. Doctor also probes `/health`, which needs separate
   Worker-level Access service credentials when protected. See
   [Doctor credentials](./deploying.md#verify-and-diagnose).

[Agent endpoints](./auth.md#agent-endpoints) owns the path, auth, and
membership contract.

## Google Workspace pool owners

In 0.32 a `cta_` token reached a Workspace connector's `subject` mapping,
which usually answered nothing for a caller without a principal. In 0.33 an
agent never reaches the mapping. It acts as the `owner` of the pool it came
through. In 0.33 an owner-less agent pool still lists a mapping-subject
Workspace connector, and its calls fail `auth_required`. Starting in 0.34 the
connector is absent and a call by address fails `unknown_address`. People always act
as themselves through the mapping, in any pool. A fixed `subject` address
still applies to every caller.

If your mapping returned an address for a machine token, set that address as
the `owner` of the agent's pool. Replace per-person connectors such as
`gmail_alice` and `gmail_bob` with one `gmail()` whose `subject` is a mapping
function, and give each person's pool its `owner`.
[Pool owners](./auth.md#pool-owners-for-google-workspace) owns the rules.

## Operator contract v2

`GET /ui/api/config` serves `OperatorUiContractV2` (`schemaVersion: 2`) and
is the operator page's only gate; the v1 contract is removed:

- A signed-out caller gets 401 with the auth challenge.
- A `cta_` agent token gets the machine-only 401 Bearer challenge, as on every
  human route, before token storage is read.
- A signed-in person who is neither a maintainer nor in any pool's `members`
  gets the private JSON 404.
- A maintainer, or a person in a pool's `members`, gets 200 with their `role`.

The maintainer view carries `config`, `configSources`, `root`, every pool
with its owner and labelled members, every declared agent with its token slot
and `lastSeenAt`, and the connector × endpoint `matrix`. The member view
carries only that member's pools, without owner or members, and the
connectors in them, with their own connection and a `manage` naming the
actions they may take. `/ui/data` and `/ui/connectors/<id>` are
maintainer-only and give anyone else the same 404. Code that read v1's
`hasGrant`, `you.grants`, or `you.permissions` reads v2's `role`, `root`,
`pools`, `agents`, `matrix`, and `connectors` instead;
[the operator contract](./operator-ui.md#operator-data-contract) documents
every field. Read the published declarations in
`dist/operator-ui/contract.d.ts` inside the installed package for the exact
typed shape; `you.interactive` remains in v2. `OperatorUiContract` now names v2, and `OperatorViewer` and
`OperatorPool` are removed. `connecta doctor --config` reads v2 and prints a
maintainer's `config`; a member's view has none.

The connector auth routes accept what `manage` lists, with one recovery
exception: a stored credential that cannot be read can still be cleared,
although `manage` lists only `save` in that state.
`/ui/oauth/<id>` gates each verb on its own hooks: connecting needs
`startAuth`, `finishAuth`, and `verifyState`, and disconnecting needs only
`disconnectAuth`. A custom connector that offered connect with `startAuth`
alone adds the other two, without which its callback never completed. A
connector provisioned out of band, with `disconnectAuth` and no `startAuth`,
can now be disconnected. `DELETE /ui/credentials/<id>` refuses to clear a slot
that holds nothing, the caller's own partition for a personal connector, with
409 `{ "error": "no credential is stored to clear", "problem": "credential_required" }`.
The bundled operator UI needs no change.

## Security fix: pre-auth listen buffering

In the fetch core, versions 0.29.0 through 0.32.0 buffered the whole body of an unauthenticated
`POST` carrying `Mcp-Method: subscriptions/listen` to `/mcp` or `/mcp/<pool>`,
with no byte cap, before authentication and request admission. An anonymous
client could hold unbounded memory per request without taking an admission
permit. No credential or data was exposed; the risk is memory exhaustion.

The 0.33 fetch core authenticates first, then checks endpoint admission, before reading any
body on `/mcp`, `/mcp/<pool>`, and `/agent/<pool>`. A pre-dispatch read takes
at most 64 KiB; past that, connecta answers 413 with JSON-RPC code `-33006`
and stops reading. The new `/agent/*` Access bypass therefore does not reopen
the issue. The 0.33 Node adapter already read up to its own configured cap
before core authorization, defaulting to 10 MiB. See [Node startup](./deploying.md#start-on-node)
for current Node body and aggregate limits.

What operators should know:

- The fix ships in 0.33.0 only; there is no patch release for 0.29–0.32.
  Upgrade.
- No configuration change is needed for the fix itself.
- A Worker behind a Worker-level Access application received only requests
  Access admitted. A deployment reachable without edge authentication, such
  as Node behind a public URL, was exposed. If you cannot upgrade at once,
  cap request body size at your proxy or refuse unauthenticated requests that
  carry `Mcp-Method: subscriptions/listen` there.

## Moving to the agent pool layout

A 0.32 agent usually reached `/mcp/<pool>` through a pool `grant` matching
its token, often with one connector per person and a second connection or
pool for each person's accounts. Move it to
[connecta's agent pool layout](./auth.md#organizing-an-agents-pools): one
connection; a base pool named after the agent with shared connectors and no
owner; one `<agent>-<user>` pool per person with their own connectors and
their Workspace address as `owner`.

```ts
// 0.32
pools: {
  assistant: {
    tools: ["crm", "tickets", "notes_alice", "gmail_alice", "notes_bob", "gmail_bob"],
    grant: ({ actor }) => actor.kind === "access_token" && actor.id === assistantTokenId,
  },
},

// 0.33
agents: ["assistant"],
pools: {
  assistant: { tools: base, members },
  "assistant-alice": { tools: [...base, "notes_alice", "gmail"], owner: "alice@example.com", members },
  "assistant-bob": { tools: [...base, "notes_bob", "gmail"], owner: "bob@example.com", members },
},
// with const base = ["crm", "tickets"], members = ["agent:assistant"];
```

1. Declare the agent in `agents` and adopt its token (see
   [Agents and their tokens](#agents-and-their-tokens)).
2. Define the base pool's tool list once with the shared connectors, and
   spread it into the base pool `<agent>` and one `<agent>-<user>` pool per
   person, adding that person's connectors and `owner`. Each pool lists
   `members: ["agent:<agent>"]`. If group chats should get different tools
   depending on who is present, add tiers as the layout describes.
3. Collapse per-person Workspace connectors into one connector with a mapping
   `subject`. Keep other per-person accounts as their own shared-auth
   connector ids (`notes_alice`) and list each only in its person's pool.
4. Change the agent's client to one connection whose URL it sets per turn:
   `/agent/<agent>-<user>` in a one-on-one with that user, otherwise the
   layout's tier for who is present (`/agent/<agent>` with a single tier). Remove any second Connecta connection.
5. Add this line to your deployment's own AGENTS.md (or its CLAUDE.md
   equivalent), so agents find all operator procedures after the upgrade:

   ```text
   For every Connecta operator task, start at node_modules/@zackbart/connecta/documentation/README.md#operator-tasks
   ```

## Verify

1. Start the deployment; 0.33 construction errors name each removed option's
   replacement. Releases after 0.37.1 use generic unknown-option errors;
   use this guide for replacements.
2. Sign in as a maintainer and confirm plain `/mcp` and the operator UI work.
3. Run `connecta doctor --url <deployment-url> --pool <pool>` with each agent's
   token in the environment; provide separate Worker-level Access service
   credentials for `/health` when protected, as described in [Doctor](./deploying.md#verify-and-diagnose). Confirm
   the same token at `/mcp` is refused.
4. Confirm allowed and denied access for a pool member: in 0.33 use `/mcp/<pool>` (for example, `/mcp/team`);
   in 0.62.0 use plain `/mcp` with the person's one assigned pool. Follow the
   [reconnection instructions](./plain-mcp-upgrade.md) and verify connector
   membership, pool grants, and read-only/write rules.
5. For Workspace, call a read in an agent's personal pool and confirm it acts
   as the pool's owner. For a mapping-subject connector in an owner-less agent pool, confirm 0.33
   lists it but calls fail `auth_required`; starting in 0.34 search omits it
   and calls fail `unknown_address`.
6. Confirm each `<agent>-<user>` pool lists only the agent in `members` (the current construction rule).
