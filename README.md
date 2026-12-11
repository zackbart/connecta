# connecta

**One connection between your agent and the services you choose.**

Connecta puts the services your agent needs behind one connection. It uses
**Model Context Protocol (MCP)**, a standard that lets AI apps use tools.
You run Connecta and choose what each agent may access.

```mermaid
flowchart LR
    Agents["Agent apps and people"] --> Pools
    subgraph Connecta["Your Connecta server"]
        Pools["Pools<br/>which tools each caller can use"] --> Checks["Access checks<br/>reads · changes · secrets"]
    end
    Checks --> Stripe
    Checks --> Google["Google Workspace"]
    Checks --> Other["Other services"]
```

A tool is an action, such as finding a ticket or updating a record. The agent
can call one action directly or combine several in a short program inside
Connecta. The program can return a small answer instead of every record.
Connecta supplies the service credentials, so the agent doesn't need them.

## What you can connect

Maintained connections: <!-- providers:start -->Breeze ChMS, Church Community Builder, Cloudflare, GitHub, Gmail, Google Calendar, Google Docs, Google Drive, Google Forms, Google Meet, Google People (Contacts and directory), Google Sheets, Google Slides, Granola, Intercom, Overflow, Planning Center, QuickBooks Online, Stripe, Tithe.ly, and Vercel<!-- providers:end -->.

A Google account can be connected once for every Google product it uses, with
one sign-in per person.

Maintained API providers pair reviewed vendor contracts with tools built by
Connecta. See the [API sources and tool inventory](./documentation/providers.md#api-sources-and-tool-inventory)
for each provider's named workflows and reviewed API tools.

You can also connect another hosted MCP tool server through `remoteMcp()`,
which discovers the server's live tool catalog, or describe an API Connecta
should call.

Your team's own Agent Skills, such as how you review a pull request, can be
served to every agent that connects, with their supporting files, and limited
to the pools that should see them. Write them in deployment code, or keep them
reviewed and versioned in GitHub. Connecta checks for updates when an agent
reads skills and the cached snapshot is due for a refresh. See
[deployment skill sources](./documentation/meta-tools.md#deployment-skill-sources).

## What it protects

| Boundary         | What Connecta does                                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access           | A pool limits the tools its members can reach; it lists only people or only agents.                                                                                              |
| Writes           | For tools marked as writes, once a change is sent, Connecta won't automatically send it again.                                                                                   |
| Secrets          | Known secrets are redacted from agent output. Enable the credential vault to encrypt stored credentials and OAuth tokens, or read shared credentials from your own secret store. |
| Read-only access | Read-only access blocks tools marked as writes unless the pool names specific exceptions. A read-only connection blocks its writes everywhere.                                   |

Read-only protection and single-attempt writes depend on truthful tool labels.
The AI app using Connecta decides when to ask for approval; a writable pool
can write unattended. [Safety and trust](./guides/safety-and-trust.md)
explains these boundaries and their limits.

## Try it in three steps

You'll need somewhere to run Connecta and permission to connect the service
accounts you choose. Creating the project is the start of setup; account
connections and access rules still need configuring.

1. **Create a deployment.** Use Node 22.13 or later for the Node template:

   ```sh
   npx @zackbart/connecta init my-connecta
   cd my-connecta
   npm install
   ```

2. **Choose services and access.** Your operator—the person or team running
   Connecta—can use a coding assistant as a setup agent. Give that assistant
   the [operator documentation](./documentation/README.md). It configures
   services, enables the credential vault, connects accounts, and configures
   inbound sign-in before exposing the server. Without inbound authentication,
   anyone who can reach plain `/mcp` can use its available tools.
3. **Connect your AI app.** This app is the MCP client: it uses Connecta's
   tools on your agent's behalf. With sign-in configured, people connect at plain
   `/mcp`. Sign-in selects their assigned pool. Maintainers can use the
   connectors their memberships allow across the deployment. Agents use the pool
   address and authentication method supplied by your operator. [Connecting agents](./guides/connecting-agents.md)
   explains what to ask for; the [deployment guide](./documentation/deploying.md)
   has runnable steps and [settings for common AI apps](./documentation/deploying.md#connect-an-mcp-host).

```mermaid
flowchart LR
    Create["1 · Create"] --> Configure["2 · Choose services + access"] --> Connect["3 · Connect your AI app"]
```

The package is `@zackbart/connecta` (`npm install @zackbart/connecta`). Run it
on Node, in Docker, or on Cloudflare Workers. The
[deployment guide](./documentation/deploying.md#choose-a-deployment) covers each.

Connecta checks Cloudflare Access, Vercel and Google sign-in tokens with
`@zackbart/edge-auth`, a dependency-free verifier this repository also
publishes for any Worker or Node service (on npm from 0.2.0). Its
[README](https://github.com/zackbart/connecta/blob/main/packages/edge-auth/README.md) covers using it on its own.

## Read a little more

| Guide                                               | What you'll understand                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| [How it works](./guides/how-it-works.md)            | Connectors, pools, people, and how a call reaches a service.             |
| [Connecting agents](./guides/connecting-agents.md)  | Agent tokens, Vercel identity, and the optional Eve helper.              |
| [Safety and trust](./guides/safety-and-trust.md)    | Uncertain changes, secrets, read-only access, and your responsibilities. |
| [Operator documentation](./documentation/README.md) | Setup, feature availability, upgrades, and exact contracts.              |

Upgrading? Follow the [upgrade guide](./documentation/upgrading.md).
1.0.0 is at its release-candidate stage. A plain install still gets 0.63.0; to
try the candidate, add the `rc` tag: `npx @zackbart/connecta@rc init my-connecta`
or `npm install @zackbart/connecta@rc`. The [changelog](./CHANGELOG.md) lists
what breaks. See also the [security policy](./SECURITY.md).
