// Read-only facts for operator pages. Runtime implementations stay outside
// this file so both the browser and connecta/ui can consume its types.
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
  /** Age of the last complete listing. Static or unobserved catalogs have no age. */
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

/** Whole connector access, or exact tool grants. `requireReadOnly` is always false since guarded grants were removed. */
export interface OperatorGrant {
  connectorId: string;
  tools: "all" | Array<{ name: string; requireReadOnly: boolean }>;
}

// Contract v2, frozen by decisions/0006-pools-are-the-access-model.md and
// served by `GET /ui/api/config` for both roles. Maintainer-only fields
// are null or empty in the member view, never omitted.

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
  /** A read-only pool's exact write grants as `connector.tool` addresses; [] when none. */
  writes: string[];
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

/** What a member may see about one connector in their pools. */
export interface OperatorMemberConnector {
  id: string;
  title: string;
  pools: string[];
  authScope: "shared" | "personal";
  /** Tools their pools grant. */
  tools: Array<{ address: string; classification: "read" | "write" }>;
  /**
   * Own connection state for personal connectors; null for shared ones.
   * `account` is the downstream account their grant is bound to, present only
   * when `ok` and the connector checks accounts.
   */
  connection: { state: ConnectorStatus["state"]; problem?: UiProblem; account?: string } | null;
  /** What the member may do. Always "none" for shared connectors and for one using another's grant. */
  manage: OperatorMemberManage;
  /** The connector whose OAuth grant this one uses, which the member connects instead. */
  grantOwner?: string;
}

export type OperatorMemberManage =
  | { kind: "none" }
  // reconnectKeepsGrant is present only for account-checked api() OAuth.
  // connect: POST /ui/oauth/<id>?mode=continue; restart: POST ?mode=restart; disconnect: DELETE
  | { kind: "oauth"; reconnectKeepsGrant?: true; actions: Array<"connect" | "restart" | "disconnect"> }
  | {
      /** /ui/credentials/<id>, the member's own partition. */
      kind: "credential";
      label: string;
      description?: string;
      /** Labels and names, never values. */
      fields?: Array<{ name: string; label: string; description?: string }>;
      actions: Array<"save" | "test" | "clear">;
    };

export interface OperatorAgent {
  name: string;
  pools: string[];
  /** Supported credential kinds from this agent's deployment declaration. */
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
  /** Latest successful endpoint admission or visible historical activity; null when unknown or withheld. */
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

export type OperatorRunsAs =
  // `savedAt` is set only for "vault", "secret" and "oauth".
  | { kind: "shared"; source: OperatorSharedSource; savedAt: string | null }
  | { kind: "personal"; connectedMembers: number; members: number }
  // Mapping subject: humans act as themselves; agents act as the pool owner.
  // `agents` is null on plain /mcp (`pool: null`), which admits no agents, and
  // in an ownerless pool, whose agents do not see the connector.
  | { kind: "workspace"; humans: "self"; agents: string | null }
  // Fixed subject: every caller acts as it.
  | { kind: "workspaceFixed"; subject: string };

export interface OperatorConnectorPoolCell {
  connectorId: string;
  /** Null is plain /mcp. */
  pool: string | null;
  /** Connector-relative tool names, as in `OperatorGrant`, not addresses. */
  tools: "all" | string[];
  runsAs: OperatorRunsAs;
}

export interface OperatorUiContractV2 {
  schemaVersion: 2;
  role: OperatorRole;
  /** Maintainer only; null for members. */
  config: ConnectaConfigDescription | null;
  /** Leaf provenance for Settings, as in v1. Maintainer only; null for members. */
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
  /** Maintainer only; [] for members. */
  agents: OperatorAgent[];
  /** Maintainer only; [] for members. */
  matrix: OperatorConnectorPoolCell[];
  /** Member only; [] for maintainers, who read live.connectors. */
  connectors: OperatorMemberConnector[];
  you: {
    interactive: boolean;
    /** Opaque admitted identity partition; never an authorization credential. */
    viewerKey: string;
  };
}

/** The operator contract `GET /ui/api/config` serves; schema version 1 was removed. */
export type OperatorUiContract = OperatorUiContractV2;
