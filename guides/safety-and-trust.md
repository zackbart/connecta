# Safety and trust

Connecta helps limit tool access. It does not approve every action or
guarantee that returned business data is safe to share. Your operator—the
person or team running the server—chooses accounts, access, and approval rules.

Connecta checks who is calling and which tools they can use. Only deployments
with no inbound authentication of any kind admit anonymous callers at `/mcp`;
they receive the tool list permitted for anonymous callers.

The [operator documentation](../documentation/README.md) owns exact setup
and behavior. This guide explains the boundaries and their limits.

## A timeout can leave a change's status unknown

A **write** changes something: a record, payment, permission, or other service
state. The service might apply it even when no answer comes back. Check the
current record or service history before trying again.

For tools classified as writes, once Connecta sends a change, it never
automatically sends it again. This includes a timeout or a lost response.
That does not promise the service completed it exactly once. A new request
or a rerun of a program can repeat the action.

```mermaid
sequenceDiagram
    participant A as Agent
    participant C as Connecta
    participant S as Service
    A->>C: Request a write
    C->>S: Send once
    S->>S: The write may have applied
    S--xC: Response lost or deadline reached
    C-->>A: Outcome unknown, do not blindly repeat
    A->>C: Check current state or history
    C->>S: Read available evidence
    S-->>C: Current state or history
    C-->>A: Investigate further if still uncertain
```

An **unknown outcome** means Connecta cannot prove whether the change
happened. A read may help, but may not settle it. If the answer is still
unclear, stop and investigate.

Do not repeat a successful change just to recover its output either.
The [write contract](../documentation/code-mode.md#writes) and
[result recovery guide](../documentation/meta-tools.md#paging-with-connectaresult)
explain how to check the service or retrieve retained output.

## Read-only blocks actions that change data

When using Connecta's search tools, a read-only pool shows refused writes as
not callable; the app's direct native tool list omits them. An agent can
tell you the change exists but is not allowed here, and refuses attempts to call
them before sending anything. Guessing a tool name or asking from a program
does not bypass it. A read-only pool can still name a few exact write actions
it allows; every other write stays refused, including one a service adds
later. A pool can also be read-only for some of its connections and writable
for the rest. A whole service connection can also be read-only; a writable pool
cannot reopen that connection for writes.

```mermaid
flowchart LR
    Call["Requested action"] --> Allowed{"Pool allows this tool?"}
    Allowed -->|No| Refuse["Refuse"]
    Allowed -->|Yes| Write{"Marked as a write?"}
    Write -->|No| Run["Check inputs and send"]
    Write -->|Yes| ReadOnly{"Connection read-only, or pool read-only without naming this write?"}
    ReadOnly -->|Yes| Refuse
    ReadOnly -->|No| Run
```

Read-only protection and the single-attempt rule depend on truthful
classification: the labels identifying actions that change data. Missing
or contradictory read hints count as writes, but a service can mislabel an
action and an operator can override its label. Use restricted service
credentials as another boundary where possible.

The AI app decides whether to prompt for approval; the Eve helper defaults to
unattended authorized writes. Connecta enforces its current classifications,
which may lag vendor changes or misstate an action. Read programs refuse calls
Connecta classifies as writes, subject to the documented exceptions. They can
still read, so a page's text can try to talk an agent into sending data through
a read action. Connecta does not pause a program to ask a person partway through.
See [tool presentation and catalog freshness](../documentation/meta-tools.md#tool-presentation)
and [read programs](../documentation/meta-tools.md#read-programs).

See [read-only setup](../documentation/integrating.md#make-one-connection-read-only)
and the [write policy](../documentation/code-mode.md#writes) for exact rules.

## Keep credentials private and enable the vault

The agent receives tool results without needing the service credential used
to make the call. Redaction removes known secrets from output, but is not a
general detector for every secret or piece of personal data in a record.

With the encrypted credential vault configured, Connecta seals stored
downstream credentials and OAuth tokens and binds each to its connector and
owner. Without a vault, stored OAuth tokens are kept in plaintext, so enable
the vault **before connecting accounts**. Follow
[shared credential setup](../documentation/auth.md#connect-a-shared-credential)
and [OAuth storage rules](../documentation/auth.md#downstream-oauth-state-at-rest).

If your team already keeps service keys in a password manager or secrets
store, a maintainer can point a shared credential at the entry from its
credential form instead of pasting a copy. Connecta reads it on each call and never stores the value, and
each store is limited in code to the vaults it may read. See
[secret sources](../documentation/auth.md#read-a-credential-from-a-secret-source).

Maintained integrations also withhold reviewed sensitive values. A value
shown as `[redacted]` is unavailable, not a usable credential. Redaction
covers known values and supported forms; a malicious service can transform
data into forms outside that coverage.

Connecta's activity, status, and logs omit arguments, results, program source,
and raw downstream error text. Your AI app, proxies, and other logging systems
need their own data-handling policies. Keep agent tokens in the app's secret
store, outside prompts, source files, and logs.

The [operator data contract](../documentation/operator-ui.md#operator-data-contract)
explains activity disclosure.

## A credential proves an agent, not a person

Anyone holding an agent's `cta_` token can act as that agent. Vercel workload
identity uses a signed project token instead. It removes the separately
provisioned Connecta secret, while still trusting whoever can obtain the
project token.

```mermaid
flowchart TB
    Saved["Agent-token holder"] --> Agent["Declared agent"]
    Project["Trusted Vercel project-token holder"] --> Agent
    Agent --> Pools["Configured pools"]
    Pools --> Accounts["Assigned service accounts"]
```

Trust project code, build steps, and services receiving a Vercel token with
the same agent access. Preview or development environments should be enabled
only if they deserve that access too. A token holder may obtain fresh tokens,
so access can outlast the original token's expiry.

When both methods are enabled, stopping one leaves the other active.
Removing the declared agent stops both. Revocation does not recall requests
already admitted. Neither method identifies the human chatting with the agent.

The [token guide](../documentation/auth.md#issue-rotate-or-revoke-an-agent-token)
and [Vercel trust guide](../documentation/auth.md#vercel-workload-credentials)
own availability, project/environment choices, and revocation details.

## Forward the caller to services behind the same Access team

When people sign in to Connecta through Cloudflare Access, a connection to
one of the organization's own services can pass along the person's own
Access sign-in instead of a shared key. The service checks that sign-in
itself and sees the actual person, so nobody authorizes each connection
separately and no shared token can act for everyone.

```mermaid
flowchart LR
    Person["Person signed in through Access"] --> Connecta["Connecta"]
    Connecta -- "the person's own Access token, over a service binding" --> Service["Your service"]
    Service --> Check["Verifies the token for Connecta's Access app"]
```

```ts
remoteMcp("notes", {
  url: "https://notes.example.com/mcp",
  fetch: (input, init) => env.NOTES.fetch(input, init),
  auth: { type: "caller", kind: "cloudflare-access", header: "cf-access-jwt-assertion" },
});
```

Each connection opts in; nothing is forwarded otherwise. Connecta passes a
sign-in along only after checking it against the Access team's own keys, so
`cloudflareAccessAuth()` needs its `assertion` team and audience configured
for this. Agents have no
person's sign-in to pass along, so such a connection refuses them unless the
deployment gives agents a token of their own. The sign-in is a bearer
credential until it expires, so prefer a service binding, which keeps it off
the public internet, and accept Connecta's Access audience only in the
services meant to receive it. Connecta never logs, stores or shows it.

[Caller forwarding](../documentation/auth.md#forwarding-the-callers-own-credential)
owns the configuration, the downstream verification and the security rules.

## What the operator remains responsible for

| Decision                       | Why it matters                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Inbound authentication         | Only deployments with no inbound authentication of any kind admit anonymous callers at `/mcp`, with the tool list permitted to them. Agent credentials count as inbound authentication; see [identity and visibility](../documentation/auth.md#principals-visibility-and-operators). |
| Enable the credential vault    | Encrypt stored credentials and OAuth tokens before connecting accounts.                                                                                                                                                                                                              |
| Pool membership and tools      | Each member can use every action that pool grants.                                                                                                                                                                                                                                   |
| Service permissions            | A shared credential uses the same account for every member.                                                                                                                                                                                                                          |
| Forwarded identity             | A service that trusts a forwarded person must accept it only from this deployment.                                                                                                                                                                                                   |
| Approval policy                | A writable pool can run unattended; the Eve helper defaults to that behavior.                                                                                                                                                                                                        |
| Tool classification            | Labels must match the service's actual behavior.                                                                                                                                                                                                                                     |
| Deployment and secret handling | Enable the credential vault; protect storage, encryption keys, backups, ingress, and the agent host.                                                                                                                                                                                 |
| Conversation routing           | Keep private results out of broader chats.                                                                                                                                                                                                                                           |
| Uncertain changes              | Check the service before requesting another change.                                                                                                                                                                                                                                  |

For concrete steps, use [deployment operations](../documentation/deploying.md),
[agent pool layout](../documentation/auth.md#organizing-an-agents-pools), and
[Connecting agents](./connecting-agents.md). The [security policy](../SECURITY.md)
explains how to report a problem.
