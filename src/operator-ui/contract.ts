import type { ActivityOutcome } from "../activity.js";
import type { ConnectaConfigDescription } from "../describe-config.js";
import type { ConnectorStatus, ConnectorToolDescription } from "../types.js";
import type { UiProblem } from "./model.js";

export type OperatorPage = "overview" | "endpoints" | "settings" | "connector" | "tokens" | "connections" | "activity";

/** The registry's final verdict, independent of whether the viewer's endpoint is read-only. */
export interface OperatorTool extends ConnectorToolDescription {
  address: string;
  classification: "read" | "write";
}

export interface OperatorLastCall {
  at: string;
  outcome: ActivityOutcome;
}

export interface OperatorConnectorOverlay {
  id: string;
  status: ConnectorStatus["state"];
  /** Selected downstream client mechanism, when a client has been selected. */
  auth?: { registrationPath: NonNullable<ConnectorStatus["registrationPath"]> };
  /** The connected downstream account a verified sign-in bound, when `ok` and the connector checks accounts. */
  account?: string;
  problem?: UiProblem;
  tools: OperatorTool[];
  /** Age of the last complete listing; a persisted catalog keeps its original fetch time. Static or unobserved catalogs have no age. */
  catalogAgeMs: number | null;
  /** Latest visible call in the bounded activity window, or null when unknown. */
  lastCall: OperatorLastCall | null;
  /**
   * Age of the stored status observation this row shows, when it came from
   * storage rather than a live read. Its tools may be empty until a live read.
   */
  observedAgeMs?: number;
  /**
   * Browser-only: when that stored observation was made, in epoch
   * milliseconds, fixed once as the row lands so its age keeps counting.
   */
  observedAt?: number;
  /** Browser-only: the stored observation's tool count, while `tools` waits for a live read. */
  storedToolCount?: number;
}

/** Whole connector access, or exact tool grants. `requireReadOnly` is always false. */
export interface OperatorGrant {
  connectorId: string;
  tools: "all" | Array<{ name: string; requireReadOnly: boolean }>;
}

export type OperatorRole = "maintainer" | "member";

export type OperatorMember =
  | { kind: "human"; namespace: string; id: string; label: string | null }
  | { kind: "agent"; name: string };

export interface OperatorPoolV2 {
  name: string;
  /** `/mcp` for a pool of people, null for a pool of agents. */
  humanPath: string | null;
  /** `/agent/<name>` for a pool of agents, null for a pool of people. */
  agentPath: string | null;
  readOnly: boolean;
  surface: "meta" | "native";
  executeCode: boolean;
  /** Workspace address agents act as; null in the member view. */
  owner: string | null;
  /** The pool's declared tools, unfiltered, with its `writes` merged in. */
  tools: OperatorGrant[];
  /** Exact write grants on connectors the pool serves read-only, as `connector.tool` addresses; [] when none. */
  writes: string[];
  /** Connector ids the pool's `readOnly` lists; [] when it is a boolean or inherited. */
  readOnlyConnectors: string[];
  /** Connector ids kept off the model's roster. Maintainer view only; [] for members. */
  unlisted: string[];
  /** Maintainer view only; [] for members. */
  members: OperatorMember[];
}

/** Plain /mcp. Maintainer view only; null for members. */
export interface OperatorRootEndpoint {
  /** `/mcp`. */
  path: string;
  readOnly: boolean;
  /** Humans only. */
  maintainers: OperatorMember[];
}

/** What a person may see about one connector they reach. */
export interface OperatorMemberConnector {
  id: string;
  title: string;
  pools: string[];
  authScope: "shared" | "personal";
  /** Tools their pools grant. */
  tools: Array<{ address: string; classification: "read" | "write" }>;
  /**
   * Own connection state for personal connectors; null for shared ones, except
   * in `OperatorConnections.shared`, where it is the deployment's one connection.
   * `account` is the downstream account their grant is bound to, present only
   * when `ok` and the connector checks accounts.
   */
  connection: { state: ConnectorStatus["state"]; problem?: UiProblem; account?: string } | null;
  /** What the person may do. Always "none" for one using another's grant, and for shared connectors outside `OperatorConnections.shared`. */
  manage: OperatorMemberManage;
  /** The connector whose OAuth grant this one uses, which the member connects instead. */
  grantOwner?: string;
}

/**
 * Actions the routes accept for this person. OAuth `connect` is
 * `POST /ui/oauth/<id>?mode=continue`, `restart` is `POST ?mode=restart` and
 * `disconnect` is `DELETE`; `reconnectKeepsGrant` is present only for
 * account-checked `api()` OAuth, whose current connection keeps working until
 * a new sign-in is accepted.
 */
export type OperatorMemberManage =
  | { kind: "none" }
  | { kind: "oauth"; reconnectKeepsGrant?: true; actions: Array<"connect" | "restart" | "disconnect"> }
  | {
      /** `/ui/credentials/<id>`: the person's own partition, or the shared one for a shared connector. */
      kind: "credential";
      label: string;
      description?: string;
      /** Labels and names, never values. */
      fields?: Array<{ name: string; label: string; description?: string }>;
      /** Present when a new value can be tested before it is saved: `PUT` with `verify: "test"`. */
      testable?: true;
      actions: Array<"save" | "test" | "clear">;
    };

export interface OperatorAgent {
  name: string;
  pools: string[];
  /**
   * Supported credential kinds from this agent's deployment declaration. They grant
   * nothing: `access_token` also needs the managed token module, `vercel_oidc` the
   * agent's own workload binding.
   */
  credentialTypes: Array<"access_token" | "vercel_oidc">;
  /**
   * The agent's token slot. Null when the managed token module is absent. `revision` is the same opaque value GET
   * /ui/access-tokens lists for the slot, on every state including "none":
   * it changes on every commit to the slot, and a token mutation sends it as
   * `expect`, so one decided from a stale view refuses with 409 `slot_changed`.
   */
  token:
    | null
    | { state: "none"; revision: string }
    | { state: "issued"; issuedAt: string; revision: string }
    | { state: "revoked"; revokedAt: string; revision: string };
  /**
   * Latest successful admission to the agent's pool, sampled at most once a minute and
   * not proof of a completed call, or visible historical activity; null when unknown or withheld.
   */
  lastSeenAt: string | null;
}

/**
 * Where a shared connector's credential comes from:
 * - "vault": a declared operator credential slot that holds a saved value;
 * - "secret": a declared slot with at least one field bound to a secret source, read
 *   from that store on each call; `savedAt` is when the binding was saved;
 * - "missing": a declared slot, or a shared OAuth connector, with nothing saved yet;
 * - "oauth": a shared OAuth grant, even when the grant is vault-sealed;
 * - "config": supplied by deployment code or environment (literal headers, env values,
 *   request-token callbacks, `api()` handlers that hold their own credentials), never shown;
 * - "unauthenticated": the connector declares no auth at all.
 * A token minted per request follows its underlying credential (a GitHub App key from a
 * slot is "vault", from code is "config"). Absence of a slot alone never means
 * "unauthenticated": that needs a connector that declares no auth.
 */
export type OperatorSharedSource = "vault" | "secret" | "missing" | "oauth" | "config" | "unauthenticated";

/**
 * Whose credential a connector uses on one endpoint. `shared.savedAt` is set only
 * for "vault" and "secret"; an OAuth grant carries no saved time. `personal`
 * counts the endpoint's people and those whose own partition holds a credential
 * of the declared shape or reports `ok`. `workspace` maps humans to themselves
 * and agents to the pool owner; its `agents` is null on plain /mcp, which admits
 * no agents, and in an ownerless pool, whose agents do not see the connector.
 * `workspaceFixed` acts as one subject for every caller.
 */
export type OperatorRunsAs =
  | { kind: "shared"; source: OperatorSharedSource; savedAt: string | null }
  | { kind: "personal"; connectedMembers: number; members: number }
  | { kind: "workspace"; humans: "self"; agents: string | null }
  | { kind: "workspaceFixed"; subject: string };

/** One per connector for plain /mcp and for each pool that serves it. */
export interface OperatorConnectorPoolCell {
  connectorId: string;
  /** Null is plain /mcp. */
  pool: string | null;
  /** Connector-relative tool names, as in `OperatorGrant`, not addresses. */
  tools: "all" | string[];
  runsAs: OperatorRunsAs;
}

/** A Workspace connector that acts as the caller's own mapped account, with nothing for them to connect. */
export interface OperatorDelegatedConnector {
  id: string;
  title: string;
  /** The Workspace address its calls act as for this person. */
  account: string;
}

/**
 * The connections the caller may manage, as `GET /ui/api/connections` serves
 * them to the deployment's own pages and to `appOrigins` apps.
 * A maintainer's rows name no pool.
 */
export interface OperatorConnections {
  schemaVersion: 1;
  connectors: OperatorMemberConnector[];
  /**
   * The Workspace connectors the caller reaches through domain-wide delegation
   * as themselves. One whose `subject` mapping has no address for them, or
   * fails, is left out. The address comes from configuration: Google is not asked.
   */
  delegated: OperatorDelegatedConnector[];
  /**
   * The shared connections a maintainer may manage from here, each one used by
   * everyone whose endpoint serves it. Empty for anyone else, and from an app
   * origin that is not in `sharedAppOrigins`. A shared connector whose
   * credential comes from configuration has nothing to manage and is left out.
   */
  shared: OperatorMemberConnector[];
  /** Opaque admitted identity partition; never an authorization credential. */
  viewerKey: string;
}

/** Served for both roles; a field a role does not receive is null or empty, never omitted. */
export interface OperatorUiContractV2 {
  schemaVersion: 2;
  role: OperatorRole;
  /** Maintainer only; null for members. */
  config: ConnectaConfigDescription | null;
  /**
   * Each config leaf's provenance: "config" when the option was present, whatever its
   * value. Maintainer only; null for members.
   */
  configSources: Record<string, "default" | "config"> | null;
  live: {
    /** Maintainer only; [] for members. */
    connectors: OperatorConnectorOverlay[];
    /** "forbidden" for members. */
    activity: "available" | "unconfigured" | "forbidden" | "unavailable";
  };
  /** Maintainer only. */
  root: OperatorRootEndpoint | null;
  /** Maintainer: all; member: their pools, owner null, members []. */
  pools: OperatorPoolV2[];
  /** Every agent declared in code, in deployment order. Maintainer only; [] for members. */
  agents: OperatorAgent[];
  /** Maintainer only; [] for members. */
  matrix: OperatorConnectorPoolCell[];
  /** Member only; [] for maintainers, who read live.connectors. */
  connectors: OperatorMemberConnector[];
  you: {
    /** An interactive sign-in, which credential and token management require. */
    interactive: boolean;
    /** Opaque admitted identity partition; never an authorization credential. */
    viewerKey: string;
  };
}

/** The operator contract `GET /ui/api/config` serves. */
export type OperatorUiContract = OperatorUiContractV2;
