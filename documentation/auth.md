# Inbound auth

## Task routes

This guide owns identity, membership, and downstream credential contracts;
[deployment setup](./deploying.md) has the runnable steps.

- Add a person: [Add a person](#add-a-person).
- Connect a machine: [agent tokens](#issue-rotate-or-revoke-an-agent-token),
  [Vercel workload credentials](#vercel-workload-credentials),
  [agent endpoints](#agent-endpoints).
- Caller visibility, read-only endpoints, auth ownership:
  [principals](#principals-visibility-and-operators), [pools](#pools),
  [connector members](#connector-members),
  [shared and personal auth](#shared-and-personal-auth).
- Lay out an agent's pools: [Organizing an agent's pools](#organizing-an-agents-pools).
- Human sign-in: [Access on Workers](#cloudflare-access-on-workers),
  [Clerk](#clerk-oauth-tokens-and-operator-sessions),
  [Clerk Organizations](#one-clerk-instance-one-organization-per-deployment),
  [connect links](#human-authentication-management).
- Credential and connection controls: [shared credentials](#connect-a-shared-credential),
  [management permissions](#management-permissions),
  [start, restart, disconnect](#starting-restarting-and-disconnecting).
- Read a shared credential from a password manager or secrets store:
  [secret sources](#read-a-credential-from-a-secret-source), [Deadbolt](#deadbolt).
- Diagnose consent or token refresh: [state at rest](#downstream-oauth-state-at-rest),
  [callbacks](#consents-and-callbacks), [refresh](#refresh-failures),
  [response bounds](#downstream-oauth-response-bounds),
  [safe errors](#what-a-servers-errors-may-say).
- Downstream OAuth client or HTTP handler:
  [client registration](#downstream-oauth-client-registration),
  [`api()` OAuth](#downstream-oauth-on-api),
  [request-local tokens](#request-local-downstream-bearer-tokens),
  [principal forwarding](#forwarding-the-admitted-principal),
  [caller forwarding](#forwarding-the-callers-own-credential),
  [Google hosted MCP](#google-service-account-tokens-and-hosted-mcp).
- Browser and downstream URL boundaries: [origins](#origins),
  [advertised URLs](#urls-a-downstream-advertises).

[Credential recognition and admission](#credential-recognition-and-admission)
defines refusal precedence.

## Add a person

People authenticate with Clerk on Node or Cloudflare Access on Workers.
Finish [Clerk setup](#clerk-oauth-tokens-and-operator-sessions) or
[Access setup](#cloudflare-access-on-workers) first if the deployment has no
human provider. A machine-only deployment cannot admit people or manage shared
auth through the operator UI.

1. Admit the person in the identity provider's sign-in policy. With Clerk's
   `organizationId`, add them to the deployment's Clerk Organization. Take
   their stable principal id from there: Clerk's user id; for Access,
   `user_uuid` from the trusted identity binding, or the verified assertion's
   `sub` when [assertion fallback](#verify-the-assertion-when-access-context-is-missing)
   admits them. Both fall back to email only when the id is missing. A display
   name, or a Clerk user's email, is not a principal id.
2. Choose their role in `src/connecta.config.ts`:
   - An administrator goes in `maintainers`. Maintainers reach plain `/mcp`
     with the deployment-wide grant (less [connector members](#connector-members)
     that omit them), manage shared credentials and agent tokens, read
     activity, and belong to no pool. Never list a maintainer in a pool.
   - Anyone else goes in exactly one pool's `members`. A person whose reach
     fits no existing pool gets a pool of their own, never a second
     membership. Never add a person to an agent's pool: a pool lists only
     people or only agents, and mixing them throws at construction. People who
     share an agent tier's reach get their own people-only pool reusing the
     tier's tool-list constant ([pool layout](#organizing-an-agents-pools)).
3. Write a bare id when the deployment has exactly one interactive provider,
   or `{ namespace, id }` with several (Clerk's Frontend API URL or
   `cloudflare-access` as namespace). Keep ids stable: personal credentials are
   partitioned by principal.
4. Typecheck and restart or redeploy. Sign in as the person and check their
   endpoint and tools. Everyone connects at plain `/mcp`: a maintainer gets the
   deployment-wide grant, a pool member their [pool](#pools), and a person in
   no pool the private 404. Connector `members` and identity requirements
   narrow both. With the UI on, the [member page](./operator-ui.md#use-the-member-page)
   shows their `/mcp` URL and client setup, and `/ui/api/config` answers
   `role: "member"`; members get no maintainer pages, shared credential
   controls, activity, or token management. For their own downstream login,
   use an `authScope: "personal"` connector in their pool; they connect only
   their own account.

With one Clerk provider, Alice administers and Bob uses only the team pool
(use the real ids from the deployment's Clerk instance):

```ts
maintainers: ["user_alice"],
pools: {
  team: { tools: ["crm", "tickets"], members: ["user_bob"] },
},
```

In the Node template and Worker example, `CONNECTA_MAINTAINERS` is a
comma-separated list of these ids; pool membership stays in code. To remove a
person, remove their pool membership and maintainer entry, restart or
redeploy, and remove their sign-in admission as appropriate.

## Connect a shared credential

Shared auth belongs to the deployment: every admitted caller of the connector
uses the same downstream account. Only a signed-in interactive maintainer can
change it; an agent token cannot.

1. Configure the connector in `connectors` with `authScope: "shared"` (the
   default) and either OAuth or a credential slot, and list it only in the
   intended pools. For one user's account used by an agent, give it its own id
   such as `notes_alice`, set `members: ["agent:assistant"]`, and list it only
   in `assistant-alice`. Restricted shared OAuth needs `auth.client` or
   `auth.clientMetadataUrl`, and `ui` unless its `members` list a maintainer
   ([connector members](#connector-members)).
2. Enable the encrypted vault over the deployment's storage before saving
   credentials or OAuth tokens. Keep its base64 32-byte key in secret storage
   and keep it across restarts: Node's template reads `CONNECTA_CREDENTIAL_KEY`,
   Workers read `CREDENTIAL_ENCRYPTION_KEY`. Enable `operatorUi()` for
   credential-slot editing.
3. Typecheck and restart or redeploy. As a maintainer, open the connector's
   Connection tab. For a credential slot, save the downstream token. For
   OAuth, connect and finish consent as the intended downstream account. A
   maintainer whose MCP view includes the connector can instead call
   `authorize_connector` and follow its signed link, which grants no extra
   authority.
4. Check connected status, then make a bounded read from the intended pool.
   Check the downstream account, not just that authentication succeeded: for
   `notes_alice`, the maintainer must authorize Alice's account.

```ts
remoteMcp("crm", {
  url: "https://crm.example.com/mcp",
  authScope: "shared",
  auth: { type: "credential", credential: { label: "CRM API token" } },
});
// OAuth alternative: auth: { type: "oauth" }
```

The secret never belongs in configuration. To rotate a saved token, save its
replacement in the same slot, then revoke the old one at the downstream
service. For OAuth, Reconnect (or Connect account) authorizes afresh, Continue
requested authorization resumes a pending consent link, and Disconnect
invalidates the local grant and catalog. The credential delete control removes
a saved value; clearing an empty slot returns 409 `credential_required`, and
neither revokes anything downstream. An unreadable stored value can still be
cleared. None of this changes pool membership. Environment-backed header auth
has no vault slot: rotate it in the deployment's secret store and restart or
redeploy.

### Test then save, and last verification

When the connector can test its credential (`testCredential` or
`testCredentials`, which every credential `remoteMcp()` and kit provider has),
**Test and save** tests the entered value in memory, under
`discovery.probeTimeoutMs`, and stores it only if the test passes. When it
fails, **Save without testing** stores it marked unverified, so an outage at
the service never blocks a replacement.

`PUT /ui/credentials/<id>` takes `{ "value": "…" }` (or `{ "values": {…} }`
for a multi-field slot), or a field bound to a
[secret source](#read-a-credential-from-a-secret-source), and an optional
`"verify"`:

- `"test"`: test, then store. A failure answers 200
  `{ "saved": false, "failure": "<class>" }` and stores nothing.
- `"skip"` (the default): store unverified.

A stored save answers 200 `{ "saved": true, "credential": <metadata> }`, with
`verification: { outcome: "ok" | "unverified", observedAt }` when recorded.
`POST /ui/credentials/<id>/test` tests the stored value and answers
`{ "ok": true }` or `{ "ok": false, "failure": "<class>" }`. A connector
without a test hook refuses `verify: "test"` and the test route with 400. A
stored test answers 409 with `problem: "credential_required"` when nothing is
stored, or `"credential_mismatch"` when the stored shape does not match the
slot.

Failure classes are typed facts, never downstream text:

| Class         | Meaning                                                            |
| ------------- | ------------------------------------------------------------------ |
| `rejected`    | The service refused the credential.                                |
| `scope`       | It accepted the credential but refused a needed permission.        |
| `unreachable` | The service could not be reached, was unavailable or rate limited. |
| `timeout`     | No answer within the probe deadline.                               |
| `failed`      | Anything else.                                                     |

A test hook's `ctx.credential` reads only the credential under test. A custom
hook may return `{ ok: false, failure: "scope" }`; an unclassified failure is
`failed`, and a thrown error is classified from its `ConnectorCallError` code.
Neither the response nor the log carries the value, the hook's `message`, or
the downstream's reply.

Each test of the stored value and each save records, best effort, a
last-verified observation for that connector and owner. The operator page
reports it as `verification: { outcome, observedAt }` only while the save it
observed is still the stored one, so a concurrent or later replacement reads
unverified until tested. Removing the credential removes the record. Reading
it never tests the credential or updates the record. A custom vault records verification only when its
`metadata` carries a per-save `revision` and, for Test, it implements
`snapshot`; otherwise its credentials are tested but never shown verified.
OAuth connectors keep no verification record.

### Read a credential from a secret source

A field of a shared credential can be bound to an entry in an external secret
store instead of holding a stored value. Connecta reads the entry from the
store whenever a call, status probe or catalog read sends the credential, so a
rotation in the store reaches the next call without a save or a restart.

1. Configure each store as a secret source in `secretSources`. Each source has
   a deployment-unique `id`, a `title` the operator page shows, a reference
   `scheme`, and an `allow` list: the vault names, or reference prefixes
   ending in `/` and starting with the source's `<scheme>:`, it may resolve.
   A reference outside `allow` is refused at save and at every read, so a
   maintainer cannot bind an entry the deployment never meant to expose.
   Several sources may share a scheme.
   Sources need a vault that stores bindings: `encryptedCredentialVault`
   does; a custom vault must implement `setBound` and return `bindings` from
   `snapshot`. Construction refuses repeated ids, a malformed source and a
   vault without those members.
2. Bind the field. On the connector's Connection tab, choose **Add
   credential** or **Replace**, switch the field from **Value** to
   **Reference**, pick the source by its title, and enter the reference.
   Each field switches on its own, so one save can bind some fields and take
   pasted values for the others. The switch appears only on a shared
   credential, for a maintainer, when the deployment configures sources and
   its vault stores bindings; a personal credential never shows it. The form
   sends `PUT /ui/credentials/<id>`, which a script can also call directly:
   `{ "binding": { "source": "<source id>", "reference": "<reference>" } }`
   for a single-value slot, or `"bindings": { "<field>": { … } }` beside
   `"values"` for a multi-field slot, with every declared field in exactly
   one of the two. A reference names its vault explicitly; a source never
   falls back to a default vault.
3. Check the binding with **Test and save** (`verify: "test"`), which
   resolves the candidate reference and tests the resolved value before
   storing anything. **Save without testing** and a body without `verify`
   (`verify: "skip"`) store the binding without resolving it.

```ts
export default defineConfig((env) => ({
  // …
  vault: encryptedCredentialVault(storage, env.CONNECTA_CREDENTIAL_KEY),
  secretSources: [teamStore({ id: "team", title: "Team store", allow: ["crm"] })],
}));
// PUT /ui/credentials/crm
// { "binding": { "source": "team", "reference": "store://crm/api/credential" }, "verify": "test" }
```

`teamStore` stands for any value implementing `SecretSource`. The package
ships [`deadboltSource()`](#deadbolt) for Deadbolt on a Node host.

Rules:

- Only a maintainer may save a reference, and only on a shared credential.
  A personal credential refuses a binding with 403, and a vault that stores no
  bindings refuses it with 400. Saving checks the source exists, the
  reference's syntax, and the allowlist; each failure is a 400 naming the
  field and source, never the reference, with a `problem`:
  `secret_source_unknown`, `secret_reference_invalid` (also an empty or
  over-long reference), `secret_reference_not_allowed`, or
  `secret_references_unsupported` for a vault that stores no bindings. The
  operator page shows its own sentence for each `problem`, never the
  route's `error` text, and stores nothing.
- A reference must start with its source's `<scheme>:` and may not contain
  `%`, `\`, `?`, `#`, a control character, or a `.` or `..` path segment,
  whatever the source's own `check` says. Connecta refuses it as malformed at
  save and at every read, so no encoding or separator a store might
  interpret can lead a prefix in `allow` outside itself.
- Connecta never decides a field is a reference from its text: a saved value
  that starts with `op://` or any other scheme stays a value.
- The binding is stored in the same encrypted record as the credential's
  values, beside them. A build that predates bindings reads the bound fields
  as missing and reports a credential mismatch, not a corrupted credential.
  Downgrading therefore needs the credential saved again with values.
- Each request resolves a reference at most once. The resolution belongs to
  the request, not to the call that started it: a call that ends stops only
  its own wait, and the resolution stops when its request ends, its deadline
  passes, or every call waiting on it has ended. A stopped resolution is not
  retried in that request. No resolved value is kept
  across requests, written to storage, or recorded in activity, logs or
  failure records. A resolved value joins the request's sent secrets exactly
  like a stored one: it is redacted from results, retained pages and errors,
  and a program write that carries it is refused unsent.
- A resolved value shorter than 8 characters is refused, because it could not
  be redacted. So is one with leading or trailing whitespace, since a
  connector may send it trimmed.
- Only declared fields are resolved. A binding left on a field the connector
  no longer declares is ignored, so a retired source does not break it.
- Resolution honors the call's signal and the source's `timeoutMs` (default
  10000). A credential Test resolves bound fields before the
  `discovery.probeTimeoutMs` deadline starts, so that deadline times only the
  service, and a store past its own deadline answers `failure: "source"`.
- Shape checks (status pre-checks, drift, the operator page's credential
  card, and `authorize_connector`'s readiness) count a bound field as present
  without asking the store. `authorize_connector` counts a stored value as
  present only when it is a nonempty string. Status and drift report `auth_required` with the
  reason, still without asking the store, when a declared field's binding
  names a source the deployment no longer configures, a reference its source
  no longer admits, or sits on a personal credential. A status
  probe or catalog read that sends the credential does resolve it, so a
  locked store fails that connector's discovery and its calls, and a
  rotated value moves the connector to a fresh catalog partition.
- The operator page shows a bound field as its source title and reference,
  never a masked value. A last verification of a bound credential is shown
  with its date, since the entry can change after it. **Replace** opens a
  bound field on **Reference** with its source and reference filled in;
  switching it to **Value** and saving replaces the binding with the pasted
  value. A shared credential's card lists the sources the form offers as
  `secretSources: [{ id, title, scheme }]`, never their `allow` lists, and
  only for a viewer who may manage that credential.
- Removing a source from `secretSources` leaves its bindings stored; calls
  report `auth_required` until the source returns or the credential is saved
  again. A call error says the field's source is not configured without
  naming it; status, drift, the operator page and its credential Test name
  the missing source's id.
  **Replace** opens such a field on **Reference** with no source chosen and
  no reference filled in, and the page refuses to save until the maintainer
  chooses a source or switches the field to **Value**.

Failures reach the agent as typed call errors that name the source and field,
never the reference or anything the store said; a removed source is named only
as missing. A credential Test or
**Test and save** whose source cannot produce a value does not ask the
service and records no verification: it answers
`{ "ok": false, "failure": "source", "message": <message>, "retryable": <boolean> }`
(Test and save: `{ "saved": false, … }` with the same fields), where
`message` is the call error's text below, so the operator can tell the store
from the service. The operator page shows that message, and offers
**Save without testing** when it is retryable. That save stores exactly the
candidate the failed test ran on. Any later answer to a save or test
recomputes that offer, and a form that no longer matches the tested candidate
withdraws it until a new test answer offers it again.

| Cause                                                                    | Code            | Retryable |
| ------------------------------------------------------------------------ | --------------- | --------- |
| The store refused the reference or holds no such entry                   | `auth_required` | no        |
| The reference is malformed or outside the source's `allow`               | `auth_required` | no        |
| The binding names a source the deployment no longer configures           | `auth_required` | no        |
| The resolved value is empty, shorter than 8 characters, or padded        | `auth_required` | no        |
| A personal credential holds a binding                                    | `auth_required` | no        |
| The store is locked, unreachable or past its deadline, or the call ended | `unavailable`   | yes       |

#### Deadbolt

`deadboltSource()` from `@zackbart/connecta/deadbolt` reads entries from
[Deadbolt](https://github.com/anomalyco/deadbolt) through the `deadbolt` CLI on
the deployment's host. It is Node-only: it runs a local command, so a Workers
deployment cannot use it.

```ts
import { deadboltSource } from "@zackbart/connecta/deadbolt";

export default defineConfig((env) => ({
  // …
  vault: encryptedCredentialVault(storage, env.CONNECTA_CREDENTIAL_KEY),
  secretSources: [deadboltSource({ id: "deadbolt", allow: ["agents"], fields: ["credential"], env })],
}));
// PUT /ui/credentials/crm
// { "binding": { "source": "deadbolt", "reference": "deadbolt://agents/crm/credential" }, "verify": "test" }
```

Options:

- `id` (required): the source id each binding stores.
- `allow` (required): vault names, or prefixes `deadbolt://<vault>/` or
  `deadbolt://<vault>/<item>/`. A prefix naming no vault, and an item prefix
  whose item is 4 or more hex digits (`deadbolt://agents/beef/`), are refused
  at construction.
- `fields` (required): the exact field names this source may read, such as
  `credential`. Never `otp` or `totp`.
- `env` (required): the process environment. Only `HOME`, `PATH`, `USER`,
  `LOGNAME`, `TMPDIR`, `DEADBOLT_HOME` and the `XDG_RUNTIME_DIR`,
  `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` variables pass on.
- `title` (`"Deadbolt"`): the operator page's name for the source.
- `command` (`"deadbolt"`): the CLI, looked up on `PATH` unless absolute.
- `timeoutMs` (`10000`): one resolution's deadline, status checks included.

The `@zackbart/connecta/deadbolt` export resolves only under the `node`
condition. A Workers bundle, built with the `workerd`, `worker` and `browser`
conditions, fails to resolve it at build time.

Host rules:

- The Deadbolt daemon must be running and unlocked on the same host, as the
  same OS user as the connecta process. The CLI finds the daemon through that
  user's `HOME`, `XDG_RUNTIME_DIR` (or `TMPDIR`) and `DEADBOLT_HOME`, so a
  service running as another user, or in a container without that socket,
  does not reach it.
- Connecta never starts the daemon: when none runs, bound fields report
  `unavailable` and nothing is read. A daemon that stops between connecta's
  check and its read is started by `deadbolt read`, with the minimal
  environment.
- Connecta never unlocks the store: it never passes `DEADBOLT_PASSPHRASE`, and
  it passes `--passphrase-stdin` with stdin closed, which keeps the CLI from
  trying Touch ID or another quick unlock. While the store is locked, every
  bound field reports `unavailable` until a person unlocks it.
- The unlocked daemon can read every vault on the host. `allow` is what keeps
  a maintainer from binding an entry the deployment was never meant to send,
  so list only the vaults that hold this deployment's credentials.
- Deadbolt reports no field's kind without reading it, and a one-time
  password field of any name reads as its current code. List in `fields` only
  names that hold stored credentials in every allowed vault. Connecta also
  refuses any value of exactly 6 to 8 ASCII digits, the shape of every such
  code, so a numeric PIN of that length cannot be bound.

References:

- A reference is exactly `deadbolt://<vault>/<item>/<field>`. The vault is
  always named; a reference without one is refused, so Deadbolt's default
  vault is never read. The item is a title or short id that exactly one item
  must match, and the field must be one of `fields`, matched exactly.
- The vault is matched in that status by exact name, or by exact full id
  when the reference and `allow` name it by id; a vault that failed to load
  goes by id only. When several vaults answer, or another vault's name is the
  matched vault's id, the read is refused.
- The read names the vault by its full id in uppercase. Deadbolt prefers a
  name to an id, but its names are lowercase, so no name can take it.
- After a read the status is checked again, and the value is refused unless
  the reference still matches the same vault. A rename and rename back
  between the checks goes unseen; only a process running as the daemon's OS
  user could do it, and Deadbolt already lets such a process read every
  unlocked vault.
- Names may contain plain interior spaces, but no other whitespace, `/`, `%`,
  control or invisible format characters, so Deadbolt's Unicode trimming
  changes nothing. Rename an item whose title holds `/` or `%`.

How a read runs:

- Connecta runs `deadbolt --passphrase-stdin debug daemon status --json`,
  then `deadbolt --passphrase-stdin read -n -- deadbolt://<VAULT ID>/<item>/<field>`,
  then the status again, each with an argument list and no shell, stdin
  closed, `DEADBOLT_NO_UI=1` and only the variables above. That status skips
  vaults' remote records, so one damaged vault stops no other. The value is
  the CLI's output exactly.
- Each CLI run has its own process group. The call's abort, the request's end
  and the deadline kill that group.
- At most 64 KiB of value is read. Larger output, or output that is not
  UTF-8, is refused. Neither stream reaches an error, a log or a failure
  record.
- Exit 1 means both a missing entry and an internal failure. Connecta matches
  stderr, never relayed, against Deadbolt's missing-entry messages.

| CLI outcome                                                     | Failure       | Code            | Retryable |
| --------------------------------------------------------------- | ------------- | --------------- | --------- |
| A status reports the store locked, or `read` exits 3            | `locked`      | `unavailable`   | yes       |
| A status reports no daemon running                              | `unreachable` | `unavailable`   | yes       |
| No vault by that name or full id                                | `not_found`   | `auth_required` | no        |
| Several vaults answer, or a name is the vault's id              | `refused`     | `auth_required` | no        |
| The vault failed to load                                        | `unreachable` | `unavailable`   | yes       |
| Exit 4: the daemon refused the read                             | `refused`     | `auth_required` | no        |
| Exit 1 with a missing-entry message                             | `not_found`   | `auth_required` | no        |
| Any other exit 1                                                | `unreachable` | `unavailable`   | yes       |
| After the read, another vault answers                           | `refused`     | `auth_required` | no        |
| A value of exactly 6 to 8 ASCII digits                          | `refused`     | `auth_required` | no        |
| A failed or garbled status, other exits, the deadline, an abort | `unreachable` | `unavailable`   | yes       |
| Output over 64 KiB or not UTF-8, or a refused reference         | `refused`     | `auth_required` | no        |

#### Writing a secret source

A source implements `SecretSource`, exported as a type from
`@zackbart/connecta` and `@zackbart/connecta/credentials`:

- `check(reference)` returns `{ ok: true, vault }` or `{ ok: false, reason }`
  without resolving anything and never throws.
- `resolve(reference, { signal })` returns the value exactly as stored and
  without surrounding whitespace, stops its work when
  `signal` aborts (a source that runs a process kills it), and rejects with
  `SecretSourceError` carrying `failure`: `"refused"`, `"not_found"`,
  `"locked"` or `"unreachable"`. Any other rejection counts as unreachable.
  The error's message is never shown, so it may be specific.
- The contract is fetch-native with a Promise edge. A source that needs Node
  ships under a Node-only module; a fetch-native source can still be
  unreachable from Workers when its server is on a private network.

`checkSecretSource(source, cases)` from `@zackbart/connecta/credentials` is
the conformance suite every source must pass. It needs no test framework:
give it a resolvable reference and its value, a well-formed reference to a
missing entry, an invalid reference, and optionally one outside `allow` and
one whose resolution hangs until aborted. It also checks that escapes built
from the resolvable reference (dot segments, percent-encoding, backslashes,
a query or fragment, a control character, another scheme) are refused. It
rejects with the first rule the source breaks.

## Issue, rotate, or revoke an agent token

Each declared agent has exactly one token slot. Keep `accessTokens(storage)`
on the same database as the server. Declare the agent and its pools in code
before issuing a token:

```ts
agents: ["assistant"],
accessTokens: accessTokens(storage),
pools: { assistant: { tools: ["crm", "tickets"], members: ["agent:assistant"] } },
```

Typecheck and restart or redeploy, then use either procedure:

- **Signed-in maintainer:** with human auth and `operatorUi()` enabled, open
  the Tokens page, select `assistant`, and issue, rotate, or revoke its token.
  Save an issued secret privately at once; it appears once. The UI sends the
  slot revision it read; if the slot changed meanwhile, reload and decide again.
- **Trusted local provisioning:** the Node template's
  `npm run --silent rotate-token -- assistant` issues and rotates. Run it with
  the server's environment and database path (the template's npm scripts read
  `.env` when present; a variable set in the process environment wins), and
  store stdout privately. To revoke, save this script as `src/revoke-token.ts`
  and run `npx tsx --env-file-if-exists=.env src/revoke-token.ts` with that
  same environment. Workers use the maintainer UI or trusted tooling bound to
  the same D1 database; a local SQLite script cannot manage a Worker's slots.

```ts
import { AccessTokenManager } from "@zackbart/connecta/auth/access-tokens";
import config from "./connecta.config.js";

const { storage, agents } = config(process.env);
const manager = new AccessTokenManager(storage!, { agents: agents ?? [] });
const slot = (await manager.list()).find((entry) => entry.name === "assistant");
if (!slot) throw new Error("Declare assistant before managing its token");
await manager.revoke("assistant", { expect: slot.revision });
```

Point the client at `https://connecta.example.com/agent/assistant` with
`Authorization: Bearer <saved-cta-token>`. The same token works on every pool
listing `agent:assistant`; the client picks the pool per turn. Behind Access,
configure the [agent bypass](./deploying.md#agent-endpoints-behind-cloudflare-access).
Run [doctor](./deploying.md#verify-and-diagnose) with the new token. After a
rotation, replace the client's saved secret at once: the old token stops
admitting on its next request. After revocation, confirm the old token gets
401; requests already admitted are not recalled. Never put tokens in source,
activity, or committed output, and never use `/mcp` with a `cta_` token.

If a rotation reports `outcome_unknown`, inspect the slot: a secret that was
not delivered cannot be recovered, so rotate again for a replacement. Tokens
issued before agents existed need [adoption](#agent-tokens) before they admit.

## Agent tokens

Machine clients are **agents**, declared by name in `agents`. Each name matches
`^[a-z0-9_-]+$`, is at most 64 characters, and is unique; anything else, or a
token-only agent without `accessTokens`, throws at construction.
`describeConfig()` lists the names and never token state. `accessTokens` from
`@zackbart/connecta/auth/access-tokens` installs the `cta_` inbound adapter
and, beside `ui`, the Tokens page and `/ui/access-tokens` routes; omitted, none
of it loads. It takes no options.

**Slots.** Each declared agent has one slot: `none`, `issued`, or `revoked`.
Nothing outside code adds, renames, or rebinds an agent. A token carries 256
random bits, is returned once on issue or rotation, and is never stored: the
record keeps its SHA-256 digest and a 12-character prefix. Listing returns
`{ name, state, issuedAt?, revokedAt?, revision }` per agent, never a secret,
digest, or prefix.

**Revisions.** A slot's `revision` is opaque and changes on every issue,
rotate, revoke, and adopt, and on nothing else. `GET /ui/access-tokens` lists
it, each operation returns the new one, and the operator contract's
`OperatorAgent.token.revision` carries it. The routes require the revision the
caller decided from:

- `POST /ui/access-tokens/<agent>` (issue, rotate): JSON body
  `{ "expect": "<revision>" }` with `Content-Type: application/json`.
- `DELETE /ui/access-tokens/<agent>` (revoke): the same body, or
  `?expect=<revision>`, not both.

After authorization, a missing or malformed `expect` or a body that is not a
JSON object is 400, a missing JSON content type 415, and a body over 1,024
characters 413. A slot whose revision differs answers 409
`{ "error": "…", "code": "slot_changed" }` before minting or writing anything;
reload and decide again. The check holds through the commit, so a change that
lands between read and commit also refuses, nothing is published, and a
revocation never revokes a token issued after its read. Of two conditional
revocations of one slot, exactly one succeeds. Other failures are `aborted` (499) and `outcome_unknown` (503).
`AccessTokenManager.rotate(name, issuedBy, { expect })`,
`revoke(name, { expect })`, and `adopt(tokenId, name, { expect })` refuse with
an `AccessTokenError` coded `slot_changed`; without `expect` they act on the
slot as it stands, as the template scripts do.

**Admission.** A `cta_` token admits only while its record is bound to an
agent currently declared in code and that agent's slot names it. Every other
case (undeclared agent, revoked or rotated-out token, token bound to a human,
unbound token from an earlier release) gets the same 401 as an unknown token.
Admission reads storage on every request and caches no verdict; tokens have no
built-in lifetime. Removing an agent from code stops its token on the next
request but leaves its issued slot stored, so redeclaring the name can
restore admission: revoke before removal when access must stay revoked. An admitted
agent's identity is:

```ts
{
  actor: { kind: "access_token", id: "<name>", namespace: "connecta:access-tokens:v1" },
  subject: { namespace: "connecta:access-tokens:v1", id: "agent:<name>" },
  agent: "<name>",
  interactive: false,
}
```

Only built-in agent credential adapters set `identity.agent`; any other
provider's result carrying it is refused like an unknown token. An agent has
no principal, so personal connectors are absent for it. Its subject
partitions result handles, and activity attributes its calls to the agent
name. Pools list it as `"agent:<name>"`, and it reaches each such pool only at
`/agent/<pool>`. An agent is never a maintainer, every human endpoint refuses
its token, and it manages neither tokens nor connection credentials.

**Operations.** Each operation commits by one compare-and-set on the slot.
After `rotate` returns, the old secret fails on its next request. Of
concurrent rotations exactly one returns a secret; the others publish nothing
and fail `slot_changed` under `expect` (always, on the route) or with a
conflict without it. An unanswered commit is read back, never assumed or
replayed. If the request ended before
the new secret could be delivered, the slot moves on to `revoked`; if that
cannot be settled the call fails `outcome_unknown` and the UI may show
`issued` with no secret returned, so rotate again. A revoke aborted before its
commit changes nothing, and an operation whose signal is already aborted makes
no storage call. Each operation has one deadline, 2 seconds or the request's
own if sooner, covering every storage call before, during, and after the
commit; no storage call starts after it, and a success decided after it is
reported as `outcome_unknown`. A timeout before the commit reports `aborted`
if the caller left and `outcome_unknown` otherwise; an unanswered adoption
claim is always `outcome_unknown`. A rotation secret whose follow-up
revoke never lands may keep admitting, but it never left the server.
Superseded records stay in storage, inert: about one small record per rotation
or adoption. Management writes require an exact same-origin `Origin`, and
responses are private and non-cacheable.

**Tokens from earlier releases.** Keep `accessTokens(storage)` on the same
storage and key namespace. A token issued before agents is unbound and refused
until trusted provisioning adopts it for a declared agent with
`AccessTokenManager.adopt(tokenId, agentName)` (the Node template's
`npm run adopt-token`), which keeps its secret. Adoption is permanent: once
started, that legacy token belongs to that agent and can never be adopted by
another agent or again after the agent's token is revoked or rotated. If an
adoption is interrupted or reports that its last step could not be confirmed,
rerun it with the same token id and agent: that resumes or completes it. It
refuses a human-bound, revoked, or already adopted token, one claimed by or
carried by another agent, and an agent whose slot names anything else.
Adoption admits nothing until its slot commit; after that it completes even if
the request ends, and the existing secret admits once its lookup step
finishes. `unboundTokens()` lists unbound, unrevoked, never-claimed tokens that
no agent's slot carries; a claimed token can still be resumed by its agent but
is not listed. Human-bound tokens cannot be
adopted: issue the agent a new token. Grant callbacks match agents through
`identity.agent`.

A static bearer secret cannot become a `cta_` token. Keep the existing D1 or
SQLite store as `storage` with its keys and namespaces, declare the machine as
an agent, issue its token into the client's secret store (keep token text out
of logs and reports), list `"agent:<name>"` in each pool it uses (agents are
never maintainers, so a machine that used plain `/mcp` moves to a pool holding
its tools), and point it at `/agent/<pool>` with the new token, adding the
[agent bypass](./deploying.md#agent-endpoints-behind-cloudflare-access) behind
Access. Verify MCP initialization and the intended grants, confirm the old
secret is refused, then remove its environment secret, the old import, and any
`X-Connecta-Principal` header. An agent has no principal, so a client that
acted for a person with personal connectors has no token replacement: that
person signs in instead. The upgrade procedure is
in [upgrading](./upgrading.md#upgrade-from-0520-or-later).

## Credential recognition and admission

People use `clerkAuth` from `@zackbart/connecta/auth/clerk` or
`cloudflareAccessAuth` from `/auth/cloudflare-access` (Workers only; Node uses
Clerk). Machines use `accessTokens(storage)` from `/auth/access-tokens`, whose
`cta_` adapter is installed before human providers, or
[Vercel workload credentials](#vercel-workload-credentials).

An `InboundAuth` provider recognizes its credential syntax or trusted runtime
context with synchronous `recognizesCredential(request, runtimeContext)`, which
does no verification or I/O and grants no identity. The first recognizing
provider owns every verdict, refusals included. An explicit `Authorization`
header excludes cookies, Clerk handshake credentials, and trusted Access
context. The Bearer scheme matches case-insensitively; unsupported schemes, malformed spacing, empty values, and combined
duplicate headers get 401. An unrecognized explicit Bearer goes to the first
eligible provider; unrecognized ambient requests try eligible providers in
order until admission or a non-401 result. A provider with its own credential
syntax should implement recognition. A recognition throw refuses the request
without logging the thrown text, async recognition hooks fail at construction,
and rejected promises never reach runtime output. Connect-link and
callback-target checks precede authorization; a callback answers 400 for an
unresolved target or a non-challenge interactive refusal, 401 for an explicit
challenge, and 503 for a capacity refusal, and preserves interactive
redirects such as Clerk's handshake.

The `cta_` syntax is reserved even without `accessTokens`: it refuses rather
than becoming an ambient human or an open anonymous request. Every human auth
gate on a route (`/mcp`, operator pages and APIs, `/connect`, OAuth starts and
callbacks) refuses a `cta_` token before any recognition hook, token storage read,
cookie, session, or Access context is consulted: 401 with the endpoint's
challenge on MCP and operator data routes, 403 for interactive authorization,
and the generic 400 on a resolved OAuth callback. A refused `cta_` token never
falls back to an ambient identity; with Clerk, one refused at `/mcp` still
gets Clerk's resource-metadata challenge. A bearer JWT whose decoded `iss` is
`https://oidc.vercel.com` or under it is reserved the same way, whatever its
signature.

`authorize` returns `{ ok: true, userId?, subjectId?, principal?, agent? }` or
a refusal carrying a `Response`. On 401, the challenge comes from the first
provider that answers the endpoint's protected-resource metadata, through its
`challenge(request, baseUrl)`, which supplies `WWW-Authenticate` including
`scope`. Machine-only endpoints challenge with `Bearer`
and advertise no authorization server. An open deployment with connectors warns
at construction.

### Authentication capacity and ingress limiting

Each loaded core (a process or Worker isolate) runs at most **16 inbound
authorizations** at once, across human MCP endpoints, agent endpoints, operator
APIs, `/connect/<connector>`, and OAuth callbacks, including the adapter SDK's
own network calls. It is not configurable. Further requests wait in a
first-in, first-out **queue of 16**, holding no slot and doing no I/O, for at
most **two seconds** or until the caller leaves. A request that finds the queue
full or times out gets 503 with `Retry-After: 1`, `Cache-Control: no-store`,
and `error: { code: "authentication_busy", message: "Authentication capacity reached.", retryable: true }`;
the log records only `authentication_busy`. Retry after the delay: Connecta
retries authentication itself only for one rejected Access identity lookup.

Work stays charged until it settles; a caller leaving releases nothing. Past
its deadline (five seconds for the Access lookup and agent-token verification,
ten for Clerk and custom adapters) plus one second, unfinished work moves to a
separate **abandoned allowance of 16**, so at most 32 authorizations are ever
outstanding per core. Overdue work that finds the allowance full keeps its
active slot until an abandoned operation ends. While the allowance is full, no
authorization starts and new and queued requests are refused at once with the
same 503, logged as `authentication_abandoned_saturated`. Work that can never settle (on Workers,
I/O Cloudflare drops when it ends an invocation, at most 30 seconds after the
response or disconnect, per its
[`waitUntil` limit](https://developers.cloudflare.com/workers/runtime-apis/context/))
is released once garbage collection frees it, and the next admission logs
`authentication_unreachable`; the
release is eventual, never timed, and anything still able to settle the work
keeps it charged. A late result never admits a caller that was already
refused. That release needs `FinalizationRegistry`: on Workers, set
the `enable_weak_ref` compatibility flag or a compatibility date of 2025-05-05
or later, and keep `enable_request_signal` (the Worker example sets both).
Without it, 16 hung native operations in one isolate make every later
authentication `authentication_busy` until the isolate is recycled.

`GET /health` reports `admission.authentication`:

```json
{
  "active": 0,
  "limit": 16,
  "queued": 0,
  "queueLimit": 16,
  "abandoned": 16,
  "abandonedLimit": 16,
  "abandonedSaturated": true,
  "unreachableRelease": true
}
```

`unreachableRelease: false` on Workers means neither the flag nor the
compatibility date is in effect. A saturated allowance refuses all new
authentication until work settles or is collected; investigate the identity
binding or token storage. Restarting the process or isolate clears its
accounting.

Custom adapters must honor `request.signal` and return a promise that settles
only after their work ends; work it does not await is not counted, and
ignoring cancellation consumes the abandoned allowance. On Workers, pass the
event's `ctx` to `connecta.fetch` so an aborted authorization settles before
its slot is released; `waitUntil` keeps only that request's own authorization
and cleanup running. Clerk's verification, domain checks, and gate lookups
follow the request's signal and cancel SDK response bodies on every exit,
except the shared [signing-key fetch](#clerk-signing-keys). A synchronous local
verdict releases its slot before yielding. Native Access lookups and
agent-token verification answer promptly on cancellation or at their
five-second deadline, which for a token covers hashing and every verification
read and returns the machine 401; no further read starts after it. Every
adapter invocation counts, including one answered
from a cache; a cached verdict never bypasses credential verification, and no
cache stores a failure, cancellation, or timeout (nor a `gate` that returned
`false` after its request was cancelled). Clerk calls read at most
1 MiB per SDK response (64 KiB for extra Backend API reads) under a ten-second
deadline. Routes that run no inbound verifier (health, public OAuth discovery
and client metadata, UI shells and assets, preflight, redirects, unknown paths,
local refusals, an invalid `/connect` handoff) use no slot. The bound is
separate from MCP request admission and downstream call limits: a
body-confirmed `subscriptions/listen` passes authentication and is still
refused promptly when execution capacity is full, and the MCP route reads no
body before authentication. On Node,
`listen()` buffers request bodies to its own [pre-auth cap](./deploying.md#start-on-node).

This is a concurrency bound, **not a rate limit or a provider quota**. Public
deployments need ingress rate limiting on every authenticated path, including
`/agent/*`, `/ui/*`, `/connect/*`, and `/oauth/callback/*`, set to the identity
provider's quota and budgeted across every isolate and deployment sharing it
(for Clerk, everything using the same secret key). Fast invalid tokens and
cache misses can exhaust a provider's budget without exceeding 16 active
authentications, and raising MCP concurrency does not raise authentication
capacity.

Clerk denial logs carry fixed reason codes without user ids, email addresses,
or domains. Activity records the actor's stable id; authorized activity reads
may add a display label, with a verified primary email as its fallback.

## Vercel workload credentials

An agent running on Vercel can present its project's signed OIDC token
instead of a Connecta token. Declare the binding beside its name:

```ts
agents: [{
  name: "assistant",
  vercel: {
    team: "team_example",       // immutable owner_id, required; team slugs are refused
    project: "prj_example",     // immutable project_id (preferred), or exact project name
    // environments: ["production"], // default; preview/development require explicit entries
  },
}],
pools: {
  assistant: { tools: ["crm", "tickets"], members: ["agent:assistant"] },
},
```

Enable OIDC federation in the calling project's security settings and copy
exact values from its settings; wildcards and empty environment lists are
refused. `team` is the immutable `team_...` id, matched against `owner_id`.
Prefer the immutable `prj_...` id, matched against `project_id`; a project
name matches `project` and follows that name, including its reuse within the
team (dots are allowed, colons refused). A workload that could match two
agents is refused at construction, so use project ids consistently.

Only production is admitted by default. Every deployment of the bound project
in an allowed environment can act as the agent; there is no end-user identity.
Listing `development` lets project members who can obtain development tokens
act as the agent, and `preview` lets code on any pushed preview branch do so.

Treat the project's OIDC token as a bearer credential for all of the agent's
pools. Its default audience, `https://vercel.com/<team-slug>`, is shared by
every service accepting Vercel's default tokens. Connecta accepts only that
default audience and refuses custom-audience exchanged tokens, so resolve the
token with `getVercelOidcToken()` and no `audience` option. Anything holding
the project's token can act as the agent: project code, builds (including
dependency install scripts that can read `VERCEL_OIDC_TOKEN`), and every
service the project sends the token to. A holder may obtain fresh tokens
through `@vercel/oidc`'s exchange, so access can outlast the original token.
Binding a project trusts everything that can obtain its tokens; send them only
to services trusted with the same agent access.

Connecta verifies RS256 signatures against Vercel's fixed public key set (team
`https://oidc.vercel.com/<team-slug>` and global `https://oidc.vercel.com`
issuers), exact issuer, audience, and subject consistency, and the configured
team, project, and environment. `exp` and `iat` must be finite numbers with
`exp` strictly after now and after `iat`, with no leeway; an optional `nbf`
must be a finite number before `exp`; `iat` and `nbf` may be at most 30 seconds ahead. Tokens
carrying `external_sub` are refused. Keys are cached five minutes, and callers
needing a cold or expired set share one fetch; an unknown key refreshes at most
every 30 seconds. A failed fetch refuses every caller waiting for it, never
admits with expired keys, and delays the next fetch by at least one second. An
overdue fetch can be replaced and its late result is discarded. The four-second
fetch deadline bounds waiting, not the I/O, which stays charged under the
capacity rules, and one waiter leaving does not stop the fetch. Verification
failure or its four-second key-fetch deadline returns 401; a capacity refusal
returns 503 `authentication_busy`. Activity names the declared agent and never
token contents or upstream errors.

Send the token as `Authorization: Bearer <OIDC token>` to
`https://connecta.example.com/agent/assistant`; an inbound
`x-vercel-oidc-token` header alone is not a credential. In Eve:

```ts
import { getVercelOidcToken } from "@vercel/oidc";
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  url: "https://connecta.example.com/agent/assistant",
  description: "Use the assistant's shared CRM and ticket tools.",
  auth: {
    principalType: "app",
    getToken: async () => ({ token: await getVercelOidcToken() }),
  },
});
```

Resolve the token inside the request through `getToken`; never at module
initialization, and never cache it. Eve's inbound `vercelOidc()` and
`vercelSubject()` configure who may call Eve, separately from this connection.

OIDC-only agents need no `accessTokens`. To accept either credential for the
same agent, also configure `accessTokens(storage)`. Revoking a `cta_` token does
not revoke the workload binding: remove the binding or the agent in code to
stop OIDC admission. Both credentials reach exactly the pools listing the
agent, human endpoints refuse both, and removing the agent stops both.

The [operator agent view](./operator-ui.md#operator-data-contract) lists each
agent's credential kinds and its latest sampled successful pool admission,
sampled within a minute and best effort; a refused credential or pool does not
update it.

## Origins

`allowedOrigins?: readonly string[] | "*"` bounds which browsers may speak to
the MCP endpoint. A disallowed `Origin` on `/mcp` or any path in the agent
namespace gets a fixed 403 before HTTPS redirects, admission, auth, and CORS
preflight. The default admits the `publicUrl` origin plus HTTP(S) loopback at
any port; a supplied list replaces that default, and `"*"` waives the check.
Requests without `Origin` pass. An entry that is not an exact HTTP(S) origin
throws at construction. A permitted origin still has to authenticate.

## Principals, visibility, and operators

One authorization yields three roles: the **actor** identifies the caller in
activity, the **subject** owns transient results such as `connecta.result`
pages, and the **principal** is the human owner of personal connector auth. An
interactive Clerk or Access user supplies all three; Access service identities
are refused. Agents (`cta_` tokens or Vercel workload credentials) have an
actor and a subject but no principal. A provider's `authorize` may return an
explicit `principal: { namespace, id }`, accepted whenever it validates;
otherwise the principal derives from `userId` and the provider's
`activityActorNamespace`. A subject or user id always selects a result
partition; undeclared, its namespace is `connecta:auth:<provider kind>`, where
subject ids must be distinct, and that fallback grants no personal-auth
ownership and changes no activity attribution. An explicit principal alone is
the subject too.
Open deployments and providers returning no identity share one result
partition.

Access is read from deployment code alone:

- `maintainers` receive the whole catalog at plain `/mcp` with the
  deployment's `readOnly` (less connectors whose [`members`](#connector-members)
  omit them) and reach the operator routes. They belong to no pool.
- Every other person is in at most one pool and receives it at plain `/mcp`:
  its `tools`, `readOnly`, `surface`, `executeCode`, `authElicitation`, and
  `description`. A person in no pool gets the private 404.
- Agents reach each pool that lists them at `/agent/<pool>`.
- Membership matches the admitted, resolved `{ namespace, id }`: a bare
  `"bob"` and the explicit reference it resolves to are the same person; the
  same id in another namespace is not. Authentication, OAuth challenges, and
  resource audiences are always plain `/mcp`'s; the pool is chosen after
  authentication, and a request never names its own scope. Connector
  membership, identity and owner rules, and write policy narrow every grant.

A member reference is one of:

- a bare principal id, `"user_2abc"`, in the namespace of the deployment's one
  interactive provider (its `activityActorNamespace`: Clerk's Frontend API
  URL, or `"cloudflare-access"`);
- `{ namespace, id }`, required with zero or several interactive providers or
  when the id contains `:`;
- `"agent:<name>"`, a declared agent (pool and connector `members` only).

Construction throws on a bare id without exactly one interactive provider, a
bare id containing `:`, an undeclared agent, a repeated reference, an empty or
missing pool `members`, an agent in `maintainers`, a maintainer in any pool, a
person in two pools, missing or empty `maintainers` when a provider that
admits people is configured (any provider other than the built-in agent-token
and Vercel workload adapters, custom providers included), and non-empty `maintainers` without one. With
agents as the only inbound auth, nobody is a maintainer, and plain `/mcp` and
every operator API admit nobody. With no inbound adapter at all (no `auth`, no
`accessTokens`, no `vercel` binding), plain `/mcp` admits a request without
`Authorization` as an anonymous caller, still narrowed by connector `members`;
the [operator catalog](#agent-endpoints) has a separate open-read exception.
`describeConfig()` lists `maintainers` as `{ namespace, id }` and each pool's
resolved `members`, trimmed `description` (`null` when unset), and `path`
(`/mcp` for a people pool, `/agent/<name>` for an agent pool).

Pool tools are enforced in one scoped registry view, so `search_tools`, both
call tools, and a program's `connecta.search`, `connecta.describe`, and
`connecta.call` read one filtered list. Connector-level discovery, guides, and
`authorize_connector` keep a connector when any of its tools is in the pool
(a handoff also needs management permission); exact-tool scope withholds
downstream skills and resources. A connector with none of its tools in scope is
absent: discovery omits it and `authorize_connector` answers "Unknown
connector". A tool outside the pool fails exactly like one the connector never
had: `unknown_tool`, with no hint that it exists (a read-only scope's note on
writes is the same for every unknown name). A connector's own `members`
narrow this view further in the same place.

A Workspace provider acting as the caller through domain-wide delegation
(`gmail()` and the others) reads none of these roles itself. Its `subject` is a
deployment-config function from the admitted identity to an account, or one
fixed address. The function runs once per call for an authenticated non-agent
caller, a subject-less custom credential included; an agent never reaches it and acts as its pool's `owner`
([pool owners](#pool-owners-for-google-workspace)). Without an owner, a
mapping-subject connector is absent for agents, and the provider itself also
refuses an ownerless agent context that bypasses the scoped registry. No
inbound authentication, or a mapping returning `undefined`, gives
`auth_required` before any request leaves. Arguments, headers, and programs never reach the mapping.

### Team pools

Every person configures plain `/mcp`, and their sign-in selects their one
pool, so one client configuration serves every team. Pools never union: a
person whose reach fits no pool gets their own. An agent's pools never change
where a person's `/mcp` routes. Static lists can be built with ordinary code:

```ts
const engineering = ["engineer-id"];
const marketing = ["marketer-id"];
createConnecta({
  auth: cloudflareAccessAuth(),
  maintainers: ["owner-id"],
  pools: {
    engineering: { tools: ["issues", "campaigns.list"], members: engineering },
    marketing: { tools: ["campaigns", "issues.search"], members: marketing },
    reporting: { tools: ["issues", "campaigns"], readOnly: true, members: ["analyst-id"] },
  },
  connectors: [issues, campaigns, billing], executor,
  readOnly: false, // required: true refuses every write call
});
```

Engineering gets every `issues` tool and only `campaigns.list`; neither team
gets `billing`, which only the owner's plain `/mcp` serves. A human team pool
and an agent tier are separate pools sharing a tool-list constant
([pool layout](#organizing-an-agents-pools)).

How catalog changes affect an exact `connector.tool` in a pool:

- A new name is excluded until reviewed and added.
- A removed or renamed name is unreachable, warned when the scoped view reads
  the catalog.
- A stored write verdict keeps it in the pool; `call_tool` refuses it and write
  paths take over.
- A schema change alone does not revoke it, unless it breaks a reviewed digest:
  then it is a write.

Names imply no safety. Review schemas, annotations, and downstream behavior
before changing lists or upgrading providers; remote catalogs can drift without
upgrades (fresh cached facts are classified against the current review on
every read), and downstreams can change behavior while keeping read-only
annotations. Connecta enforces loaded declarations, not the absence of side
effects, and restricted downstream credentials do not replace pools. Failed
remote loads are errors, not empty catalogs; a transient first-page listing
failure may serve complete facts from the same auth partition for five minutes
after expiry, never after a pagination, permission, or auth failure.

### Connector members

A connector may list who sees it. `members` takes the same references as a
pool's `members` and narrows MCP endpoint access without ever widening it:

```ts
createConnecta({
  auth: clerkAuth({ publishableKey, secretKey }),
  readOnly: false,
  publicUrl: "https://connecta.example.com",
  storage,
  accessTokens: accessTokens(storage),
  ui: operatorUi(),
  vault: encryptedCredentialVault(storage, credentialKey),
  maintainers: ["user_operator"],
  agents: ["assistant"],
  pools: {
    team: { tools: ["crm", "tickets", "notes_alice", "notes_bob"], members: ["user_alice", "user_bob", "user_carol"] },
    "assistant-alice": { tools: ["crm", "notes_alice"], members: ["agent:assistant"] },
  },
  connectors: [
    crm,
    tickets,
    // Alice's own account, held as shared auth: Alice and her assistant pool only.
    remoteMcp("notes_alice", {
      url: "https://notes.example.com/mcp",
      auth: { type: "oauth", clientMetadataUrl: "https://notes.example.com/oauth/clients/alice.json" },
      members: ["user_alice", "agent:assistant"],
    }),
    remoteMcp("notes_bob", { url: "https://notes.example.com/mcp", auth: { type: "oauth", clientMetadataUrl: "https://notes.example.com/oauth/clients/bob.json" }, members: ["user_bob"] }),
  ],
  executor,
});
```

This assumes Notes supports CIMD and each metadata document lists its Connecta
callback URI; for pre-registered clients see
[client registration](#downstream-oauth-client-registration). Everyone in
`team` reaches `crm` and `tickets`; only Alice also sees `notes_alice` and only
Bob `notes_bob`.

- **Options.** `members` is optional on `remoteMcp()`, `api()`, every
  maintained provider, and a custom `Connector`. Omitted, the connector is
  visible to everyone its endpoints admit.
- **People** see it only when listed, matched as pool membership is, and only
  through a pool that lists it; `members` grants no pool.
- **Maintainers** get no bypass on MCP endpoints: one the list omits does not
  see the connector at plain `/mcp` or in any pool, and their
  `permissions.use` reads `false`. They keep the operator catalog (`/ui/data`,
  `/ui/connectors/<id>`, the matrix) and shared credential and OAuth
  administration for every connector, so they can connect a shared account
  someone else uses. An open deployment's anonymous caller is no maintainer:
  its catalog omits the connector.
- **Agents** see it only when `"agent:<name>"` is listed, and only in pools
  listing both; a list of people alone hides it from every agent. Listing an
  agent on an `authScope: "personal"` connector fails construction.
- **Absence.** A caller the list omits meets a connector that does not exist on
  every MCP surface: search, describe, skills, endpoint facts and
  instructions, both call tools, both code tools (a guessed address fails
  `unknown_address`), native pool tools, `authorize_connector`, and resource
  reads.
- **Management.** A personal connector's own account is managed only by a
  person the list admits, on their own partition. A pool member it omits gets
  the unknown-connector 404 from `/ui/oauth/<id>` and `/ui/credentials/<id>`, a
  maintainer it omits 403. Connect links and callbacks re-check the rule.
- **Member page.** `/ui/api/config` omits the connector for a member the list
  omits, including from each pool's `tools` and `writes`.
- **Activity.** A maintainer the list omits reads none of the connector's rows:
  timeline, last-call overlay, and operations that touched it.
- **Health.** Public `/health` neither counts a connector with `members` nor
  includes its call counters in `admission.downstreamCalls.aggregate`.
- **Construction** throws a `ConfigError` naming `Connector("<id>").members`
  for a non-array or empty list; a malformed, ambiguous, repeated, or unknown
  reference; an agent on a personal connector; a self-hosted OAuth client
  metadata document (register with `auth.client` or `auth.clientMetadataUrl`
  instead, since the public metadata path would name the connector); and a
  shared OAuth connector whose list names no maintainer on a deployment
  without `ui`, since nobody could connect it. The factories refuse a
  non-array or empty list too. A list may mix people and agents.
- `describeConfig()` lists each connector's resolved `members` in declaration
  order, omitted when unset.

Listing a person does not give them the connector's tools in a pool that omits
them, and a pool's `readOnly` still applies.

## Pools

A pool is a named slice of the deployment served to its members: people at
plain `/mcp`, agents at `/agent/<pool>`. Private remote catalog cache entries
stay partitioned by the admitted pool.

```ts
createConnecta({
  storage,
  accessTokens: accessTokens(storage),
  publicUrl: "https://connecta.example.com",
  auth: clerkAuth({ publishableKey, secretKey }),
  readOnly: false, // required; pools without their own readOnly inherit it
  maintainers: ["user_owner"],
  agents: ["calendar-bot"],
  pools: {
    support: {
      tools: ["tickets", "notes.search_pages", "notes.fetch_page"],
      skills: ["team"], // ids from the deployment's skill sources
      members: supportTeam,
      description: "Support tools: tickets and two notes reads. Ask a maintainer for anything else.",
    },
    calendar_bot: { tools: ["calendar.create_event"], members: ["agent:calendar-bot"] },
    reporting: { tools: ["tickets", "notes"], readOnly: true, members: analysts },
    triage: {
      tools: ["tickets", "notes", "crm"],
      readOnly: true,
      writes: ["tickets.add_comment"],
      unlisted: ["crm"],
      members: ["agent:calendar-bot"],
    },
  },
  connectors, executor,
});
```

- **Scope.** A pool's `tools` and `writes` are the upper bound for its members,
  narrowed by connector `members`, identity and owner rules, and write policy.
  Entries are exact connector ids or `connector.tool` addresses, never
  wildcards; a missing live tool is unreachable and warned once while in a
  bounded 1,024-entry FIFO.
- **Refusal.** A person in no pool at `/mcp`, a non-member agent, and an
  undeclared pool get an identical 404 status, body, and headers, after auth.
  The log records `not_maintainer` at `/mcp` and `not_pool_member` or
  `pool_not_declared` at `/agent/<pool>`. Pool names are not anonymously
  enumerable. Every `/mcp/<anything>` path answers the MCP 404 before auth.
- **Agents** reach their pools only at [agent endpoints](#agent-endpoints).
- **`surface`**: `"meta"` (default) serves the meta-tools; `"native"` lists the
  pool's downstream tools directly, and may set `executeCode: false` to serve
  `read_result` instead of `execute_code`. See the
  [native tool surface](./meta-tools.md#native-tool-surface).
- **`description`**: plain text telling the model what the endpoint is for,
  placed before the rest of a member's MCP instructions; a maintainer at plain
  `/mcp` and a pool without one get none. It grants, hides, and refuses
  nothing, and changes no tool or tool description. After trimming it must be 1 to 500 UTF-16 code units of
  one line, with no C0 or C1 control characters, U+2028, or U+2029.
- **`authElicitation`** (inherits the deployment's, default `true`): `false`
  returns connector authorization as an explicit handoff instead of an MCP URL
  elicitation ([authorization recovery](./meta-tools.md#authorization-recovery)).
- **`writes`**, only on connectors the pool serves read-only: exact
  `connector.tool` addresses served as writes, in scope without also appearing
  in `tools`; an entry whose tool classifies as a read is a read grant. See
  [writable and read-only endpoints](#writable-and-read-only-endpoints).
- **`unlisted`**: connector ids that endpoint facts mark `unlisted: true`, so a
  client such as `connecta-eve` keeps them off its model's roster. It is not
  access control: they stay callable, and search, code, and Connecta's own
  instructions still name them.
- **`skills`**: ids of the deployment's
  [skill sources](./meta-tools.md#deployment-skill-sources) the pool sees.
  Without it the pool sees none; a maintainer at plain `/mcp` and an open
  deployment's anonymous caller see every source. A skill outside the view
  answers as unknown.
- **`owner`**: a Workspace address for agent pools
  ([pool owners](#pool-owners-for-google-workspace)).
- **Discovery.** People pools need no discovery setup: Clerk's challenge and
  resource are always plain `/mcp`'s, and Cloudflare Managed OAuth is
  application-level. Agent pools publish no protected-resource metadata.

Construction refuses malformed names and options, unknown connectors, empty
pools, invalid membership (above), a `readOnly` neither boolean nor list, an invalid `owner`
or `description`, and addresses absent from an `api()` static catalog; `writes`
empty, on a connector the pool serves writable, or naming a bare connector, a non-address, an
unknown connector, or a tool absent from an `api()` static catalog; a `readOnly` list or `unlisted` empty, repeated, or outside the pool's `tools` and
`writes`; and `skills` that is not a non-empty array of distinct configured
source ids. Each `ConfigError` names the pool. Remote catalogs are checked at
lazy load.

With no inbound adapter, plain `/mcp` serves one anonymous, non-interactive
identity every
connector `members` do not withhold, construction warns that any caller can
invoke every shared connector, no pool admits a person, and every agent
endpoint answers the machine-only 401.

### Agent endpoints

`/agent/<pool>` is where agents use a pool, on Node and Workers alike. Behind
Cloudflare Access it is the path the
[agent bypass](./deploying.md#agent-endpoints-behind-cloudflare-access) exempts,
so an agent sends one credential.

- **Path.** Only a raw pathname byte-equal to `/agent/` plus a pool name
  (`[a-z0-9_-]+`) is an agent endpoint. Any other path that starts with
  `/agent` once escapes are decoded, case folded, and slashes collapsed
  (`/AGENT/x`, `/%61gent/x`, `//agent/x`, `/agent/x/y`, `/agentx`) gets the pool
  404 before admission or auth, so a path Access bypasses never reaches a human
  route. The query string is not matched.
- **Auth.** Only the built-in `cta_` and configured Vercel workload adapters
  run. Clerk and Access never run; `ctx.access`, cookies, Clerk handshake
  parameters, `Cf-Access-Jwt-Assertion`, and Access service headers are
  ignored. A missing, malformed, unknown, revoked, or unaccepted credential gets
  401 with `WWW-Authenticate: Bearer` and no `resource_metadata`.
- **Membership.** A non-member agent, a pool listing no agents, and an
  undeclared name get the identical pool 404 after auth. Unauthenticated
  callers get the same 401 for declared and undeclared names.
- **Discovery.** `/.well-known/oauth-protected-resource/agent/<pool>` is the
  ordinary 404.

With Clerk, public protected-resource metadata is served at
`/.well-known/oauth-protected-resource` and
`/.well-known/oauth-protected-resource/mcp`, without authenticating callers;
without an adapter that serves metadata, those paths have no Connecta
document.
Result handles, auth-elicitation continuations, and downstream-input
continuations are bound to the pathname and admitted pool that minted them:
paging re-admits the caller there, a handle never crosses between plain `/mcp`
and an agent pool or between pools, and a membership change or a missing
binding fails it closed.

With `ui` mounted and no inbound adapter, a request without `Authorization`
can read the operator catalog (`/ui/data`, `/ui/connectors/<id>`), and
`GET /ui/api/config` answers `role: "maintainer"` with pool owners `null`.
These anonymous reads use the management view and can disclose restricted
shared connectors that plain `/mcp` withholds; the role confers no activity,
credential, or token authority ([operator contract](./operator-ui.md#operator-data-contract)).
With inbound auth, a maintainer gets the management view, a pool member their
own config view, and an authenticated person outside the roster a private
JSON 404; failed authentication keeps its own refusal, and management verbs
apply their own permission checks. The public HTML shell
carries no catalog data.

### Writable and read-only endpoints

The deployment's required `readOnly` (`true` or `false`) sets plain `/mcp` for
maintainers; a pool inherits it unless it sets its own, in either direction,
and a person at plain `/mcp` gets their pool's. On a writable endpoint,
`call_destructive_tool` and programs write, and the MCP client decides what to
approve. On a read-only endpoint, search and describe list write tools with
`callable: false`, and `call_tool`, `call_destructive_tool`, and program writes
are refused with `read_only_endpoint` before validation or dispatch. Reads,
including reads through `call_destructive_tool`, still run.

A pool's `readOnly` may instead list connector ids it reaches. It is then
writable, whatever the deployment's `readOnly`, except on those connectors,
which it serves read-only: reads run, including ones a vendor adds later.

A pool may name exact writes in `writes` on connectors it serves read-only:
every connector under `readOnly: true`, the listed ones under a list. Its
endpoints then present as writable, as a pool with a list does
(they list `call_destructive_tool`, annotate `execute_code` as a write, list
`execute_read_code` where a writable endpoint would, and report
`readOnly: false`). A granted write runs
through `call_destructive_tool`, programs, and a native pool's own write tool,
never through `call_tool` or a read program. Every other write on those
connectors is listed with
`callable: false`, absent from native tool lists, and refused with
`read_only_endpoint` before validation or dispatch, including writes a vendor
adds later. An address in
`tools` grants no write there; only `writes` does. A connector's
own `readOnly: true` still refuses its writes.

```ts
pools: {
  assistant: {
    tools: ["crm", "tickets", "notes"],
    readOnly: ["tickets", "notes"],
    writes: ["tickets.add_comment"],
    members: ["agent:assistant"],
  },
},
```

Changing only `readOnly` changes no guide or resource visibility, so authored
guides may name writes the caller cannot invoke.

### Pool owners for Google Workspace

An agent has no Workspace account. On a Workspace connector (`gmail()`,
`drive()`, `sheets()`, `slides()`, `forms()`, `docs()`, `meet()`, `people()`,
`calendar()`) whose `subject` is a mapping function, the caller decides whose
account a call opens:

- A person, in any pool, acts as their own account through the mapping; a pool
  `owner` never applies.
- An agent acts as its pool's `owner`, resolved before the mapping, which never
  sees the agent.
- An agent in a pool without an `owner` gets nothing: the connector is absent,
  as a personal connector is (search, describe, skills, and discovery omit it,
  `authorize_connector` answers "Unknown connector", and a call fails
  `unknown_address`).

This applies to delegation mode only. A Workspace connector in OAuth mode
(`{ oauth, authScope }`) has no subject, ignores owners, and follows its
`authScope` like any [`api()` OAuth connector](#downstream-oauth-on-api).

`owner` is a Workspace email address, checked at construction and listed in
`describeConfig()` (`null` when unset). `/ui/api/config` serves it only to an
authenticated maintainer; everyone else reads `null`. Core copies it from the
pool the request was admitted through; no argument, header, or program can
change it, and the `auth_required` message never names an address. One
`gmail()` then serves a pool per person:

```ts
const team = [
  { handle: "alice", id: "user_alice", email: "alice@example.com" },
  { handle: "bob", id: "user_bob", email: "bob@example.com" },
];
createConnecta({
  publicUrl: "https://connecta.example.com",
  auth: clerkAuth({ publishableKey, secretKey }),
  storage,
  accessTokens: accessTokens(storage),
  readOnly: false,
  maintainers: ["user_alice"],
  agents: ["assistant"],
  pools: Object.fromEntries(
    team.map((person) => [
      `assistant-${person.handle}`,
      { tools: ["gmail", "drive"], owner: person.email, members: ["agent:assistant"] },
    ]),
  ),
  connectors: [
    gmail("gmail", { purpose, serviceAccount, subject: (who) => emailOf(who.principal?.id) }),
    drive("drive", { purpose, serviceAccount, subject: (who) => emailOf(who.principal?.id) }),
  ],
  executor,
});
```

The agent harness, not the model, picks the pool for each turn, which is what
keeps one person's mailbox from another's. Personal agent pools list only the
agent. A shared-auth connector holding a user's own account runs as that
account for every admitted agent ([personal pools](#organizing-an-agents-pools)).

A fixed `subject` address is the deployment's shared account for every caller
who can reach the connector, anonymous callers on an open deployment included,
and pool owners do not apply. To restrict it, configure inbound auth and bound
visibility with pools and connector `members`.

### Organizing an agent's pools

Use this layout for every agent's pools. It gives a chat no more than
everyone in it is cleared for, and gives each person's own accounts to the
agent only when that person is the one talking, all over one connection.

**The pools**

1. **One connection per agent.** Each agent has exactly one Connecta
   connection, and its client (the harness, never the model) chooses the
   pool's URL for each turn. Never mount a second Connecta connection beside
   it: the model would get two sets of meta-tools, and `execute_code` cannot
   join results across connections. The agent's one `cta_` token works on
   every pool that lists it.
2. **Tiers.** An agent's tiers are agent-only pools ordered from least to most
   capable: recommended `<agent>` for the lowest and `<agent>-<tier>` above it
   (`assistant-team`, `assistant-leads`). An agent with one tier uses it as the
   lowest. Tiers never hold per-user connectors and never set an `owner`.
3. **Personal pool `<agent>-<user>`** serves the highest tier that user is
   cleared for plus that user's own connectors. Use it only in a one-on-one
   with that user. `<user>` is a short, stable handle you choose (`alice`),
   never a provider id, principal id, or address. Keep personal pool names
   distinct from tier names: with the recommended names, no handle may equal a
   tier suffix. Pool names match `[a-z0-9_-]+`.
4. **Nest by spreading tool lists.** Define each tier's `tools` once, as a
   constant that spreads the tier below it, and spread a user's highest tier
   into their personal pool's `tools`, so a change to a tier reaches every pool
   above it. Spread tool lists, not whole pools: `members`, `readOnly`,
   `owner`, `writes`, and `unlisted` belong to each pool.
5. **`owner` is the user's Workspace address.** Set `owner` on
   `<agent>-<user>` to that user's Google Workspace email address, checked at
   construction; it makes Workspace connectors act as that user for the agent
   ([pool owners](#pool-owners-for-google-workspace)). Tiers have no owner, so a
   Workspace connector with a mapping `subject` is absent for the agent there.
6. **A user's own account is its own connector id.** Agents have no
   principal, so `authScope: "personal"` connectors never appear for them.
   Give each user's account its own shared-auth connector id that a maintainer
   connects once (`notes_alice`, `notes_bob`), set
   `members: ["agent:assistant"]`, and list it only in that user's pool
   ([connector members](#connector-members) covers restricted shared OAuth).
   Google Workspace is the exception: one connector whose `subject` is a
   mapping function, with each personal pool's `owner` choosing the account.
7. **Where each connector goes.** A shared connector (the deployment's
   account, a fixed-subject Workspace connector included) goes in the lowest
   tier whose entire audience may use it, and so reaches every tier above:
   billing restricted to leads goes in the leads tier. Per-user connectors and
   the mapping-subject Workspace connectors the agent uses go only in personal
   pools.
8. **Changes stay in config.** A new account for a user adds its connector,
   with `members: ["agent:assistant"]`, to that user's pool `tools`. A new user
   adds one `<agent>-<user>` pool. A new tier adds one pool, one constant, and
   its place in the harness's tier list.
9. **Personal pools list only the agent.** An `<agent>-<user>` pool lists only
   `"agent:<agent>"`, with or without an `owner`; mixed membership throws
   `ConfigError` at construction. A person's own use goes through plain `/mcp`,
   which serves their one people-only pool.
10. **People use separate team pools.** A tier is never a human team pool.
    Define `teamTools` once and use it for `team`, with people in `members`,
    and for `assistant-team`, with only the agent. People open plain `/mcp`,
    which serves them `team`; the agent opens `/agent/assistant-team`. A person
    belongs to at most one pool and a maintainer to none, and every person
    listed must be cleared for every shared connector in their pool. The human
    pool may also list Workspace mapping connectors and `authScope: "personal"`
    connectors, on which each person acts as themselves; keep them out of
    tiers, where they are absent for agents.
11. **One pool holds reads, exact writes, and code-only connectors.** A
    mostly read-only tier sets `readOnly: true`, lists whole connectors in
    `tools`, and names each write it may make in `writes`; never split those
    writes into a second pool. Connectors only the agent's own code calls go
    in the same pool's `unlisted`, which keeps them off the model's roster
    while they stay callable at the same endpoint.

**Choosing the pool each turn**

The harness decides which pool a turn uses, from its own verified view of
the chat: the platform's sender and participant ids, never names or claims in
message text, and never the model. Connecta checks only that the agent is a
member of the pool it opens. The agent's one token opens every pool that
lists it, so clearance is enforced nowhere but the harness.

- In a one-on-one with a user who has a personal pool, use that pool.
- Otherwise, use the most capable tier that everyone present is cleared for.
  Everyone present means every participant who can read the reply, people and
  other bots, not only the sender.
- If anyone present is unknown to the harness, or it cannot verify who is
  present, use the lowest tier.
- A scheduled run uses the tier of the audience that will read its output, by
  the same rule; with no audience, the lowest tier.
- Choose again on every turn. Someone joining a chat lowers its tier from the
  next turn.

**The lowest tier.** The first pool in the harness's tier list is the
fallback (recommended name: `<agent>`), so make it safe in front of anyone
who can reach the agent. Where unknown people can, make it a guest tier:
`readOnly: true`, with exact `connector.tool` addresses for the reads guests
may use. A new downstream tool then never appears there, and no write runs.
The tier above spreads the guest list and adds whole connectors.

```ts
import type { GoogleWorkspaceOptions } from "@zackbart/connecta/providers/gmail";

const agent = "agent:assistant";
// Tiers, lowest first. Each tier's tools spread the tier below.
const guestTools = ["crm.search_contacts", "tickets.list_tickets"];
const teamTools = [...guestTools, "crm", "tickets"];
const leadsTools = [...teamTools, "billing"];

const emailOf = (id?: string) => (id === "user_alice" ? "alice@example.com" : undefined);
const workspace: GoogleWorkspaceOptions = {
  purpose: "Mail and files of the person in a one-on-one",
  serviceAccount,
  subject: (who) => emailOf(who.principal?.id),
};

createConnecta({
  publicUrl: "https://connecta.example.com",
  auth: clerkAuth({ publishableKey, secretKey }),
  storage,
  accessTokens: accessTokens(storage),
  readOnly: false,
  maintainers: ["user_operator"],
  ui: operatorUi(),
  vault: encryptedCredentialVault(storage, credentialKey),
  agents: ["assistant"],
  pools: {
    // Lowest tier and fallback: reads guests may use.
    assistant: { tools: guestTools, readOnly: true, members: [agent] },
    // Same reach, separate membership: people and the agent each have a pool.
    team: { tools: teamTools, members: ["user_alice", "user_bob"] },
    "assistant-team": { tools: teamTools, members: [agent] },
    "assistant-leads": { tools: leadsTools, members: [agent] },
    // Each personal pool spreads its user's highest tier.
    "assistant-alice": {
      tools: [...leadsTools, "notes_alice", "gmail", "drive"],
      owner: "alice@example.com",
      members: [agent],
    },
    "assistant-bob": {
      tools: [...teamTools, "notes_bob", "gmail"],
      owner: "bob@example.com",
      members: [agent],
    },
  },
  connectors: [
    crm,
    tickets,
    billing,
    // Shared auth: a maintainer connects each user's own account once.
    remoteMcp("notes_alice", { url: "https://notes.example.com/mcp", auth: { type: "oauth", clientMetadataUrl: "https://notes.example.com/oauth/clients/alice.json" }, members: [agent] }),
    remoteMcp("notes_bob", { url: "https://notes.example.com/mcp", auth: { type: "oauth", clientMetadataUrl: "https://notes.example.com/oauth/clients/bob.json" }, members: [agent] }),
    gmail("gmail", workspace),
    drive("drive", workspace),
  ],
  executor,
});
```

This example assumes Notes supports CIMD and each metadata document lists its
corresponding Connecta callback URI. See [client registration](#downstream-oauth-client-registration)
for pre-registered clients. The maintainer connects these grants in the UI
Connection tab. Alice is cleared for leads and Bob for team. The agent's client picks the
pool from who is present, for example:

```ts
// Lowest first. A person's tier is an index into this list.
const tiers = ["assistant", "assistant-team", "assistant-leads"];
const people: Record<string, { tier: number; handle?: string }> = {
  "<alice's sender id>": { tier: 2, handle: "alice" },
  "<bob's sender id>": { tier: 1, handle: "bob" },
};

// `verifiedParticipants`: everyone who can read the reply, other than the
// agent, from the platform's ids; undefined when the harness cannot verify it.
function poolFor(turn: { isDirect: boolean; verifiedParticipants?: string[] }) {
  const present = turn.verifiedParticipants;
  if (!present?.length) return tiers[0];
  const known = present.map((id) => people[id]);
  if (turn.isDirect && present.length === 1 && known[0]?.handle) {
    return `assistant-${known[0].handle}`;
  }
  return tiers[Math.min(...known.map((person) => person?.tier ?? 0))];
}
const url = `https://connecta.example.com/agent/${poolFor(turn)}`;
```

A chat with Alice and Bob gets `assistant-team`; add an unknown guest and it
gets `assistant`, even if the platform marks the chat as direct. Rule 9 is
why each personal pool lists only the agent: people act as themselves only
through a Workspace mapping, and a shared-auth connector such as
`notes_alice` acts as Alice for whoever the pool admits.
Rule 10 gives Alice and Bob a separate `team` pool sharing `teamTools`;
`poolFor` selects only agent pools and its tier selection stays the same.

## Shared and personal auth

Connector auth defaults to `authScope: "shared"`: its credential, OAuth state,
tokens, and connector storage belong to the deployment. Private remote catalog
cache entries still include the admitted principal and pool, so shared
credentials never allow cross-principal or cross-pool cache reuse; public
entries need a downstream `cacheScope: "public"` declaration, hold only
intake-redacted successes, and are keyed by connector configuration. Set `authScope: "personal"` when every person needs
their own downstream account:

```ts
remoteMcp("crm", { url: "https://crm.example.com/mcp", authScope: "personal",
  auth: { type: "oauth" } });
```

A personal connector is absent, not refused, for any request without a stable
namespaced principal. Its connector storage, vault records, OAuth grants, and
observed result shapes are partitioned per principal under an opaque SHA-256
key, and its catalog cache per owner, pool, credential, and OAuth epoch. Keep
namespaces and principal ids stable: changing either selects different
partitions. `remoteMcp()` refuses literal `auth: { type: "headers" }` as
personal, since its secret is in deployment code.

## Downstream OAuth state at rest

An OAuth remote MCP connector sends an access token on every passive MCP
request (handshake, catalog, tool call), even to a server that accepts
anonymous requests, whatever provider replaces the SDK's. Without a token,
Connecta returns OAuth recovery before sending; a write refused this way
counts as failed, without reconciliation, and one that may already have left
stays unknown and is never replayed. Only an explicit authorization
start may probe the endpoint without a token, for its challenge, never to call
a tool.

Each owner of an OAuth connector (the deployment when shared, each principal
when personal) has one grant record in the connector's storage, or its
[grant owner's](#one-grant-for-several-connectors): the live epoch, one
authorization server's client registration, tokens, and discovery. Each
consent has a flow record holding its PKCE verifier and consent URL for
fifteen minutes; the `state` itself is stored nowhere outside that URL.

**With a vault**, the grant body and each flow's binding, consent URL, and
verifier are sealed with AES-GCM, authenticated to their connector, owner
partition, record, and epoch, so ciphertext moved anywhere else does not open.
Anything that fails to open (tampered, or under a rotated key) reads as
absent: `auth_required` and a logged warning. The epoch, timestamp, and state
digest stay plaintext and authenticate nothing. A plaintext body is sealed in
place on first read. `createConnecta` throws when a configured vault lacks
`seal` or `open` and any connector has `startAuth`; use
`encryptedCredentialVault(storage, key)` or add both methods.

**With no vault, the guarantee is narrower.** Nothing is encrypted at rest:
the grant body and PKCE verifier are plaintext, and a configured URL's path can
appear in them. The flow record stores no consent URL, and neither it nor its
unkeyed discovery digest keeps URL userinfo, query, or fragment. Browser connection through Connecta needs interactive
Clerk or Access and a vault with `signOAuthHandoff` and `verifyOAuthHandoff`,
so only direct adapter flows run without one; there, a repeated unforced start
mints a fresh consent instead of returning the pending one (earlier links stay
valid until their epoch ends), and a change
confined to a URL's query or fragment does not fence a pending consent. Use a
vault wherever stored OAuth state must be protected.

The grant stores `expiresAt`, the token's `expires_in` counted from just
before its token request was sent, so a slow answer never extends it; `0`
expires at issuance. It is written, replaced, and dropped with its tokens and
never added on read, so a grant whose token response carried no valid
`expires_in` has none and is refreshed only after a 401 until a later token
write supplies one.

A grant stored only in a layout older than layout 3 reads as unauthorized, with
a warning naming the layout; reconnect it, and see the
[support floor](./upgrading.md#support-floor).

## Starting, restarting, and disconnecting

Every grant write is a compare-and-set against exactly the record it read, and
every flow (connect attempt, `api()` call or start, callback) is bound to the
epoch it began in. Once another epoch is live, the flow's reads fail, its
writes land nowhere, and it fails retryable `unavailable`: "authorization changed while this
request was in flight; try again". Restart replaces the epoch and grant;
Disconnect fences the old grant at once. Both then delete consents whose epoch
is no longer live, and any left behind cannot complete. Account-checked `api()`
grants reconnect differently ([allowed accounts](#allowed-accounts-on-api-oauth)).

`POST /ui/oauth/<id>` takes a `mode`:

- No mode, or `?mode=restart`: issues a signed `/connect/<id>` link requesting a
  fresh epoch. Nothing starts downstream until the verified browser visits it.
- `?mode=continue`: issues a link that, at the visit, reuses a recent pending
  consent or begins authorization in the current epoch.
- `DELETE /ui/oauth/<id>`: disconnects and invalidates the cached catalog, even
  if the browser leaves.

`GET /connect/<id>?h=...` verifies the signed handoff and, once signed in,
browser identity, connector visibility, and management permission. With the UI
mounted and a maintainer signed in, it hands off to `/connectors/<id>?h=...#auth`
without consuming the link; the Auth tab continues with `start=1`, which
repeats verification, consumes the link, and calls `startAuth`. Without the
UI, or for a pool member, the visit starts consent directly.

`authorize_connector` issues the same link, carrying `force`. On hosts without
URL elicitation, on endpoints with `authElicitation: false`, on hosts that hide
URL elicitation, and after a declined or cancelled elicitation, auth failures
from calls, programs, and search or describe carry the same handoff
([authorization recovery](./meta-tools.md#authorization-recovery)); give it to
the user or operator. Each call or program run shares at most one handoff per
connector, and errors never request a forced restart. Links expire after
fifteen minutes, are bound to the initiating user and owner, check the origin,
and work once in a browser. Minting a link stores no nonce and starts no
consent. With the UI mounted, explicit `POST /ui/oauth/<id>` actions return a
link already carrying `start=1`. Status reads
never call `startAuth` or expose the provider's consent URL. A UI start
answers `{ state: "auth_required", authorizationUrl }` with a Connecta URL.
Continue hands back the latest consent only while it is unclaimed, in the live
epoch, under ten minutes old, and names the grant's client. The cached catalog
survives only when an unforced visit reuses that consent or finds the
connection healthy; Restart always invalidates it, and registers for the current callback URL
after `publicUrl` changes; Continue trusts the stored registration.

For `remoteMcp()` OAuth, the stored grant decides whether a connection is
connected, not whether the downstream answers (some servers list tools without
credentials and challenge only `tools/call`):

- **Disconnected:** status `auth_required` without asking the downstream; an
  unforced start replaces the epoch, then proceeds as for no tokens.
- **No tokens:** status `auth_required`, and tokenless MCP requests are refused
  locally. An unforced start connects first, so a 401's `resource_metadata`
  starts consent; a downstream that answers without credentials still gets
  consent, discovered from RFC 9728 metadata at the configured URL's well-known
  locations.
- **Tokens:** status and unforced starts connect; `ok` when healthy, or
  `auth_required` when a 401 needs consent.

A start without a challenge runs the SDK flow for a 401 without
`resource_metadata` and sends nothing further to the MCP endpoint. A passive
status check or call earlier in the same request scope does not prevent an
explicit start from starting consent in the connection's original epoch. A
call never starts consent. A call's 401 naming per-tool metadata, such as
`/.well-known/oauth-protected-resource/<tool>`, renews through it when the
grant holds no discovery, provided that URL shares the connector URL's origin
and its metadata names the configured resource. When renewal is refused, the
grant loses its tokens and the next start hands out consent. Restart
(`force: true`) removes the tokens first.

### Consents and callbacks

A start stores its flow record before the grant's pointer to it; a reset that
replaced the epoch in between fails the start and removes the record, so no
start hands out a consent its callback could not complete. A callback finds
its consent by the `state`'s digest and binds to the
consent's epoch, issuer, client, token endpoint, and discovery; a supplied
RFC 9207 `iss` must equal the consent's issuer. It then claims the consent by
compare-and-set, so of duplicate callbacks exactly one proceeds and the rest
send nothing and get the flat 400 for a used link. After the claim it re-reads
the live grant and checks its issuer, client, token endpoint, and discovery
against the consent before sending the code: a reset published before that
read fails the callback with nothing sent, and one racing the send makes the
grant refuse the returned tokens, which costs one more consent. The claim is
spent whatever the exchange's outcome and the code is never sent twice. A
refused code invalidates only the client or tokens the callback found, never
what another flow wrote, and a delayed duplicate never retires a newer consent.
Direct `finishAuth` and a PKCE-less `api()` exchange claim only the consent
their `state` names, even after a separate `verifyState`. Both built-in `finishAuth` adapters require `callbackParams` with a
nonempty `state`, even without PKCE; a missing state is refused before
discovery, registration, or token dispatch.

Disconnect removes the grant and fences its epoch first. When the removed
grant's stored server metadata advertises a revocation endpoint, Connecta makes
one RFC 7009 request to that same issuer with the same client, revoking the
refresh token when present, otherwise the access token. It never rediscovers
an issuer for this. The endpoint must be HTTPS (HTTP only for loopback
development), must pass the [advertised-URL rules](#urls-a-downstream-advertises),
is never redirected, and has its own twenty-second deadline; no provider
response text is read. A refusal, timeout, network failure, or unsafe
destination still leaves the local grant removed, and the route answers 200
`{ state: "auth_required", code: "oauth_revocation_failed" }` and logs that
code: revoke the grant in the provider's console if that matters. Without an
advertised endpoint, Disconnect sends nothing; repeating Disconnect never
retries; Restart never revokes. Static `api()` OAuth revokes the same way when
configured with `revocationEndpoint`.

## Refreshing before expiry

A call refreshes the grant before sending a token within 60 seconds of its
`expiresAt`; a token that lives under a minute, or arrives expired, is
refreshed once per call. The renewal is the same coordinated refresh a 401
starts, so concurrent callers and isolates spend one refresh token between
them. It happens at three points:

- The invocation's authorization check, for every `call_tool`,
  `call_destructive_tool`, and program call. A failed renewal fails the call
  before anything is sent: `downstream_oauth_required` (or retryable
  `unavailable` for a waiter deadline), with no `writeOutcome` and no
  `reconciliationRequired`.
- `remoteMcp()`'s `callTool` on a reused client whose token has come due; a
  failure ends the call before `tools/call` is sent, and a call already
  entered reports it as the invocation reports any failure after entry.
- `api()`'s `ctx.oauth.fetch`, before each request; a failure is thrown into the
  handler, which may already have sent other requests, so a write keeps the
  invocation's conservative outcome.

Status, listing, discovery, the operator UI, and `authorize_connector` never
renew a token, and nothing renews in the background. A token renewed in a
request is reused there until its stored expiry (a token already expired on
issue, for the next check only), and a caller holding a token another request
already rotated adopts that rotation instead of redeeming again. Revocation can still draw
a 401 ([refresh failures](#refresh-failures)).

## Refresh failures

A refresh token is spent the moment its request is dispatched, and Connecta
never sends it again while that dispatch is unresolved: before sending, it
records the token's fingerprint in shared storage, and every later refresh in
any isolate or epoch is refused for a fingerprint that is outstanding or
ambiguous. A resolved fingerprint is reused only in the same epoch after a
committed success, or by a later consent whose code exchange observed that
exact resolution; a consent that completed before the resolution cannot reuse
it. A transient storage failure before dispatch sends nothing and leaves the
grant usable, so the refresh can be retried. Spent records have **no TTL**,
hold no token, and survive completion, Restart, Disconnect, and epoch sweeps.
Copy them when migrating storage. A custom shared store must expire records on
a storage-owned clock, as SQLite and D1 do inside each statement.

Outcomes after dispatch:

- **Valid tokens committed:** waiters receive them. A vendor that returns the
  same refresh token can use it for the next refresh only after this success.
- **Definitive failure** (any 3xx; a provider refusal, 5xx, 408, 425, or 429
  carrying no access or refresh token field; a 2xx that fails token validation
  and carries a string OAuth `error`; or a commit that cannot land after its
  retries): the fingerprint is resolved,
  `auth_required`, and the failed grant's tokens are conditionally removed.
- **Epoch changed during the commit** (Restart, Disconnect, or a new issuer):
  the response tokens are dropped, the fingerprint is resolved as failed, and
  the newer grant is left intact.
- **Ambiguous** (network or body loss, a malformed or oversized success, a
  deadline, a crash, or a non-redirect failure carrying a token field):
  `auth_required`, the failed grant's tokens are conditionally removed when
  storage answers within the cleanup bound (a stalled store can leave them
  stored, but the fingerprint stays blocked), and the fingerprint is blocked
  for good, even if re-consent returns identical bytes; a late answer never
  turns it resolved. Recover with re-consent that yields a
  different refresh token, or revocation at the provider.

Token-endpoint requests (refresh, code exchange, client credentials, and
revocation) never follow redirects, whatever `remoteMcp()`'s `redirects`
setting; a 3xx is a definitive failure even when its body holds tokens, and a
redirected code exchange cannot resend its code. A refresh request and its
body have 20 seconds; committing the result and cleanup have a separate 20.
Waiting callers wait at most 35 seconds and never past their own deadline; a
waiter deadline returns retryable `unavailable`, keeps the grant, and starts no
consent; a waiter that is cancelled stops waiting at once. Caller cancellation
before the refresh's first durable write is submitted stops it; from
submission on, the caller may leave while the refresh finishes under its own
bounds (on Workers through `waitUntil`), and late preparation never sends.
Only an expired, unsent claim can be taken over, and its old holder then cannot
send. The commit is retried up to 32 times, each checking the live epoch,
issuer, and refresh token; a lost commit answer is recovered by reading the
grant, and uncommitted tokens never reach the SDK. A commit/cleanup deadline
reports `OAuth refresh outcome is unknown` and requires authorization; local
waiters are released without further storage waits, and late storage answers
start no new write. If the dispatching holder dies, its 120-second
storage-owned liveness record expires and a later caller records the outcome
as ambiguous and conditionally discards the old grant; a late response never
restores tokens, and Restart or Disconnect alone never turns a live dispatch
ambiguous. Stored verdicts hold typed facts, never tokens or downstream
text. A 403 during
a dispatched refresh also requires re-consent; permission denials on other
calls keep `provider_permission_denied`. Status reports `auth_required`; calls
report `downstream_oauth_required` with the authorization recovery action.

A 401 never resends a write. When a `remoteMcp()` write draws HTTP 401, the SDK
still refreshes the grant, but the call fails with non-retryable
`connector_call_failed` and an unknown outcome. If the refresh fails, meets a
dead grant, a waiter deadline, or a departing caller, or hands back the token
the API just rejected, the verdict is `downstream_oauth_required`, never
retryable, with `reconciliationRequired`, `writeOutcome: "unknown"`, and a
handoff saying to re-read the target before any fresh call. A read is
refreshed and sent once more. A tool counts as a write when either its
effective classification or its server's hints say so, so a deployment
override cannot make a server-declared write replayable. A write's failure
after possible dispatch is an unknown outcome, non-retryable and without wait
advice; a failure proven unsent keeps its own recovery advice. A direct call
outside an invocation uses the dispatched definition, a reviewed write verdict,
or the tool's hints, and fails closed as a write. A call whose dispatch record
is lost is refused before sending unless active calls for that tool prove it a
read; a write or unproven call fails non-retryable with
`writeOutcome: "unknown"`. Google Workspace uses the
invocation's classification before the HTTP method (without one, GET is a read
and other methods writes): a write-classified GET is never replayed and a
read-classified POST may replay once. Google drops the rejected token for the
next deliberate call and keeps `auth_required` with `writeOutcome: "unknown"`
and the operator handoff; a renewed credential does not establish the write's
outcome, and recovery that hands back the same token renewed nothing.

Refresh and failed code-exchange answers are rebuilt from the OAuth `error`
code with fixed text; downstream descriptions and storage errors never reach
logs.

## Downstream OAuth response bounds

Whole-body downstream OAuth reads stop at a byte bound: a declared
`Content-Length` past it is refused before reading, an undeclared body at the
first chunk past it, and the body is cancelled.

| Step                                                                                  | Bound   |
| ------------------------------------------------------------------------------------- | ------- |
| Discovery: protected-resource metadata, OAuth or OpenID authorization-server metadata | 128 KiB |
| Dynamic client registration                                                           | 128 KiB |
| Token request: code exchange, refresh, client credentials                             | 64 KiB  |
| Google's ID-token signing keys (JWKS), for allowed-account checks                     | 64 KiB  |

The bound follows the OAuth step, never the URL, and applies to every 2xx
answer whatever its `Content-Type`, an event stream bounded as one body, and
to every non-redirect token reply. A discovery or registration error body is
read to at most 64 KiB, so the SDK can still fall back to its next metadata
location; token redirect and revocation bodies are cancelled without a read. A JWKS holds at
most 16 keys and follows no redirect. An oversized answer fails its step with
`OAuthResponseTooLargeError`, a non-retryable `connector_call_failed` naming the
connector and step and quoting none of the body, and nothing is sent after it:
a start returns no consent URL and a callback stores no tokens. A claimed
consent's code is never resent; start a new consent once the server is fixed.
An oversized refresh answer is an ambiguous outcome.

## What a server's errors may say

No authorization, token, registration, or discovery server's text reaches an
agent, and no server's text reaches a log, status message, or activity row at
all: those get payload-free records of classified facts. A failed OAuth flow
names its step, the host of that flow's own last request, and for a refused
registration the status and a registered OAuth `error` code. Google's delegated
token endpoint is treated the same. At the MCP handshake, `tools/list`, and
`tools/call`, an error keeps its text only when it is the request's own abort
reason (checked first), the downstream's JSON-RPC error answer, or the
endpoint's HTTP 4xx refusal; anything else (a parser's, validator's,
runtime's, or non-4xx body's account) becomes the step, host, HTTP status, and
error class. An `api()` handler's failure other than a `ConnectorCallError`
names its tool and class, and an argument mismatch is described from the
reviewed findings, never the validator's sentence. Every withheld error keeps
its classification, and no connector error keeps a runtime, stream, or parser
error as `cause`.

The text that does pass is redacted first. Core removes the request's sent
secrets and submitted private arguments from messages, nested causes and data,
tool results, resource reads, connector guides and downstream skill files,
program returns, logs, and emits, and relayed input prompts, before any of it
reaches an agent, a guest program, a result page, or storage. Redaction runs on
final serialized text and every structured value, before JSON unwrapping,
joining text blocks, trimming, whitespace normalization, number parsing,
extraction, cutting, or paging, so derived titles, previews, summaries, and
sizes share the protection; an extraction whose source changed under
redaction returns `[redacted]`.

**What is registered** for one request, in memory only:

- credential-slot values (headers, queries, or bodies), static auth headers,
  outbound bearer tokens, and secret-source values, each in raw, JSON-escaped,
  URL-encoded, base64, and base64url forms;
- on the final outgoing request (custom `api()` handlers must send through
  `ctx.fetch` for this; `ctx.oauth.fetch` and maintained-provider transports
  track it too), `Authorization`, `Proxy-Authorization`, `Cookie`, and every
  header or query parameter whose name contains `key`, `token`, `secret`,
  `password`, `auth`, `signature`, or `session`, except the continuation
  cursors `pageToken`, `nextPageToken`, `nextToken`, `continuationToken`, and
  `syncToken` (and their case and underscore variants), which are public cursor
  state. Send credentials through a tracked credential mechanism and keep those
  names for cursors;
- inline URL-encoded OAuth form fields `client_secret`, `password`,
  `refresh_token`, `code`, and `client_assertion`, and every header a connector
  adds to token requests except Connecta's own public media types;
- submitted string and number argument values under JSON Schema
  `writeOnly: true`, in the same forms as credentials, including nested
  objects, arrays, and local references, and property names inside a private
  subtree (array indices, booleans, and null add nothing), across every
  `oneOf`/`anyOf` alternative. When a schema's sensitivity cannot be resolved
  and a subschema (not a property or definition name), or any object in a
  nested `$id` or draft-4 `id` resource, declares a private field, a
  non-boolean `writeOnly`, or a reference that does not resolve within the
  schema, passes through such a resource, or is a `$dynamicRef` or
  `$recursiveRef`, every argument value is private, names inside it included;
  top-level argument names stay public only when the schema has no such
  resource and every schema applying to the arguments object or its
  `propertyNames` can be placed. Private
  values never enter stored catalogs or operator records; a program's
  outgoing-argument filter and catalog caches use credentials alone, so later
  calls still receive the original arguments.

When a text part is scrubbed, an echoed header line named `Cookie`,
`Set-Cookie`, or a name of ASCII letters, digits, and hyphens containing `key`,
`token`, `secret`, `auth`, `signature`, or `session` has its whole value
withheld, every cookie pair included, even when an echoed value altered its
name or prefix. A header named only for a password relies on ordinary tracking
of its sent value, subject to the length floor.

**How values match:**

- An empty private string is exempt. One of one to three characters matches
  only a whole field value (string, key, number, boolean, or decoded view), so
  a private `1` leaves `row 10` alone. Four to seven characters also match as
  substrings: `prod-db` becomes `[redacted]-db` for `prod`.
- Credentials and private values of eight or more units match whole and by
  every run of eight consecutive UTF-16 units. Text read only up to a bound, or
  cut, loses any unfinished prefix of a registered form, however short, at
  every JSON decoding layer. This can suppress a legitimate tail sharing a
  secret's prefix. A value embedding ordinary text, such as a password holding a
  word or a URL credential, also redacts that text where it recurs in the
  request.
- Identifiers sent beside a credential match whole only: a confidential OAuth
  client's id, a Basic username beside a password of at least eight characters,
  credential-slot fields named as identifiers (ending in `id`, `user`,
  `username`, `login`, or `email`, or starting with `public`), and the vendor
  headers Cloudflare's `X-Auth-Email` and Overflow's `x-client-id`. Such a value
  holding whitespace is a credential, as is a Basic username beside a shorter or
  empty password. `remoteMcp()` and `api()` auth headers under any
  name are credentials. The `Bearer ` and `token ` framings are public: no
  fragment starts inside them, and an echo carrying one is replaced with it.
  Basic is decoded, also behind one other scheme, except in a `ctx.fetch` header
  named for a secret or password. Credentials that are not valid UTF-8 match in
  byte form only.
- **Credentials shorter than 8 characters are not redacted from echoes or
  structural checks; use longer secrets.** Remote connectors warn
  `short_secret_not_redacted` at construction, without the value, for a short
  OAuth client secret and for short inline auth values under credential-like
  names after removing auth framing or decoding a Basic password; static
  `api()` OAuth warns on its client secret at first use, and extra token-request
  headers are tracked without a warning. Check other credentials against the
  floor even without a warning. Connecta's own messages never quote a
  credential, whatever its length.

**What is checked.** Every string bound for an agent, executor, page, or storage
goes through the same checks: text and number leaves, object keys (checked on
their own and renamed on a match, except a prompt's input key below), error
fields, cursor claims, provider text, bounded reads, and binary content. Binary
(image, audio, resource blobs, `format: "base64"`, a REST body's `base64`) is
checked as text and decoded, and on a match replaced whole by the base64 of
`[redacted]`, or emptied if that cannot be returned safely; content that is not
valid base64 is still checked as text. Base64 runs inside text are decoded and
checked too, within the [encoding limits](#output-redaction-limits). A
maintained provider's vendor JSON has every value redacted on arrival while its
keys stay available for field lookup, and the connector boundary then checks the
whole result, keys included; response header names are kept and their values
redacted. Where a redacted value is one the provider's value safety decides on,
it takes its most protective choice.

Only fixed words and the input keys of a prompt Connecta returns pass unchecked:
Connecta, MCP, and JSON-RPC member names, tag values such as a content `type` or
result `format`, outcome booleans (`isError`, `ok`, `retryable`, `truncated`,
`hasMore`), and an error's classification code and fixed class name (built-in
errors, `DOMException`, `AbortError`, `TimeoutError`, Connecta's and the pinned
MCP SDK's classes). Any other error `name`, field, or accessor answer is checked
joined with its neighbours and replaced whole on a match, and a matching typed
number on an error is dropped. Relay states, and connect links Connecta minted
when `publicUrl` is set, are kept whole. An input key Connecta puts in a prompt
it returns, such as `connecta_auth` or `downstream/crm/0`, stays a key in that
response, so a client answers under the key it was shown. The same text anywhere
else, as a value, in a string, or in a longer key, is still checked, and a
response without that prompt exempts nothing. The agent-facing pass over
Connecta's own envelopes repeats every check except short private values. A
JSON-RPC response's own `id`, in a batch too, keeps the caller's value; an `id`
anywhere else is checked.

Every base64 encoding and page cursor Connecta returns is checked first. A
vendor page token or page id inside a cursor is redacted, so one echoing a sent
value fails on the next page; a vendor revision or id the cursor only compares
is replaced by its digest when it holds a sent value; and a cursor holding a
match encodes `[redacted]`, which the next page refuses. Text paging refuses to
continue when a changed secret set changes the text it counted.

Redaction returns only checked JSON data and never mutates the caller's value.
Mutable caller data is copied from the fields the check read. Frozen plain
data can pass unchanged. An
error is copied as its own class, its stack and class accessors read once into
checked fields, and its `toJSON` never read. An object's own accessor is never
invoked and is left out; an array index read through one is `[redacted]`.
Functions and symbols become `[redacted]`; wrappers become their checked
primitive; a `bigint` is checked as digits and still refused at JSON exits;
`undefined` stays and JSON omits it; another value with a callable `toJSON`
(such as a `Date`) is replaced by its result, checked; other class instances
become plain objects of their own data fields; and typed arrays and buffers
become a fresh `Uint8Array` of their bytes, or `[redacted]` when their bytes or
the numbers JSON shows for them match, a short numeric private value included.

**Bounds.** Submitted values register at most 512 KiB of encoded forms and
4,096 argument nodes; past either, or past the index's 512 Ki distinct runs,
every string of eight units or more and every run of adjacent shorter leaves
reaching eight is withheld, and an argument tree that cannot be walked
withholds all downstream text. One redaction call has a work budget of 64 Mi
units with private values and 1 Gi with credentials alone; when the joined text
does not fit, leaves are checked alone and seams between kept leaves as deep on
each side as the widest identifier form, at least 512 units. It visits at most
512 containers deep and 1 Mi entries; whatever does not fit, and any cycle, is
withheld whole. No limit throws or exposes a matcher diagnostic, and typed
success outcomes remain.

### Output redaction limits

The guarantee is K = 8 UTF-16 units, with exactly these limits:

- Fragment-indexed forms match by any run of eight consecutive units in checked
  fields and the encoding views below. Pieces shorter than eight units match
  only where adjacent: neighbouring leaves (array items, text blocks) and one
  source's runs in a provider (one Slides shape's text runs, one Docs
  document's text). Non-adjacent short pieces survive, such as two seven-unit
  halves of a value in two Slides shapes with other leaves between them.
- Object keys are checked on their own and never join the value projection.
  A value split between a key and its value, each piece under eight units,
  survives; a piece of eight or more is matched in either place.
- Private values of one to three units match whole field values only; four to
  seven also as substrings; eight and more also by every eight-unit run.
- Structural refusals use the same checks as every output-bound string.
- A `Proxy` (only in-process code builds one) or code on an error class's
  prototype can answer a later read differently; the guarantee covers what
  redaction read. An array with a `toJSON` accessor is withheld unrun.

The encoding lattice is exactly this:

- Text views of every string: the raw text; one layer of JSON escapes decoded;
  percent escapes decoded; and, whenever a `+` appears, the form decoding.
  Text matching also reads through up to eight JSON escape layers and matches
  registered percent forms.
- In every text view, base64 and base64url runs (maximal spans of
  `A-Z a-z 0-9 + / - _`, up to two `=` of padding) are checked at each
  alignment. A whole view starts at six units, an inner run at six units
  when a four-to-seven-unit private value is registered and otherwise eleven.
- Decoded bytes are matched as bytes, as UTF-8 when a form is not ASCII, and
  through their own JSON escapes. Typed-array bytes are checked as bytes,
  through their JSON escapes, as UTF-8 and through the base64 they carry.
  Every decode is charged to the call's work budget; content the budget cannot
  check is withheld.
- The check also looks for matches spanning the base64 at the edges of
  adjacent text fields. It does not guarantee detection across three or more
  fields, chained text encodings, custom alphabets, compressed or encrypted
  data, HTML entities or JSON arrays of byte values.
- Redaction removes echoes of values Connecta sent. A downstream already holds
  them and can return them in a form outside this lattice; redaction is not a
  defense against a downstream that reshapes a value on purpose.

## URLs a downstream advertises

`remoteMcp()` learns fetch URLs from a 401's `resource_metadata`, its
`authorization_servers`, and advertised token and registration endpoints. A
challenged `resource_metadata` URL must share the configured connector `url`'s
origin (scheme, host, and port) during status, starts, and calls; another
origin is refused before discovery with non-retryable `connector_call_failed`
and a fixed message naming no URL or host. There is no allowlist. Paths may
differ: `https://crm.example.com/mcp` may challenge with
`https://crm.example.com/oauth/resources/tickets`, and Google's per-tool
`https://bigquery.googleapis.com/.well-known/oauth-protected-resource/<tool>` is
accepted for a resource on that host. Before every discovery read, callbacks
included, a cached resource-metadata URL outside the configured origin, or a
malformed one, is dropped with its cached document from what the SDK sees and
is never requested; the stored grant and its cached authorization-server
binding are untouched, so issuer checks still apply. The SDK rediscovers from
the current same-origin challenge or the resource's same-origin well-known
locations, and when those return 404 the cached authorization-server binding
can still complete consent. If rediscovery changes a pending consent's
binding, its callback refuses before the code exchange, so start a new
consent.

Every other advertised OAuth URL:

- on the connector's configured origin is trusted, since the operator wrote it;
- otherwise must be `https` and must not name a private host: `localhost` and
  `*.localhost`, `127/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`,
  `100.64/10`, `0/8`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `198.18/15`,
  `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`, `::`, `::1`, any IPv6
  address outside global unicast `2000::/3` (which covers `fc00::/7`,
  `fe80::/10`, `fec0::/10`, `ff00::/8` and `64:ff9b:1::/48`), `2001::/23`,
  `2001:db8::/32`, or `3fff::/20`. An IPv6 address carrying an IPv4 address in
  mapped, compatible, translated, NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`)
  form is judged by the address it carries;
- may be loopback, over `http` too, when the connector itself is configured on
  a loopback host (of the IPv4-carrying forms, only IPv4-mapped loopback
  counts). LAN and link-local addresses stay refused.

A refused URL is never requested: discovery, registration, and code exchange
fail with non-retryable `connector_call_failed` naming at most the host, and a
refused refresh never reaches the token endpoint (a fingerprint already
recorded stays blocked, and the grant needs re-consent). Token requests never
follow redirects, and resource redirects follow only same-origin hops. The
check reads canonical URL syntax, legacy IPv4 spellings included. On Node, the
sender behind `listen()` also resolves each learned host just before
connecting, refuses the whole answer set if any address breaks these rules,
pins the connection to a checked address, and keeps the original hostname for
TLS, through a proxy too (proxy TLS authenticates the proxy separately). Its
A/AAAA queries belong to the request, are cancelled when it ends, are bounded to
ten seconds, may omit only an absent address family, refuse on resolver
failure, ignore hosts-file aliases, and repeat for each redirect hop; a refusal
is typed, non-retryable, and sends no destination request. Workers apply the
syntactic check only, with native `fetch` and no VPC binding.

Advertisements choose consent destinations, never destinations for existing
grants: tokens and registered clients stay bound to their issuing server, and
a refresh goes there whatever is advertised later. A human must still read a
new consent URL before approving it.

### One server per grant

A grant names one authorization server, its `issuer`. Saving discovery, a
client, or tokens for another server replaces the grant, and a value is handed
only to the server that issued it. The SDK discovers afresh only without cached
discovery, and a different server found there receives no existing
credentials and registers anew.

## Management permissions

Management follows `maintainers`, pool `members`, and
[connector members](#connector-members); nothing else configures it.

- **Shared credentials and OAuth grants:** an interactive maintainer.
- **A personal connector's own account:** an interactive person with a stable
  principal who is a maintainer or a member of a pool containing the
  connector, and whom its `members` admit; always their own partition.
- **Agent tokens** (list, issue, rotate, revoke): an interactive maintainer with
  a stable principal. The routes never create, rename, or bind an agent.
- **Activity reads:** a maintainer principal, interactive or not, within the
  optional activity `readGate`.

Agents and other machine credentials manage nothing. Every step on a shared
connector takes an interactive maintainer: issuing a link through
`authorize_connector`, a failed call's or program's handoff, or an
elicitation; starting it at `/connect/<id>`; completing the callback, which
re-checks; and `/ui/oauth/<id>` and `/ui/credentials/<id>`. A pool member may
connect and disconnect only a personal connector in their pool, through
`authorize_connector` at plain `/mcp`, the `/connect/<id>` link and callback
(bound to the principal that requested them), and the same `/ui` routes, which
refuse a shared connector with 403. Anyone else gets the private 404. A
maintainer manages their own personal connectors in their own partition. A
maintainer's OAuth link continues in the operator UI; a member's starts the
authorization directly. Credential-slot links open the operator UI.

A member's operator contract lists, per personal connector, the actions their
permission, the deployment, and the connector's hooks support: credential
`save` with a vault, `clear` once their partition holds a value, `test` when
that value matches the declared shape and a test hook exists; OAuth `connect`
and `restart` with `startAuth`, `finishAuth`, and `verifyState`, and
`disconnect` with `disconnectAuth`. `/ui/oauth/<id>` gates each verb on those
hooks, and clearing an empty partition is 409 `credential_required` for
everyone.

Pool members, agents, subject-only callers, and anonymous requests get the
private 404 from activity. Reads are GET-only and filter by connector and tool
grants, personal ownership, and recorded pool access before any label lookup.
A maintainer sees rows from plain `/mcp` and from every declared pool within
its tools; rows from an undeclared pool and rows of connectors whose `members`
omit the reader are withheld, and rows without a recorded pool still pass the
connector, tool, and owner checks. A personal row needs the checked
`principal` actor basis with a matching principal id and namespace; rows
without a provable owner, legacy subject actors included, are withheld.
Non-interactive reads return typed actors without directory labels. Cursors
never expose a hidden row, a scan past 1,000 extra boundary reads returns 503
without a cursor, and cancellation starts no further read.

Every browser credential and OAuth mutation needs interactive identity,
connector visibility, management permission, and an exact same-origin
`Origin`.

```ts
createConnecta({
  auth: cloudflareAccessAuth(),
  // Administers shared credentials, agent tokens, and activity.
  maintainers: ["owner-id"],
  // Each member connects their own account on personal_crm.
  pools: { team: { tools: ["shared_docs", "personal_crm", "notes.search_pages"], members: team } },
  connectors, executor,
  readOnly: false, // required: true refuses every write call
});
```

## Cloudflare Access on Workers

[`cloudflareAccessAuth()`](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
is the Worker-only human provider; Node uses Clerk. It does not support Node,
a `cloudflared` origin, or a Service Binding hop.

```ts
import { cloudflareAccessAuth } from "@zackbart/connecta/auth/cloudflare-access";
createConnecta({ auth: cloudflareAccessAuth(), connectors, executor, readOnly: false });
```

The adapter trusts `ctx.access`, which Cloudflare attaches after validating the
token against the Worker-level Access application's AUD; a caller cannot
supply it over HTTP. It requires a nonempty trusted `ctx.access.aud`, and
`ctx.access.getIdentity()` supplies `user_uuid` (or `email` as fallback) in the
`cloudflare-access` principal namespace. The lookup's result is disposed once
it settles, even after the deadline, and a failed disposal never changes the
outcome. Connecta configuration still decides
access and management through `maintainers` and pool `members`. Access service
credentials can pass the edge, but Connecta verifies machine credentials only
under the [agent endpoint rules](#agent-endpoints). An admitted person's Access
token can be [forwarded](#the-cloudflare-access-credential) to connectors that
opt in.

Refusals, all with `Cache-Control: no-store` and none admitting anyone or
falling back to another provider:

- No `ctx.access` and no `Cf-Access-Jwt-Assertion` header: 401.
- No `ctx.access` but an assertion header: retryable 503
  `problem: "access_context_unavailable"`. Cloudflare sometimes omits the
  context from the first request on a fresh isolate; to admit those requests,
  [verify the assertion](#verify-the-assertion-when-access-context-is-missing).
- An unusable trusted AUD: retryable 503 `problem: "access_audience_invalid"`,
  before any identity lookup.
- A rejected human identity, a service identity, or an unusable user id: 403.
- An identity lookup that throws twice (one retry after 100–250 ms, within the
  five-second deadline), times out, or whose caller leaves: retryable 503
  `problem: "identity_unavailable"`. A hanging lookup is never retried
  concurrently, and a late result never admits.

Every unavailable-verification 503 carries `Retry-After: 1` and no
`WWW-Authenticate`. Identity lookups are never coalesced or cached across
requests. The operator UI can re-request admission after a failure without a
reload.

Every operator-surface 401 logs `[connecta] operator_refused` with
`accessContext` (boolean), `authorizationHeader` (`absent`, `bearer`, or
`invalid`), and a closed `reason`: `access_context_missing`,
`access_authorization_header_rejected`, `authentication_provider_missing`,
`authorization_header_invalid`, or `authentication_failed`. Verification 503s
log `[connecta] Cloudflare Access verification unavailable` with
`access_context_unavailable`, `access_audience_invalid`,
`access_identity_unavailable`, `access_assertion_invalid`, or
`access_keys_unavailable` (the last two only from assertion verification).
Lookup failures add `identityLookup` facts: `outcome` (`rejected`, `timeout`,
or `cancelled`), `durationMs`, `cold` (the isolate's first lookup), and
`inFlight` (lookups still pending in the isolate, this request's own only while
it is pending). Records hold no header values, assertions, cookies, identities, URLs,
bodies, or exception text.

After an authorized release, validate this path with about 20 concurrent
sessions, targeting fewer than 1% of runs containing `identity_unavailable`.
Count `timeout` and `rejected` lookups separately and exclude `cancelled`
callers. A passing local concurrency fixture does not establish production
acceptance.

Protect the Worker with a Worker-level Access application whose destination is
`{ "type": "worker", "worker_id": "<the Worker script tag>" }`; a hostname-level
application blocks the URL but attaches no `ctx.access`. The Worker example's
`alchemy.run.ts` declares it. Enable
[**Managed OAuth**](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
on that application for interactive MCP clients: Cloudflare then owns the
unauthenticated challenge and `/.well-known/` metadata and issues opaque
RFC 8707 tokens that resolve to the same Worker identity. Managed OAuth allows
no hosted client callback by default, so enable Dynamic Client
Registration and add these to **Allowed redirect URIs**
(`oauth_configuration.dynamic_client_registration.allowed_uris`, on the Managed
OAuth settings, not the Access policy):

```text
https://claude.ai/api/mcp/auth_callback
https://chatgpt.com/connector_platform_oauth_redirect
https://chatgpt.com/connector/oauth/*
```

For another client add its exact URI or the narrowest wildcard covering it,
never its whole origin. A missing entry lets discovery succeed and registration
fail later, which looks like a broken MCP server.

Add no bypass for discovery routes or any human path. The one bypass Connecta
expects is the [agent application for `/agent/*`](./deploying.md#agent-endpoints-behind-cloudflare-access).
Everything else, `/health`, operator pages, downstream OAuth callbacks, and
`/mcp` included, requires Access, so a `cta_` token alone is refused at the
edge there. Unattended tools that need those paths, such as `connecta doctor`
reading `/health`, use a
[service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
through `CF-Access-Client-Id` and `CF-Access-Client-Secret`. Custom public
webhooks live outside Connecta and need their own Access routing policy. The [Worker example](../examples/worker/)
carries the whole deployment shape.

### Verify the assertion when Access context is missing

Give the adapter the Access team domain and the Worker-level application's
Application Audience (AUD) tag. Neither is a secret:

```ts
cloudflareAccessAuth({
  assertion: {
    teamDomain: "example.cloudflareaccess.com",
    audience: "<the Worker-level Access application's AUD tag>",
  },
});
```

`teamDomain` is `<team>.cloudflareaccess.com`, with or without `https://`.
Construction throws a `TypeError`, without echoing values, for any other
option, an `assertion` without exactly these two fields, another team domain,
or an AUD outside 1–256 printable ASCII characters.

The adapter then verifies the assertion only when `ctx.access` is absent and
the request has no `Authorization` header, within the same five-second
deadline. It requires an RS256 signature by the key the header's `kid` names
from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (no other
algorithm, no `crit` or `b64` header); `iss` exactly
`https://<team>.cloudflareaccess.com`; an `aud` that is or contains the
configured tag, every entry a non-empty string; `type: "app"`; a finite numeric
`exp` in the future and a finite numeric `iat` before it; an optional finite
numeric `nbf` before `exp`; and
`iat` and `nbf` at most 30 seconds ahead.

A verified human assertion admits its `sub`, with `email` as fallback, in the
`cloudflare-access` namespace. Cloudflare calls both `sub` and `user_uuid` the
user's id without stating they are equal: after enabling this, confirm in
activity that a person admitted on a fresh isolate has their usual actor id. A
service-token assertion (a `common_name`, or empty `sub`) gets the same 403 as
its trusted identity. Every other outcome (malformed, unsigned, or wrongly
signed; another team's or application's; expired or not yet valid; unknown key;
unreadable key set) gets the retryable 503 `access_context_unavailable`. The
log names `access_assertion_invalid` when a check failed (check `teamDomain`
and `audience` if it persists) and `access_keys_unavailable` when the keys
could not be read in time.

Keys are cached five minutes per adapter; an unknown `kid` refreshes them at
most every 30 seconds, and one read at a time serves every waiting request. A
read accepts at most 16 keys and a 64 KiB body, uses only public RS256 keys of
2048–4096 bits, fails when none qualifies or two share a `kid`, refuses
redirects, and has its own four-second deadline. A read runs to completion
even when its waiters leave, and only its own outcome fills the cache or starts
backoff. A failed read fails its waiters; the next starts no sooner than one
second later, and requests arriving meanwhile wait for it within their own
deadline. A read still unsettled one second past its deadline is replaced by
the next request, its waiters follow the replacement, and its late result is
discarded.

A verified assertion proves Access issued it for this application and person
and that it has not expired. Unlike `ctx.access`, it does not prove Access
evaluated this request, so it admits whoever presents it until it expires,
wherever the Worker can be reached without Access. Keep every human path
behind the Worker-level application and never add an Access bypass for one.

## Clerk OAuth tokens and operator sessions

On `/mcp`, `clerkAuth` requires resource-bound Clerk OAuth tokens by default,
JWT or opaque (the [explicit fallback](#explicit-fallback-for-unbound-tokens)
is the only exception). The verified `aud` or `resource` must contain the endpoint's exact
canonical URL from protected-resource metadata, which is always plain `/mcp`'s,
so a pool member's token is the same resource as a maintainer's. If both
claims are present, both must match. Trailing slashes, case, queries, and
fragments are not normalized.

Clerk needs a fixed deployment URL: set `ConnectaConfig.publicUrl`, or
`clerkAuth({ publicUrl })` for Clerk alone; `createConnecta` throws when neither
is set. Token `resource` checks and the session `azp` policy read this value,
never a request's `Host` or `X-Forwarded-Proto`. A local deployment names its
origin, such as `http://localhost:8787`; the Node template does this when
`PUBLIC_URL` is unset.

```ts
clerkAuth({ publishableKey, secretKey,
  publicUrl: "https://connecta.example.com" });
```

`clerkAuth` reads its Frontend API origin from `publishableKey`, so a key that
is not `pk_test_`/`pk_live_` with a base64-encoded domain throws when
`clerkAuth` is called, without quoting the key (on Workers, on the first
request). `organizationId` must be `org_` plus 27 ASCII letters, digits, or
underscores. Malformed `allowedDomains` entries can appear in configuration
errors.

Clerk session tokens authenticate operator routes and browser OAuth callbacks
only. A verified session's nonempty `azp` must match the deployment origin;
sessions without `azp` are accepted. MCP rejections keep the `401` Bearer
challenge and `resource_metadata` URL that
[MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#token-handling)
requires. Authentication logs carry fixed codes such as
`oauth_binding_mismatch`, `oauth_client_not_allowed`, and
`oauth_verification_failed`, never tokens, client ids, claimed audiences, or
upstream text. Connecta bundles a reviewed copy of Clerk's SDK with its own
fetch, so workerd never prints an upstream `Content-Type`; it patches no global
`fetch`, `Response`, or `console`, and the SDK's telemetry stays inert even
with debug output enabled. The optional `@clerk/backend` peer (`^3.12.0`)
supplies only the JWT decoder. `gate` receives Connecta's `ClerkGateClient`,
which declares `users.getUser` and the identity, name, and email fields
Connecta uses, without importing the consumer's Clerk types.

`allowedDomains` and `gate` share one cached verdict per user and `clerkAuth`
instance: 60 seconds for an admission, 30 for a refusal. A user `gate` starts
refusing, or whose verified primary email leaves `allowedDomains`, is refused
within 60 seconds under the clock rules below. A newer verdict is never
replaced by an older one, and `gate` admits only by returning `true`.

These verdicts and Organization membership answers are timed from their
lookup's start on the wall clock and `performance.now()`. One is cached only
if both are inside its lifetime when the lookup ends, and served only while
both are; one found expired stays expired. On Node, whatever the wall clock
does, an answer is not served more than its lifetime after its lookup began
while the host is awake; across a suspend the wall clock ends it, unless that
clock also steps back. On Cloudflare Workers the two clocks are one, so a
backward step of the platform clock can extend an answer by the step's size.

### Clerk signing keys

Each `clerkAuth` instance keeps its own signing keys, read with its secret key
from `https://api.clerk.com/v1/jwks`. Build it once per process or isolate;
built per request, it refetches every time.

- A set is trusted for five minutes from its fetch's start, while the wall
  clock and `performance.now()` both read an age within it (one clock on
  Workers, so a backward step can extend it by the step). If either reads no
  number, nothing is trusted or fetched.
- A successful fetch replaces the set: a removed key is refused within five
  minutes, or at once after a restart.
- With a current set, an unknown `kid` starts a fetch at most every 30 seconds
  and is refused in between, as a new key is; with none, any token starts one
  after the wait below. Callers share a running fetch; one leaving does not
  cancel it, and its starter stays charged.
- Entries without a string `kid` and `kty` are skipped. A failed fetch (error,
  redirect, duplicate `kid`, no usable entry) keeps the previous set until it
  expires. The next fetch waits one second, or after a 429 its `Retry-After`
  (10 seconds if absent, 60 at most); a caller is refused rather than wait
  over a second.

### Enable resource audiences in Clerk

Set `aud_claim_enabled: true` in the instance's OAuth application settings
(`PATCH /v1/instance/oauth_application_settings` on `https://api.clerk.com`,
per the [Backend API contract](https://github.com/clerk/openapi-specs/blob/f10fb179f42fc591f9d6f0221c089dd19483fd69/bapi/2026-05-12.yml)),
and read it back to confirm. `oauth_jwt_access_tokens` separately picks JWT or
opaque tokens; both work. Enable the registration methods your hosts use, such
as DCR or [Client ID Metadata Documents](https://clerk.com/docs/guides/configure/auth-strategies/oauth/client-id-metadata-documents).
Claude, ChatGPT, Claude Code, Codex, and Cursor use their standard MCP OAuth
flow; bound tokens need no client-id list.

`/.well-known/oauth-protected-resource` advertises
`resource: "https://connecta.example.com/mcp"` and the Clerk Frontend API
origin in `authorization_servers`. There is no per-pool metadata, and Connecta
proxies no authorization-server metadata. Hosts send that URL as the RFC 8707
`resource` at authorization and token exchange; Clerk keeps the grant's
resource when exchange or refresh omits it and requires a supplied one to
match.

After enabling audiences, reconnect each host for a new grant and verify:

1. Protected-resource metadata advertises the exact `<publicUrl>/mcp` for every
   human host and pool, and each host sends that `resource` at authorization
   and exchange.
2. The new token carries that URL in `aud`: inspect JWT claims locally, or
   Clerk's `POST /v1/oauth_applications/access_tokens/verify` response for an
   opaque token. Keep tokens out of logs and reports.
3. With `allowedOAuthClientIds` omitted or `[]`, MCP initialization succeeds, a
   token for another endpoint gets `401`, refresh keeps the audience, and
   operator sign-in works. Repeat for each host and pool.

For opaque tokens Connecta makes one extra Backend API verification to read
the audience. Its subject and client id must agree with the SDK's, and it must
report an unrevoked, unexpired token. It follows cancellation, times out after ten seconds, reads at
most 64 KiB, follows no redirect, caches nothing, ends its request and body on
every outcome (an error status or a stalled body included), and refuses
admission on any failure.

### Explicit fallback for unbound tokens

`allowedOAuthClientIds: ["your-connecta-client-id"]` admits verified tokens
with no audience/resource claim from exact client IDs dedicated to this
deployment. Never share these clients with another resource server. A present
malformed or mismatched binding is rejected even for an allowlisted client.
The list does not restrict correctly bound tokens. It applies to every pool;
maintainers and pool members still decide access. Profile scopes do not identify a
resource, and `scopes` remains metadata, not an admission rule.

Each new DCR registration gets a new client ID and needs an operator update
for this fallback, and a CIMD client identifies the host, not the deployment.
Prefer resource audiences with `allowedOAuthClientIds` omitted or `[]`.

### One Clerk instance, one Organization per deployment

`organizationId` lets one Clerk instance serve several deployments. Give each
deployment its own Clerk Organization and pass its id (in the Node template,
set `CLERK_ORGANIZATION_ID`):

```ts
clerkAuth({ publishableKey, secretKey,
  publicUrl: "https://crm.example.com",
  organizationId: "org_..." });
```

Set it up:

1. Enable Organizations on the instance and create one per deployment. Add
   each person who signs in to that deployment as a member; any role works.
2. [Enable resource audiences](#enable-resource-audiences-in-clerk). Each
   deployment's own public URL keeps its tokens to itself.
3. Set `organizationId`, and list `maintainers` and pool `members` by Clerk
   user id as usual.
4. Restart or redeploy. Check that a member is admitted at `/mcp` and on the
   operator pages, a signed-in non-member gets `403`, and a token issued for
   another deployment's URL gets `401`.

Admission in organization mode:

- Membership is the only organization rule. Connecta asks Clerk's
  `GET /v1/organizations/{organization_id}/memberships?user_id={user_id}` for
  MCP tokens and operator sessions alike, and caches the answer per user from
  the lookup's start: a member for 60 seconds, a non-member for 30. Each
  request that misses the cache runs its own lookup. A newer answer is never
  replaced by an older one, and if eviction drops a newer answer, older ones
  for that user are invalidated. So every request 60 seconds or more after a
  member's removal is refused, even while their day-long token is valid, and a
  non-member answer expires within 30 seconds of an addition, after which
  admission needs a successful lookup.
- Answers follow the clock rules in
  [Clerk OAuth tokens and operator sessions](#clerk-oauth-tokens-and-operator-sessions).
- Token `org_id` and a session's active Organization are never read. A
  non-member gets `403`.
- A lookup that fails, redirects (never followed), answers an error other than
  `429`, returns an unreadable or oversized body, or takes over ten seconds
  refuses its request with `403` and is not cached. A caller that leaves
  cancels only its own lookup.
- The token's audience, issuer, and subject are checked before the lookup. A
  JWT's issuer must be the Frontend API origin in `publishableKey` and its
  subject the looked-up user; an opaque token's verification comes from the
  instance's Backend API and is matched by subject. A mismatch gets `401`.
- Organization roles and permissions grant nothing: a member in neither
  `maintainers` nor a pool gets `404` at `/mcp`. `allowedDomains` and `gate`
  still apply after membership, and an outsider never reaches `gate`.
- Resource-bound tokens are required, since every deployment on the instance
  shares one issuer: a nonempty `allowedOAuthClientIds` throws at construction.
- Advertised scopes are unchanged; organization mode needs no Clerk
  organization scope or operator or sign-in page setting.

Protect the shared Backend API quota:

- Rate limit ingress in front of every deployment, budgeting the combined
  traffic of all deployments and applications on the instance, authenticated
  non-members and opaque-token verification included, in one shared budget (both `crm.example.com` and `tickets.example.com` within one quota, not
  each with the whole of it). [Clerk's limits](https://clerk.com/docs/guides/how-clerk-works/system-limits)
  are per secret key: 1,000 Backend API requests per ten seconds in production,
  100 in development. The [authentication capacity bound](#authentication-capacity-and-ingress-limiting)
  is not a rate budget.
- Each `clerkAuth` instance (per isolate on Workers) runs at most 16
  membership or extra opaque verification calls at once, two per user. Excess
  calls get `503` `organization_lookup_busy`, `retryable: true`,
  `Retry-After: 1` at once; there is no queue. These caps limit bursts only and
  coordinate nothing across isolates or deployments.
- A `429` starts a backoff shared by those calls in the isolate: `Retry-After`
  seconds or HTTP date, clamped to 1–60 seconds, else ten; concurrent 429s can
  extend it, never shorten it, and a clock step back lengthens it. The
  triggering request and misses during it get the same retryable `503` with
  the remaining whole seconds, rounded up, and no membership verdict is cached
  for them. Cached answers still work, but opaque tokens still need
  verification. Nothing
  is retried automatically. Watch the `organization_lookup_busy` log reason and
  adjust the ingress budget when it recurs; another deployment exhausting the
  quota can still refuse uncached admission here.

The secret key is instance-wide: it reaches every Organization, user, and OAuth
application on the instance, so whoever reads it from one deployment can read
and change every other deployment's membership. Organization mode separates
admission, not administration. A deployment that needs its own keys, users, or
settings gets its own Clerk instance without `organizationId`. Denials log
`organization_membership_denied`, `organization_lookup_failed`, and
`token_identity_mismatch`, without ids or response text.

## Human authentication management

`/connect/<connector>` and `/oauth/callback/<connector>` are core routes and
need no UI. Both accept only `GET` (else 405 with `Allow: GET`; `form_post` is
unsupported) and only Clerk sessions or Cloudflare Access users: MCP OAuth
tokens, `cta_` tokens, and Access service identities cannot use them. Without an
interactive provider, connecting fails with `An interactive provider (Clerk or
Cloudflare Access) is required to connect OAuth connectors.`; machine-only
deployments can still use configured credentials. With Access, protect
`/connect/*` and `/oauth/callback/*` with the MCP endpoint's Access
application. Clerk sign-in returns to the same link, and an expired session
cookie is refreshed through Clerk's handshake before identity checks or code
exchange, with response cookies preserved.

Links need `vault: encryptedCredentialVault(storage, key)`, or a custom vault
with `signOAuthHandoff` and `verifyOAuthHandoff`; without signing, no link is
issued or accepted. A handoff lasts fifteen minutes and carries connector
ownership, the initiating principal, the deployment origin, a nonce, and the
restart mode. Operator-issued OAuth links are signed `v3`, readable but not
encrypted; MCP links are sealed when the vault implements `seal` and `open`, and
[short](#short-connect-links) when storage allows. On a deployment without
OAuth start hooks, a signing-only vault issues readable credential-slot links
that name the initiating principal but cannot serve URL elicitation. Copy a
link whole: tampered or re-encoded links get `Invalid or expired connection
link. Request a new link from connecta.` No link contains a downstream
credential or grants identity.

At a visit, the browser must be the initiating principal and still allowed to
manage the connector (a maintainer for shared auth; for personal auth a
maintainer or a member of a pool containing it). The nonce is then consumed,
once, before OAuth starts, even while consent is pending; a failed start needs
a new link, and used-nonce markers expire with their links. A credential-slot
visit also needs a maintainer and redirects to the same-origin operator UI,
where saving re-checks identity and `Origin`; members use the
[member page](./operator-ui.md#use-the-member-page). A verified visit gives
downstream OAuth work 30 seconds, its signal and deadline reaching discovery,
registration, and every downstream fetch, then answers `504 OAuth
authorization start timed out`. A restart's grant write, catalog invalidation,
and scope close finish before the response and may extend that wait; writes
that land after cancellation are removed. Disconnect commits even if the
browser leaves.

The callback checks state, identity, permission, and RFC 9207 `iss` before
consuming the handoff, reading an error, or exchanging a code. A supplied
issuer must match the consent exactly, and a server advertising issuer
responses must send it. Refusals are generic; once the browser is signed in,
the callback logs fixed, parameter-free diagnostics for the refusals it
detects, with no diagnostic promised for every refusal. A verified error
callback consumes its handoff, claims the consent once, discards its PKCE
verifier, and shows fixed copy for a known reason; later callbacks with that
state are refused, and Continue starts a new consent.
Pending consent links from before an upgrade may need reissuing: a callback
without a saved initiating user cannot complete.

Custom OAuth connectors:

- `finishAuth` declares code exchange (`remoteMcp()` exposes it only for
  `auth: { type: "oauth" }`). Without `verifyState`, construction warns and the
  callback refuses every request.
- `verifyCallbackIssuer` is needed to accept `iss`, and `consumeAuthError` to
  accept error callbacks; `consumeAuthError` must share `finishAuth`'s atomic,
  single-use consent claim and discard the PKCE verifier, so an error callback
  and a code callback can never both act on one consent.
- The optional `verifyCallbackParameters(params, ctx)` runs after state
  verification and before issuer validation, handoff consumption, error
  handling, and code exchange; false or a throw gives
  the generic refusal. Repeat such checks in `finishAuth` for programmatic
  completion.
- Credential, request-token, principal-forwarding, and header auth need no
  callback hook.

Restart carries a dynamically registered client only when its issuer,
connector URL, redirect URI, client metadata, scope, transport settings, and
owner partition all still match, and only once per completed grant; otherwise
it registers anew. URL-based clients and clients with expired secrets are never
carried, and Disconnect and issuer-mismatch recovery discard a carried one. A
start whose refresh returns `invalid_client` drops the client and registers in
that start; a callback exchange with that error drops it so Continue cannot
return its URL. A lost registration
reply can leave a client at the provider; check its client administration
before registering again.

Downstream OAuth credential POSTs (code exchange, refresh, registration,
revocation) are sent at most once and never follow redirects. On Node, serve
with `listen` from `@zackbart/connecta/node` and keep the `undici` peer:
custom Node hosts without it refuse these POSTs before dispatch. `listen({ proxy })`
applies to them and to guarded discovery reads. Workers use native fetch. See
[Node setup](./deploying.md#start-on-node).

**Auth elicitation.** URL elicitation state is signed with a key derived inside
`encryptedCredentialVault` (custom vaults implement `requestStateKey`, returning
a stable, purpose-specific key of at least 32 bytes; without it the plain
handoff is used). The state lasts ten minutes from the first round, binds the
admitted principal, endpoint and pool, connector, tool, address, and a digest
of the arguments or code, and is authenticated but not encrypted; arguments
and program source never enter it. Rotating the key invalidates outstanding
states. The state also binds the round, the link nonces the flow issued, and
entered reads' addresses and classification digests. Each state admits one
retry, decline and cancel included; concurrent
or repeated use is refused before dispatch. A declined or
cancelled OAuth prompt returns a fresh sealed link with the same `force`, only
after state verification and the management check, and a credential prompt
the operator UI address when that handoff is available. These keys are
host-only: connector contexts and guest programs cannot reach the vault.

Accepting a URL prompt is consent, not proof of a visit, so each link stays
live until visited or expired. A `force: true` flow resets the grant once, on
its first verified visit; a visit while that reset is running gets 409 (reload
the same link), later visits continue that consent, and a failed reset starts
afresh. If the process holding a reset dies, the flow's links return 409 for up
to thirty minutes; a new `force: true` request recovers at once. A failed link
is spent but its sibling links, and the next prompt's, take over; an unforced
flow's links stay independent and never reset. Completion counts only a link
whose start finished, plus valid stored credential fields and a healthy
passive status where available; the next prompt carries the same flow, and a
visit during the completion check continues that attempt without resetting
it.

A write may elicit only when Connecta's own credential resolution fails before
the connector runs: a missing grant, a missing credential slot, or consent
needed before refresh. Auth failures inside handlers or transports never elicit
for writes, and a program stops automatic recovery once any write-classified
call enters its handler. Later auth failures carry
`reconciliationRequired: true` and manual connection guidance. Re-running after
entry needs every entered call to be a read from a catalog accepted within its
TTL; a write classification, changed classification digest, or stale catalog
returns `auth_replay_refused` with reconciliation guidance.

Custom vaults may also implement `storageDigestKey`, a non-extractable
HMAC-SHA-256 `CryptoKey` stable across the deployment's processes,
purpose-specific and never stored, which keys
remote catalog, negotiation, and health partitions deployment-wide; without it
each process keeps its own entries.

`authorize_connector` on a credential connector needs visibility only. With
`ui` and a vault, a missing credential returns a secret-free `operator_config`
handoff, and without them `unavailable`. When every declared field is set, it
returns `ready` with the operator handoff kept: if a call just failed with an
authentication or operator-configuration error, give that handoff to the
operator; otherwise proceed. Presence does not validate a key. Authentication
errors keep `oauth`, `operator_config`, or `unavailable` recovery, never
`ready`, and the OAuth branch returns `unavailable` when management is refused.
[Meta-tools](./meta-tools.md#authorization-recovery) describes recovery.

### Short connect links

Models corrupt long opaque URLs when relaying them, so a sealed MCP link is
short when storage allows: `https://connecta.example.com/connect/notes_alice?h=<id>`,
where `<id>` is 26 lowercase base32 characters encoding 128 random bits.

- The sealed handoff, under 1 KB, is stored in the connector's storage under a
  digest of the connector id and link id, expiring with the link at fifteen
  minutes, so an id
  resolves only at its own `/connect/<connector>` path (a connector sharing
  another's [grant](#one-grant-for-several-connectors) finds no record for that
  account's link).
- A visit then verifies it exactly as a sealed link: signature, seal,
  connector, origin, expiry, initiating principal, management permission, and
  single-use nonce. Another signed-in person gets 403. Unknown, altered,
  expired, spent, and misrouted ids get the same `400 Invalid or expired
  connection link`. Each syntactically valid id costs one record read and one
  used-nonce read, hit or miss, with signature verification and opening before
  the nonce read when a record exists; equal read counts promise no equal
  timing or cryptographic work.
- When storage cannot record it, the link carries the sealed handoff itself
  (`h=v4.<sealed>.<signature>`, about 560 characters).

## Downstream OAuth client registration

An OAuth `remoteMcp()` connector picks its client registration in this order:

| Configuration and authorization server                                                        | Registration path                             |
| --------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Pre-registered `auth.client`                                                                  | `static`, restricted to its configured issuer |
| Explicit `clientMetadataUrl`, server advertises CIMD support                                  | `cimd`, using the external URL                |
| Public HTTPS `publicUrl`, self-hosting allowed and reachable, server supports CIMD            | `cimd`, using Connecta's document             |
| No pre-registered or reusable client, CIMD cannot be selected, and server supports usable DCR | `dcr` fallback                                |

With a public HTTPS `publicUrl`, Connecta serves a Client ID Metadata Document
at `GET /oauth/client-metadata/<id>` without inbound auth (five-minute public
cache, `application/json`; 404 for connectors that do not self-host, 405 for
other methods). It names its own URL as `client_id`, `serverInfo.name` as
`client_name`, the `publicUrl` origin's callback as its only redirect URI, the
`authorization_code` and `refresh_token` grants, `response_types: ["code"]`,
`application_type: "web"`, `token_endpoint_auth_method: "none"`, and the
configured `scope`, and holds no secret. The downstream authorization server
must fetch it without interactive sign-in: if Worker-level Access or another
edge policy blocks it, use an external `auth.clientMetadataUrl` or a
pre-registered `auth.client`. A connector with `members` must declare one of
those two ([connector members](#connector-members)).

The DCR fallback also covers an external `clientMetadataUrl` the server does not
advertise CIMD for. Metadata without a `registration_endpoint` prevents DCR; if
neither CIMD nor DCR is usable, configure `auth.client`. A rejected CIMD
consent is never retried under another client identity. `startAuth()` and
operator status report `registrationPath` once a client is selected, stored
with the client and kept across a Restart that carries a DCR registration
(older grants omit it until a client is selected). Reads never register a
client or begin consent, and static client information is persisted only
during explicit consent.

An external `clientMetadataUrl` is an HTTPS document on a non-root path,
without credentials or a fragment, whose `client_id` equals its URL and whose
metadata lists the deployment's exact callback and public-client
authentication. Switching from an external document to the self-hosted one
needs one Disconnect and reconnect, since tokens belong to the old client id.
Basecamp restricts DCR for HTTPS callbacks, so its `remoteMcp()` entry needs a
public HTTPS deployment or an external document; preserve its client identity
([hosted vendor MCP servers](./integrating.md#hosted-vendor-mcp-servers)).

For a pre-registered client:

```ts
remoteMcp("service", {
  url: "https://mcp.example/mcp",
  auth: {
    type: "oauth",
    client: {
      issuer: "https://auth.example",
      clientId: env.SERVICE_CLIENT_ID,
      clientSecret: env.SERVICE_CLIENT_SECRET,
      tokenEndpointAuthMethod: "client_secret_basic",
    },
  },
});
```

`client` and `clientMetadataUrl` are mutually exclusive. The client names its
exact HTTPS issuer, and a different discovered issuer is refused before
registration or credential dispatch. Authentication defaults to
`client_secret_basic` with a secret and `none` without; `client_secret_post` is
also supported. Empty credentials and mismatched methods fail construction.
Client secrets stay in configuration; storage holds only the client id and its
public issuer binding beside the encrypted grant, and Restart discards that
stored state and reselects the configured identity. Configured `scope` is a fallback: a downstream challenge
or protected-resource declaration wins, and the SDK adds `offline_access` when
advertised.

### Browser authorization parameters

`auth.authorizationParams` adds non-secret provider parameters to the browser
consent URL of an OAuth `remoteMcp()` connector, with any client path:

```ts
remoteMcp("crm", {
  url: "https://mcp.example/mcp",
  auth: {
    type: "oauth",
    scope: "records.read",
    authorizationParams: { access_type: "offline", prompt: "consent" },
  },
});
```

Each parameter occurs once, replacing a same-name value on the authorization
endpoint URL, and is never sent with token, refresh, registration, revocation,
metadata, or MCP requests. Values are public: they appear in the consent URL
and are stored with it, so never put secrets here; descriptions list names
only. The map is a plain string record of at most 32 entries. Names are 1–128
ASCII letters, digits, dots, underscores, or hyphens, and case-variant
duplicates are refused. Values are nonempty, not whitespace-only, at most 2048
UTF-16 code units, without ASCII control characters. `response_type`,
`response_mode`, `client_id`, `client_secret`, `redirect_uri`, `state`,
`code_challenge`, `code_challenge_method`, `scope`, `resource`, `request`, and
`request_uri` fail construction in any case; set scopes with `auth.scope`.

The map joins the stored client configuration binding: changing it takes
Restart, or Disconnect and reconnect, to obtain a grant with the new consent
settings; the map never rewrites existing grants or pending consent URLs, and
a DCR registration made under other parameters is not carried through
Restart. Key order is irrelevant, and an empty map equals omission.

#### Google offline-access defaults

When the authorization endpoint's origin is `https://accounts.google.com`, every
consent URL also carries `access_type=offline` and `prompt=consent`, for
`remoteMcp()` and `api()` alike. The first makes Google return a refresh token,
without which the grant dies with its first access token after about an hour;
the second makes Google issue one again on reconnect. Each default is added
only when neither `authorizationParams` (in any case) nor the authorization
endpoint URL already sets that name: `prompt: "select_account"` keeps
`access_type=offline`, and `access_type: "online"` opts out of refresh tokens.
The defaults are not configuration: they join no binding, appear in no
description, and are sent only in the consent URL. A grant obtained without
them may hold no refresh token; Disconnect and reconnect it once.

## Downstream OAuth on `api()`

`api()` takes a static authorization-code configuration for APIs without MCP or
OAuth discovery, such as Church Community Builder's manually issued clients:

```ts
api("church", {
  authScope: "personal",
  oauth: {
    authorizationEndpoint: "https://login.example.com/oauth/authorize",
    tokenEndpoint: "https://api.example.com/oauth/token",
    clientId: env.CHURCH_CLIENT_ID,
    clientSecret: env.CHURCH_CLIENT_SECRET,
    scope: "people:read",
    apiOrigins: ["https://api.example.com"],
  },
  tools: [{
    name: "get_person",
    description: "Read one person",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    handler: async ({ id }, ctx) => (await ctx.oauth!.fetch(
      `https://api.example.com/people/${encodeURIComponent(id)}`)).json(),
  }],
});
```

Every URL is configuration, so no discovery or registration happens and the
[advertised-URL rule](#urls-a-downstream-advertises) does not apply. Rules:

- **Endpoints** are HTTPS (HTTP only on loopback), without credentials or a
  fragment; `tokenEndpoint` also has no query string.
- **`pkce`** is S256 by default; `false` omits it.
- **`authorizationParams`** are browser-only and refuse `response_type`,
  `client_id`, `redirect_uri`, `state`, `scope`, `code_challenge`,
  `code_challenge_method`, and `resource`. Remote MCP's
  [stricter rules](#browser-authorization-parameters) do not apply, and the
  parameters join no binding: changing them affects new consents only. Use
  only GET query response modes. The
  [Google defaults](#google-offline-access-defaults) apply.
- **`expectedCallbackParameters`**, such as `{ realmId: "company_alice" }` for
  a connector bound to one company, must each occur exactly once with that
  exact value on every callback (errors included) and direct `finishAuth`;
  otherwise nothing is exchanged, no grant is stored, and no value is echoed.
  They are checked after pending-state verification and before issuer
  validation, consent claims, and code exchange. Names are nonempty ASCII
  letters, digits, dots, underscores, or hyphens and values nonempty strings;
  malformed expectations throw at construction without quoting values, and
  `code`, `state`, `iss`, `error`, `error_description`, and `error_uri` are
  reserved. Unconfigured provider parameters are ignored. They are
  configuration, never grant metadata, and do not rebind an existing grant.
- **`issuer`**: HTTPS (HTTP only on loopback), without credentials, query, or
  fragment. When set, every callback must carry `iss` equal to it byte for
  byte (RFC 9207 §2.4), checked after state and `expectedCallbackParameters`
  and before any exchange; it is used only for that check, so declaring or
  changing it never retires stored tokens. Without it, no `iss` is required and a callback's
  `iss` must equal the token endpoint URL, so a provider that sends its own
  issuer needs `issuer` set. No RFC 8707 `resource` is sent. The grant binds to
  the token endpoint: after it changes, old tokens are never sent and the next
  consent replaces them. Scope, client identity, and authorization parameters
  add no stored binding.
- **`revocationEndpoint`**: a trusted HTTPS URL (HTTP only on loopback)
  without credentials, query, or fragment. Disconnect removes the local grant,
  then makes one bounded attempt with the configured client; failure reports
  `oauth_revocation_failed`, and a repeated Disconnect never retries.
  `revocationRequestFormat` is `"form"` by default; `"json"` sends JSON without
  `token_type_hint`; setting it requires `revocationEndpoint`.
- **`tokenEndpointAuthMethod`** defaults to `client_secret_basic` with a secret
  and `none` without; mismatched pairings refuse construction.
- **`tokenRequestHeaders`** join code exchange and every refresh, and cannot
  set `Authorization`, `Content-Type`, `Content-Length`, `Cookie`, or `Host`.
- **The client** is one configuration identity, never written to storage; read
  it from environment or Worker secrets. Empty strings refuse construction.
- **`account`** restricts which downstream account a consent may bind
  ([allowed accounts](#allowed-accounts-on-api-oauth)).
- `oauth` and `credential` are exclusive per connector.

Handlers never see the grant. `ctx.oauth.fetch(url, init)` sends the calling
owner's access token as `Authorization: Bearer`:

- Only `apiOrigins` receive tokens; other origins, including untrusted
  response URLs, are refused before sending. Redirects are returned unfollowed,
  and handlers cannot set `Authorization`. Stream bodies are refused.
- A token due within a minute is renewed before the handler runs and before
  any request that finds it due ([Refreshing before expiry](#refreshing-before-expiry)).
- On 401 it recovers once, with an already rotated token or one coalesced
  refresh, whose rotation is committed even if its caller leaves after the
  answer. Only a GET or HEAD positively classified as a read (deployment
  `classification` first, else the tool's hints, where `readOnlyHint` with
  `destructiveHint` is a write), without method-override headers, is sent
  again. Anything else is a write and is never resent: it fails non-retryable
  with an unknown outcome, as `connector_call_failed` when the refresh
  succeeded (the renewed grant serves fresh calls once the target is
  reconciled), and otherwise, whatever the refresh met, as
  `downstream_oauth_required` with `reconciliationRequired` and the
  authorization handoff. A refresh that hands back the token the API just
  rejected renews nothing, and the 401's verdict stands.
- No grant, a second 401, or a [dead refresh](#refresh-failures) is
  `downstream_oauth_required` with the handoff; a second 401 latches for the
  request scope. A refresh waiter deadline is retryable `unavailable` for a
  read.
- Handlers can name no storage, sealing, or owner partition.
- The answer's `.text()` and `.json()`, clones' too, decode its bytes as
  UTF-8, so workerd never quotes a downstream's `Content-Type`.

The grant, consents, epochs, vault sealing, ownership, callback checks,
`authorize_connector`, Connect, Restart, and Disconnect match `remoteMcp()`.
Status never probes a token, starts OAuth, or writes the grant: a grant starts
`ok`, an API 401 records `refused` (status `auth_required`), and an API 2xx
records `accepted` and restores `ok`; other statuses establish nothing, and
maintained OAuth providers record the same outcomes. A refused grant does not
block a later call, and Connect on it begins fresh consent unless the grant
recovered meanwhile. Each observation records only its token revision and the
outcome, never arguments, bodies, or error text; it counts only while its epoch
and revision are still live, every consent or refresh (identical re-consent
included) clears it, and a repeated identical outcome rewrites nothing. A
declared oversized 401 records refusal without reading its body, and a failed
observation write never replaces the API response already received.

### One grant for several connectors

[`googleAccount()`](./providers.md#google-account) with `{ oauth, authScope }`
builds connectors sharing one downstream grant (with
`{ serviceAccount, subject }` it builds no grant). One connector, the **grant
owner**, holds it, and the rest use it:

- The grant, flow, refresh, and connect-link records live in the owner's
  storage, partitioned by owner as usual and sealed to the owner's id. Consent
  redirects to `/oauth/callback/<owner id>`, and every Connect link,
  `authorize_connector` handoff, Restart, or call recovery for the group opens
  `/connect/<owner id>`.
- One refresh serves the group. A refusal through one connector, status, and
  Disconnect all apply to every connector in it.
- For a personal group, a person may manage the owner when one of their pools
  holds any group connector that admits them. Managing any connector in the
  group, Disconnect included, also requires the owner's `members` to admit
  them; a member they omit still sees their connector, without `grantOwner`
  and with `manage: { kind: "none" }`.
- Each connector keeps its own `apiOrigins`, so a token goes only to the calling
  connector's origins. Client, endpoints, and scope must equal the owner's.
- Construction fails when the owner is missing, holds a different grant, or
  has a different `authScope`. `describeConfig()` and the member contract
  report `grantOwner` (the member contract only when the owner's `members`
  admit that member; otherwise `manage: { kind: "none" }`).

No request can choose the owner. Moving a connector into a group: disconnect
it first (its old grant would sit unused under its own id), then choose
Reconnect on the owner, since Connect reports the existing grant healthy and
the new scopes arrive only with full consent. Moving one out: never disconnect
it first, since that ends the group's grant; after the move, any grant still
stored under its own id is live again on its old account without a fresh
account check, so disconnect it and have its people reconnect. See
[moving a separate People grant](./providers.md#move-a-separate-people-grant-onto-the-account).

### Allowed accounts on `api()` OAuth

`oauth.account` predefines which downstream account a consent may bind:

```ts
oauth: {
  ...client,
  account: {
    identify: async ({ accessToken, idToken }, { signal }) => verifiedAccount(idToken, signal),
    allow: { alice: "alice@example.com", "*": { domain: "example.com" } },
  },
},
```

`identify` returns `{ address, domain? }` from a verified source: a
signature-checked ID token, or the provider's account endpoint called with the
fresh token, never an unverified claim. `domain` is an organization domain the
provider attests, such as Google's `hd`. Throw when the account cannot be
learned. The maintained Google providers supply `identify` and take the rules
as `accounts` ([Google allowed accounts](./providers.md#allowed-google-accounts)).

`allow` takes rules: an address, `{ domain }`, or a list; any one rule allows.
A shared connector takes one account's rules. A personal connector takes rules
for everyone, a map from bare principal id to rules, or a list of
`{ person, accounts }` with bare or `{ namespace, id }` persons, resolved like
pool members. A person matches on namespace and id; `"*"` covers everyone
without an entry, and a person with neither cannot connect. Construction
refuses malformed rules, empty maps or lists, `agent:` references, a `:` in a
map key, a person named twice, a list mixing rules with people, a person map on
a shared connector, and bare ids unless exactly one interactive provider
declares an `activityActorNamespace`.

The check runs in the callback after the code exchange and before tokens are
saved, against the signed-in browser identity. Addresses compare
case-insensitively; a domain rule matches only the attested `domain`, never an
address suffix.

| Outcome                  | Stored                                            | Callback page                                                  |
| ------------------------ | ------------------------------------------------- | -------------------------------------------------------------- |
| Allowed                  | The grant, with the verified address as its label | `connected`                                                    |
| Another account          | Nothing; nothing revoked                          | 403 `account_not_allowed`, naming the expected account(s) only |
| No entry for this person | Nothing; nothing revoked                          | 403 `account_not_listed`, asking for an operator               |
| `identify` threw         | Nothing; nothing revoked                          | 502 `account_unverified`                                       |

The page never names the account used, and the log names neither.
The label lives in the sealed grant, survives refresh, is removed with the
tokens, and is replaced at every code exchange, so each reconnect is checked again. Status reports it as
`ConnectorStatus.account` while `ok`, and the member page and Connection tab
show it ([operator UI](./operator-ui.md#use-the-member-page)); activity never
records it.

Reconnect on an account-checked grant that is live and unrefused does not
remove it: consent starts in the current epoch, and only an admitted exchange
replaces the tokens, label, and epoch together. Anything begun under the old
epoch is fenced, so it can neither restore the old tokens nor delete the new
grant. A refused, failed, or abandoned reconnect leaves the grant working, a
refused code never invalidates the tokens it would have replaced, and a
Disconnect while that consent is pending wins. A grant that is disconnected,
refused by the API, or held under another token endpoint restarts as usual.

## Request-local downstream Bearer tokens

`remoteMcp("<id>", { auth: { type: "request", token: async (ctx) => … } })`
resolves its token before connecting or reusing a client. The callback gets
the operation's cancellation context only, never an agent-chosen credential
owner, and never the caller unless it opts in below. Only shared ownership is
accepted. Tokens stay inside the request's transport, are never stored or
described, and a changed token replaces the client. Cleartext non-loopback
origins are refused; optional `auth.headers` carry static controls and cannot
set `Authorization`.

Status reports `auth_required`, with the fixed authorization notice and never
the resolver's message, when a resolver returns an empty or invalid token or
throws a typed authentication failure (`googleServiceAccountToken` included);
nothing is sent. Typed outage and permission failures keep their own code,
in status and calls. An untyped throw is an error status, and calls fail it
with `auth_required`.

Return the same token for the same caller while it is valid, and cache a minted
token until shortly before expiry: a value that changes each time replaces the
client each time, and a change while a call connects fails that call
retryably. `token.invalidate(rejectedToken, ctx)` may remove a cached token
after a downstream 401; it receives the exact rejected token, so it must leave
a newer one intact; its failures are withheld and preserve the original 401.
Request auth never repeats the operation or renews inside the failed scope,
where the authorization failure stays latched, and never replays a dispatched
write; the next request resolves the token again.

The [GitHub provider](./providers.md#github) builds on this mode. It checks each
tool's owner, repository, and scope access before resolving an installation
token, creates one token-bound client per operation and closes it before
returning, and keeps only bounded completed caches partitioned by key
fingerprint, installation, repositories, and permissions, never a request
promise or transport.

### Forwarding the admitted principal

Set `auth.principal` instead of `auth.token` to let the resolver act for the
caller inbound auth admitted. Use it only for a downstream the deployment
controls and that already trusts this deployment, so the downstream needs no
per-person OAuth:

```ts
auth: {
  type: "request",
  principal: {
    accept: "human",
    token: async (ctx, { principal }) => await notesAssertion(principal),
  },
},
```

- `principal` is `{ kind: "human", namespace, id }`, the same reference a pool
  member resolves to, with no email or display name; map the id in deployment
  code or downstream.
- `accept: "human"` admits only people. Agents, anonymous callers,
  principal-less machine credentials, and contexts no request admitted are
  refused `auth_required` before the resolver runs; agents still see the
  connector, and their calls fail. No identity is ever substituted.
- `accept: "human-or-agent"` also admits declared agents as
  `{ kind: "agent", name, pool }`, the pool being the one the agent arrived on.
  An agent is never presented as a person, its pool's owner included.
- The caller comes only from the admitting authorization; arguments, programs,
  and request headers cannot choose it.
- The principal joins the client's identity: a different principal never
  reuses a client, connection, or connect in flight, even for the same token,
  and catalog caching is partitioned per caller.
  `token.invalidate(rejected, ctx, { principal })` gets the principal the
  rejected token was minted for.
- An operator's status and catalog check forwards that operator under the same
  `accept` rules, exercising the resolver, custom `fetch`, connection, and
  catalog as that operator. An admitted caller who fails `accept` gets the same
  refusal from status as from a call, with no secret-configuration fix prompt.
  Without an admitted caller, status is the non-error `per_caller` state
  ("Authenticates as each caller; verified on use.") and neither resolves a
  token nor contacts the downstream; calls and catalog reads refuse
  `auth_required`.
  `per_caller` is a member of the public `ConnectorStatus["state"]` union.
- The connector stays shared and keeps no per-principal credential state
  (only caller-partitioned caches); the principal and token are never stored,
  logged, or described (`describe()`
  reports `mode: "request"`).
- The returned token is a sent secret, redacted only at eight units or more
  ([floor](#what-a-servers-errors-may-say)). An unsigned principal reference must
  be opaque, such as the principal id or a random handle; never return an
  email or another string that also appears in the deployment's own names.

#### Over a Workers service binding

Pair principal forwarding with the optional `fetch` to reach a sibling Worker
through a service binding, with neither Access, the public internet, nor a
service token between them:

```ts
const notes = remoteMcp("notes", {
  url: "https://notes.example.com/mcp",
  fetch: (input, init) => env.NOTES.fetch(input, init),
  auth: {
    type: "request",
    principal: {
      accept: "human",
      token: async (_ctx, { principal }) => await notesAssertion(principal, env.NOTES_ASSERTION_KEY),
    },
  },
});
```

`notesAssertion` is deployment code that signs a short-lived assertion of
`principal.namespace` and `principal.id` with a key both Workers hold, cached
per principal until shortly before expiry. Over a binding the token may instead
be an unsigned reference, if the downstream reads it only where the trust rule
holds: accept a forwarded identity only through the binding's named entrypoint
(such as `{ "binding": "NOTES", "service": "notes", "entrypoint": "Connecta" }`
in Wrangler `services`) or after verifying a signature. Never accept an
unsigned one on a public route, where anyone could name any person.

`fetch` carries every MCP request for that connector; global fetch is never
used. The configured `url` stays the logical origin: its HTTPS, cleartext, and
redirect rules apply, and other origins are refused before `fetch`. Each
request, writes included, is handed over once with `redirect: "manual"`, so
`fetch` must not retry or follow redirects; on Node such writes do not need the
owned sender. RPC responses stay readable during the owning request and are
disposed when it ends, including ones that arrive after cancellation. `fetch`
cannot combine with OAuth auth.

### Forwarding the caller's own credential

When people sign in through Cloudflare Access, or another inbound auth that
verifies a signed credential the person presented, a connector can send that
same credential downstream, so a service behind the same identity provider
authenticates the person directly. It is opt-in per connector:

```ts
const notes = remoteMcp("notes", {
  url: "https://notes.example.com/mcp",
  fetch: (input, init) => env.NOTES.fetch(input, init),
  auth: { type: "caller", kind: "cloudflare-access", header: "cf-access-jwt-assertion" },
});
```

- `kind` names the inbound credential; a connector forwards only that kind.
  `cloudflareAccessAuth()` attaches `cloudflare-access` ([below](#the-cloudflare-access-credential)).
- `header: "cf-access-jwt-assertion"` sends it verbatim in
  `Cf-Access-Jwt-Assertion`; `header: "authorization"` sends
  `Authorization: Bearer <credential>`. Nothing else rides with it.
- The destination must be trusted explicitly: `fetch` (a service binding,
  preferred) or `trustedOrigin` set to exactly `url`'s HTTPS origin.
  Construction refuses neither, a mismatched or non-HTTPS `trustedOrigin`, any
  `http://` `url` (loopback and `fetch` included), `authScope: "personal"`,
  `redirects: "same-origin"`, and a resource header named `Authorization` or
  `Cf-Access-Jwt-Assertion` in any case. For local development keep an
  `https://` `url` and serve it through `fetch`. Requests use
  `redirect: "manual"` and any 301, 302, 303, 307, or 308 is refused; a custom
  fetch must meet the [caller fetch obligations](#custom-and-api-connectors).
  Caller forwarding never combines with OAuth.
- Only an admitted person carries a credential, verified by inbound auth for
  this request and kept for this request alone. A person without one of that
  kind is refused `auth_required` before anything is sent; nothing is
  substituted.
- Agents never carry a person's credential and are refused `auth_required`
  ("refuses agents unless deployment code accepts them") before anything is
  sent, unless `agents` resolves an `Authorization: Bearer` token for them,
  receiving `{ principal: { kind: "agent", name, pool } }` like a
  principal-forwarding resolver, and optionally exposing `invalidate`:

  ```ts
  auth: {
    type: "caller",
    kind: "cloudflare-access",
    header: "cf-access-jwt-assertion",
    agents: async (_ctx, { principal }) => await notesAgentToken(principal.name),
  },
  ```

- Everything else follows [principal forwarding](#forwarding-the-admitted-principal):
  the caller comes only from admission, clients, connections, connects in
  flight, and catalogs never cross people or credentials, status without a caller is `per_caller`, and an
  operator's check forwards their own credential.
- The credential is a sent secret ([floor](#what-a-servers-errors-may-say)),
  never logged, stored, described, or written to activity. A downstream 401
  fails the call `auth_required` ("The downstream rejected the credential
  forwarded for this caller.") and is never retried with another credential.
  `describe()` reports `{ mode: "caller", header, scheme, callerKind }`.

#### The Cloudflare Access credential

`cloudflareAccessAuth({ assertion: { teamDomain, audience } })` attaches the
person's Access application token as a `cloudflare-access` credential when it
admits them; without `assertion` it attaches nothing:

- Without `ctx.access`: the assertion it verified for admission.
- With `ctx.access`: the request's `Cf-Access-Jwt-Assertion`, when its issuer
  is that team, its `sub` is the `user_uuid` `ctx.access` names, its `aud`
  includes `ctx.access.aud`, it is `type: "app"`, and it passes the same
  [time checks](#verify-the-assertion-when-access-context-is-missing). Its RS256
  signature is checked against the team's key set the first time a
  caller-forwarding connector needs it, once per request, within three seconds
  and outside the shared authentication capacity; admission never waits on the
  keys. On Workers the check runs under `ctx.waitUntil`, so it can finish and
  fill the key cache after a call with a shorter deadline has ended with its
  usual `timeout`, and later calls in the request use its outcome. Until it
  verifies, nothing is forwarded; a forged header, an unreadable key set, or
  the check's own timeout fails only that connector's work with
  `auth_required`, never the person's admission.

Otherwise the person is admitted as before, without a credential. Code calling
`cloudflareAccessAuth({ assertion }).authorize()` directly receives
`forwardable`, raw token included, on a person admitted without `ctx.access`:
treat that result as secret. With `ctx.access` the result carries no
`forwardable`, and a wrapper that returns a copy of it forwards nothing. A custom adapter attaches a credential by
returning `forwardable: { kind, token }` on a person's `ok` result after
verifying it: `kind` is 1–64 characters starting with `a-z` or `0-9` and
otherwise also `.`, `_`, or `-`; `token` is 1–16,384 visible ASCII characters,
redacted only at eight units or more. Core ignores an invalid shape or a result
without a person.

#### Verify the forwarded credential downstream

The downstream must verify the forwarded token itself; Connecta's check only
ties it to the admitted person. For an Access token, verify it as Access's own
RS256 JWT: signature against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`,
issuer `https://<team>.cloudflareaccess.com`, `type: "app"`, unexpired, and an
`aud` that contains the **deployment's** Access application AUD tag, not the
downstream's own, because the token was issued to the deployment. Read the
person from `sub` (the Access user id) or `email`.

Accept that audience only where the deployment can reach. Over a service
binding, bind to a named entrypoint and verify there:

```jsonc
// The deployment's Wrangler config
"services": [{ "binding": "NOTES", "service": "notes", "entrypoint": "Connecta" }]
```

```ts
// The notes Worker
import { WorkerEntrypoint } from "cloudflare:workers";

export class Connecta extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const person = await verifyAccessToken(request.headers.get("Cf-Access-Jwt-Assertion"), {
      teamDomain: "team.cloudflareaccess.com",
      audience: this.env.DEPLOYMENT_ACCESS_AUD,
    });
    if (!person) return new Response("forbidden", { status: 403 });
    return notesMcp(person).fetch(request);
  }
}

export default {
  fetch: (request: Request, env: Env) => publicNotes(request, env),
};
```

`verifyAccessToken` and `notesMcp` are downstream code; any JWT library that
checks RS256 against the team's keys, issuer, `type`, time, and audience fits.
The public default export keeps its own Access application and never accepts
the deployment's AUD. With `header: "authorization"`, read the token from
`Authorization: Bearer`. Over `trustedOrigin` the downstream's public route sees
the token; accept the deployment's audience there only when that route is
meant for the deployment's people.

- An Access application token is a bearer credential for the session's
  lifetime, often hours: whoever holds it can replay it to any service
  accepting the deployment's audience. Accept that audience only where the
  deployment is meant to reach, and keep Access sessions short.
- Prefer a service binding: the token never crosses the public internet or
  another Access application, and no DNS record or redirect can send it
  elsewhere. `trustedOrigin` is for a downstream that cannot be bound.
- Forwarding gives the downstream no more than the person already has.
- A downstream that validates JWTs locally cannot see session revocation
  before expiry; live revocation needs an Access policy check on the request or
  an equivalent downstream session check.

#### Custom and `api()` connectors

`api()` takes `forwardCaller: { kind, header, fetch?, trustedOrigin? }`, with
the same `kind` and `header` meanings. Handlers get `ctx.callerFetch`, which
attaches the admitted person's credential and sends, never exposing the token:

```ts
api("notes", {
  forwardCaller: {
    kind: "cloudflare-access",
    header: "cf-access-jwt-assertion",
    fetch: (request) => env.NOTES.fetch(request),
  },
  tools: [
    {
      name: "list_notes",
      description: "List the caller's notes",
      annotations: { readOnlyHint: true },
      handler: async (_args, ctx) => (await ctx.callerFetch!("https://notes.internal/notes")).json(),
    },
  ],
});
```

- `fetch` (a service binding, preferred) sends every `callerFetch` request;
  without it, global `fetch` does. When `trustedOrigin` (exactly an HTTPS
  origin) is set, it is the only origin `callerFetch` sends to, checked before
  either fetch is called. One of them is required, and construction refuses
  an invalid `kind`, `header`, `fetch`, or `trustedOrigin`. A configured `fetch` must
  deliver only to the intended binding or origin, honor manual redirects, and
  never retry.
- `callerFetch` replaces the handler's own value for the header, sends with
  `redirect: "manual"`, and fails the call on a 301, 302, 303, 307, or 308 (a
  304 is returned). With `trustedOrigin`, a request to another origin fails
  before sending.
- A caller without a provable credential of that kind, agents included, makes
  `callerFetch` throw `auth_required` before sending.

A custom `Connector` opts in with `forwardCaller: { kind }`. Core then sets
`ctx.forwardedCredential` (`{ kind, token }`, the raw token) on that
connector's contexts for an admitted person carrying that kind and registers
it as a sent secret; a deferred credential is proven before core lists, peeks,
checks the status of, or calls a tool on that connector, and other contexts
carry it only once proven. No other connector's, agent's, or `api()` handler's
context carries it, even when the custom connector passes its own context to
an `api()` connector. Construction refuses an invalid `kind`. Nothing else guards it: the connector must send
it only to a binding or origin the deployment controls, with
`redirect: "manual"` and every 301, 302, 303, 307, and 308 refused, and never
log, store, or return it. Without its own `peekCatalog`, its retained catalog
is partitioned per credential, and a person without one gets no retained
catalog.

### Google service-account tokens and hosted MCP

Import `googleServiceAccountToken` from `@zackbart/connecta/google` to connect a
Google hosted MCP server using a service-account JSON key on Node or Workers.
This optional subpath is outside the root import graph. Supply deployment secrets
through the environment or platform secret store:

```ts
import { remoteMcp } from "@zackbart/connecta";
import { googleServiceAccountToken } from "@zackbart/connecta/google";

const warehouse = remoteMcp("warehouse", {
  url: "https://bigquery.googleapis.com/mcp",
  authScope: "shared",
  auth: {
    type: "request",
    token: googleServiceAccountToken({
      serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
      scopes: ["https://www.googleapis.com/auth/bigquery"],
    }),
  },
});

const warehousePersonal = remoteMcp("warehouse_personal", {
  url: "https://bigquery.googleapis.com/mcp",
  authScope: "personal",
  auth: {
    type: "oauth",
    scope: "https://www.googleapis.com/auth/bigquery",
    client: {
      issuer: "https://accounts.google.com",
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      tokenEndpointAuthMethod: "client_secret_post",
    },
  },
});
```

`serviceAccount` accepts downloaded JSON text or
`{ clientEmail, privateKey, clientId? }`; `privateKey` is a PKCS#8 RSA PEM of at
least 2048 bits. `scopes` must be a non-empty array of HTTPS URLs without
credentials, whitespace, or fragments. Unknown options fail construction with
`ConfigError`. An optional fixed `subject: "alice@example.com"` requests
Workspace domain-wide delegation and requires its admin grant. Omit `subject`
for BigQuery: the signed assertion then has no `sub` and acts as the service
account itself. See [Google's service-account grant documentation](https://developers.google.com/identity/protocols/oauth2/service-account).

The helper signs RS256 JWT-bearer assertions and exchanges them at Google's fixed
token endpoint. It keeps only bounded in-memory token entries, partitioned by
account, key fingerprint, absent-or-present subject and scope set. Concurrent
mints share a flight; tokens refresh with a one-minute margin. Keys, assertions
and tokens are never logged, persisted or described. Bearer tokens use request
auth's existing secret redaction. A 401 evicts only the rejected token; the next
request mints again. The failed operation is never automatically repeated.

#### Separate agent and people connections

Grant the shared connection to agent pools (including pools used by Eve agents)
and the personal connection to pools used by people. Add these entries to the
existing deployment configuration, keeping its inbound auth, executor, vault and
storage configuration:

```ts
connectors: [warehouse, warehousePersonal],
agents: ["assistant"],
pools: {
  warehouse_agents: { tools: ["warehouse"], members: ["agent:assistant"] },
  warehouse_people: { tools: ["warehouse_personal"], members: ["user_alice"] },
},
```

Replace `user_alice` with Alice's admitted principal ID. Agents have no principal;
`authScope: "personal"` connectors never appear for them, even if included in a
pool's tools. The shared connection uses its fixed service account for every
member; the personal connection uses each person's own encrypted OAuth grant.
People connect through `authorize_connector` or their member page. Follow
[Add a person](#add-a-person), [agent tokens](#issue-rotate-or-revoke-an-agent-token)
and [shared credential ownership](#connect-a-shared-credential) for admission and
pool membership. The request-token connection gets its key from deployment
configuration and does not need a credential-vault slot.

#### Google-side setup

1. Enable the BigQuery API in the Google Cloud project and confirm that the
   BigQuery MCP service is available under the project's organization policies.
   Google's current setup uses `https://bigquery.googleapis.com/mcp` and API
   enablement; follow its current server setup if enablement requirements change.
   Grant the service account MCP Tool User (`roles/mcp.toolUser`) and BigQuery
   Job User (`roles/bigquery.jobUser`) on the project where queries run.
   [BigQuery MCP setup and required roles](https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp).
2. Grant BigQuery Data Viewer (`roles/bigquery.dataViewer`) on the datasets the
   service account may query. Dataset grants restrict data access separately
   from project-level job execution. Grant further permissions only for the
   operations you intend to expose; OAuth scopes do not replace IAM.
   [BigQuery IAM roles and grant levels](https://docs.cloud.google.com/bigquery/docs/access-control).
   Create a service-account JSON key and store it as
   `GOOGLE_SERVICE_ACCOUNT_JSON` in the deployment secret store; the helper
   does not use ADC, metadata-server credentials, or workload identity federation.
   [Service-account key creation](https://docs.cloud.google.com/iam/docs/keys-create-delete).
3. For the personal connection, configure Google Auth Platform branding,
   audience and data access. Choose **Internal** for an application restricted to
   people in your Workspace organization, using a project belonging to that
   organization. Internal consent does not grant dataset access; each person
   still needs the applicable IAM permissions.
   [Configure consent and audience](https://developers.google.com/workspace/guides/configure-oauth-consent).
4. Create a **Web application** OAuth client under Google Auth Platform → Clients.
   Register the exact Connecta callback, for example
   `https://connecta.example/oauth/callback/warehouse_personal`, using the
   deployment's configured public origin. Store its client ID and secret as
   deployment secrets. Google's hosted MCP servers do not support DCR or client
   metadata documents, so configure the static `auth.client` shown above.
   [Web OAuth client setup](https://docs.cloud.google.com/mcp/set-up-authentication-mcp-servers#web),
   [Google MCP registration limitations](https://docs.cloud.google.com/mcp/authenticate-mcp#limitations).

The pre-registered client path supports Google's exact issuer and
`client_secret_post`; Google's [discovery document](https://accounts.google.com/.well-known/openid-configuration)
advertises that method, PKCE S256, and `https://oauth2.googleapis.com/token`.
The personal example needs no `authorizationParams`: Connecta's
[Google offline-access defaults](#google-offline-access-defaults) add
`access_type=offline` to obtain a refresh token and `prompt=consent` so a
reconnect also receives one. See
[Google's offline-access requirements](https://developers.google.com/identity/protocols/oauth2/web-server#offline).
Connecta retains the stored refresh token when a successful refresh response
omits `refresh_token`, allowing later refreshes with that same token. A grant
obtained without these parameters holds no refresh token; Disconnect and
reconnect it once.
Live Google consent and project-specific permissions still need verification
against the operator's project.
