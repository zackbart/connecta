/**
 * connecta on Cloudflare Workers: this deployment's configuration.
 *
 * One MCP endpoint aggregating a downstream remote MCP and an HTTP API, guarded
 * by Cloudflare Access. It needs three resources and nothing else: one D1
 * database (CONNECTA_DB) holding every piece of state, the Worker Loader
 * binding (LOADER) behind execute_code, and two secrets: DOWNSTREAM_TOKEN for
 * the example Notion connector and CREDENTIAL_ENCRYPTION_KEY sealing
 * credentials in that database. Access
 * admits the request before this Worker runs and supplies trusted human
 * identity through ctx.access. Machines use stored cta_ tokens inside connecta.
 *
 * The shipped Alchemy stack requires CREDENTIAL_ENCRYPTION_KEY for the vault.
 * Activity history is enabled by CONNECTA_ACTIVITY ("on"). See ../README.md#deploy
 * for setup and deployment, including the D1 name preflight check.

 */
import { api, defineConfig, remoteMcp } from "@zackbart/connecta";
import { activityHistory } from "@zackbart/connecta/activity";
import { accessTokens } from "@zackbart/connecta/auth/access-tokens";
import { cloudflareAccessAuth } from "@zackbart/connecta/auth/cloudflare-access";
import { encryptedCredentialVault } from "@zackbart/connecta/credentials";
import { d1ActivityStore, d1Storage } from "@zackbart/connecta/d1";
import { operatorUi } from "@zackbart/connecta/ui";
import { workerExecutor } from "@zackbart/connecta/worker";

export interface Env {
  /** The one D1 database: OAuth grants, sealed credentials, catalogs, tokens, activity. */
  CONNECTA_DB: D1Database;
  /**
   * Base64 32-byte AES key encrypting operator-managed credentials in D1.
   * The shipped Alchemy stack requires this secret. To run without a vault,
   * remove its binding from the stack. Without a vault the UI cannot manage
   * declared credential slots, and downstream OAuth grants are stored in
   * plaintext. Never put the key in D1, since it protects D1.
   */
  CREDENTIAL_ENCRYPTION_KEY?: string;
  DOWNSTREAM_TOKEN: string;
  PUBLIC_URL: string;
  /** Comma-separated Access user ids (user_uuid, else email) of the maintainers. */
  CONNECTA_MAINTAINERS: string;
  /** "on" switches on activity history, in CONNECTA_DB. */
  CONNECTA_ACTIVITY?: string;
  /**
   * Worker Loader binding (alchemy.run.ts `LOADER`) powering
   * execute_code. Dynamic Workers require the Workers Paid plan.
   */
  LOADER: WorkerLoader;
}

export default defineConfig((env: Env) => {
  const storage = d1Storage(env.CONNECTA_DB);
  return {
    publicUrl: env.PUBLIC_URL,
    storage,
    // Required default for the maintainer endpoint and pools. Pools can override
    // it. A read-only pool may allow exact writes via writes. Search and describe
    // mark refused writes callable: false. The MCP host controls approval.
    readOnly: false,
    // Required adapter owns each run's handles; direct upstream construction throws.
    executor: workerExecutor({ loader: env.LOADER }),
    // Remote MCP servers built on the MCP TypeScript SDK mark every tool list
    // immediately stale (ttlMs: 0) by default. Reuse such a list for this many
    // seconds; a tool the server adds or reclassifies from read to write
    // may go unseen until then. 0 relists on every request.
    discovery: { catalogZeroTtlSeconds: 300 },
    // Access owns edge admission and proves human identity for MCP and the
    // operator pages. Agents use /agent/<pool>, which Access bypasses and
    // connecta authenticates with the cta_ bearer alone; a service identity
    // alone is refused everywhere.
    auth: [cloudflareAccessAuth()],
    // Machine clients are agents declared here by name, each with one cta_
    // token. A signed-in maintainer issues, rotates, and revokes it
    // in the operator UI; removing a name stops its token on the next request.
    agents: ["ci"],
    // Always installed over the same D1 storage. An agent with no issued token
    // admits nothing.
    accessTokens: accessTokens(storage),
    // Access proves identity. Maintainers use /mcp without a named pool,
    // manage shared credentials and agent tokens, and read activity. Other
    // people listed in a pool use that pool at the same /mcp URL and get their
    // own connection-management view. Connector members narrow both. Startup refuses an empty maintainer list.
    maintainers: env.CONNECTA_MAINTAINERS.split(",")
      .map((id) => id.trim())
      .filter(Boolean),
    // Everyone else uses a pool that lists them, which serves its
    // tools: people at plain /mcp (one pool per person, never a maintainer),
    // agents at /agent/<pool>. Members are
    // Access user ids or "agent:<agent>". The starter pool is the agent's base
    // pool (shared connectors, no owner), named after the agent as the agent
    // pool layout requires.
    // Each pool lists only people or only agents; share tool lists across separate pools.
    pools: { ci: { tools: ["echo"], members: ["agent:ci"] } },
    // Connectors that declare a `credential` slot become editable by a
    // maintainer (shared) or by the member it belongs to (personal),
    // encrypted with this key before anything reaches D1. A saved replacement
    // takes effect on the next call; credentials fail at use.
    vault: env.CREDENTIAL_ENCRYPTION_KEY ? encryptedCredentialVault(storage, env.CREDENTIAL_ENCRYPTION_KEY) : undefined,
    // Payload-free activity at /ui/api/activity in CONNECTA_DB. The shared
    // D1 mapping persists the build version and validated client facts, and
    // adds nullable columns to old tables. Each write prunes expired rows.
    activity:
      env.CONNECTA_ACTIVITY === "on"
        ? activityHistory({
            store: d1ActivityStore(env.CONNECTA_DB, { retentionDays: 90 }),
            deploymentId: "production",
          })
        : undefined,
    // Branding is code too: operatorUi({ branding }).
    ui: operatorUi(),
    connectors: [
      remoteMcp("notion", {
        url: "https://mcp.notion.com/mcp",
        description: "Notion — pages, databases, comments (static token)",
        auth: {
          type: "headers",
          headers: { Authorization: `Bearer ${env.DOWNSTREAM_TOKEN}` },
          // The vault-backed alternative for a downstream that authenticates
          // with a static key: the operator manages it inside its connection
          // in the operator UI, so no Worker secret holds it.
          //   type: "credential",
          //   credential: { label: "Downstream token accepted by the hosted server" },
        },
        // Use `authScope: "personal"` with OAuth or credential auth when each
        // Access user connects their own downstream account. Literal headers
        // are deployment-owned and cannot be personal.
      }),
      api("echo", {
        description: "Echo — text transforms",
        // What a vault-backed connector adds — an operator edits this slot
        // inside its connection and the handler reads it with
        // `await ctx.credential?.get()`, so the secret never lives in source:
        //   credential: { label: "API token" },
        tools: [
          {
            name: "shout",
            description: "Uppercase the given text.",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string", description: "Text to uppercase." },
              },
              required: ["text"],
            },
            annotations: { readOnlyHint: true },
            handler: async (args: { text: string }) => ({
              shouted: args.text.toUpperCase(),
            }),
          },
        ],
      }),
    ],
  };
});
