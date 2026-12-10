import type { ConnectaConfigDescription } from "../describe-config.js";
import type { CatalogAccessObservation, ResourceTemplateRefusalCode } from "../types.js";
import type { OperatorConnectorOverlay, OperatorTool } from "./contract.js";

/** Tool verdicts, independent of whether the selected pool is read-only. */
export type UiToolSafety = "runs_in_programs" | "needs_approval";

export interface UiTool extends Pick<OperatorTool, "name" | "address" | "description"> {
  /** Absent only in payloads older than the field; the page then shows no badge. */
  safety?: UiToolSafety;
}

/**
 * What went wrong with a connector, as a closed set the server chooses from.
 * The browser keys both its on-screen description and a fixed fix prompt off
 * this. There is deliberately no message beside it: a connector's status
 * message can quote a downstream error body, so it goes to the deployment's
 * log and never into the operator payload.
 *
 * `auth_required` splits by who has to act: a downstream OAuth grant
 * (`oauth_required`, which also covers an expired or revoked grant — the
 * status seam cannot tell those apart), an operator-managed credential slot
 * (`credential_required`), or a secret that lives in deployment configuration
 * (`auth_required`). Principal forwarding instead reports `caller_refused`,
 * which has no secret-repair prompt.
 *
 * `connector_timeout` is a downstream that did not answer before the operator
 * page's deadline: slow or unreachable, not known to be broken. The page
 * stops retrying it on its own until someone asks with Refresh.
 */
export type UiProblem =
  | "connector_unavailable"
  | "connector_timeout"
  | "oauth_required"
  | "credential_required"
  | "auth_required"
  | "caller_refused"
  | "credential_mismatch"
  | "catalog_failed";

/** Where a bound credential field is read from. Never a value. */
export interface UiCredentialBinding {
  source: string;
  /** null when the deployment no longer configures that source. */
  sourceTitle: string | null;
  reference: string;
}

/** A configured secret source a shared credential's field may be bound to. Never its allowlist. */
export interface UiSecretSource {
  id: string;
  title: string;
  /** References to this source start with `<scheme>:`. */
  scheme: string;
}

/** A stored credential that cannot be used, by cause. */
export type UiCredentialProblem = "credential_mismatch" | "credential_unreadable";

interface UiCredentialField {
  name: string;
  label: string;
  description?: string;
  placeholder?: string;
  inputType: "email" | "password" | "text";
  /** null when metadata could not be read. */
  configured: boolean | null;
  lastFour?: string;
  updatedAt?: string;
  binding?: UiCredentialBinding;
}

/** Mirrors `CredentialVerification` in src/credential-verification.ts. */
export interface UiVerification {
  outcome: "ok" | "unverified" | UiCredentialFailure;
  observedAt: string;
}

/** Why a credential test failed, as the route reports it. */
export type UiCredentialFailure = "rejected" | "scope" | "unreachable" | "timeout" | "failed";

interface UiCredential {
  label: string;
  description?: string;
  placeholder?: string;
  fields?: UiCredentialField[];
  /** null when metadata could not be read. */
  configured: boolean | null;
  /** A stored value exists and may be deleted even if it cannot be decrypted. */
  removable?: boolean;
  lastFour?: string;
  updatedAt?: string;
  /** A single-value credential bound to a secret source. */
  binding?: UiCredentialBinding;
  /**
   * The sources its fields may be bound to. Present only on a shared
   * credential, for a maintainer, when the deployment configures sources and
   * its vault stores bindings.
   */
  secretSources?: UiSecretSource[];
  testable: boolean;
  error?: string;
  /** Present exactly when `error` is: the cause, for the fix prompt. */
  problem?: UiCredentialProblem;
  /**
   * Something true and non-blocking about a working credential — today, that
   * the vault still holds fields the connector has stopped declaring.
   * Distinct from `error`, which means the credential cannot be used.
   */
  notice?: string;
}

export interface UiConnector {
  /** Opaque admitted viewer partition, present on HTTP detail responses. */
  viewerKey?: string;
  /** Complete catalog and status from this detail request, when supported. */
  overlay?: OperatorConnectorOverlay;
  id: string;
  /** Downstream authentication owner. Older payload fixtures omit it as shared. */
  authScope?: "shared" | "personal";
  title?: string;
  description?: string;
  status: "loading" | OperatorConnectorOverlay["status"];
  /** What this maintainer may do with the connector. */
  permissions?: { use: boolean; manageSharedAuth: boolean; connectPersonal: boolean };
  /**
   * Why this connector is not usable, when it is not. See `UiProblem`. The
   * only failure detail the payload carries; the status message behind it is
   * logged on the server, not shipped.
   */
  problem?: UiProblem;
  authorizationUrl?: string;
  toolCount: number;
  tools: UiTool[];
  /** Age of the stored status observation this row shows; absent on a live read. */
  observedAgeMs?: number;
  /** Browser-only: the stored observation's time, fixed as the row lands. */
  observedAt?: number;
  /** This connector exposes manageable downstream OAuth lifecycle hooks. */
  oauth?: boolean;
  /** Account-checked api() OAuth keeps a live grant until an accepted sign-in replaces it. */
  reconnectKeepsGrant?: true;
  /** Selected downstream client identity mechanism; never a client ID or secret. */
  registrationPath?: "cimd" | "dcr" | "static";
  /** The connected downstream account a verified sign-in bound; only when `ok` and the connector checks accounts. */
  account?: string;
  credential?: UiCredential;
  /**
   * The stored last verification of this connector's operator-managed
   * credential. Absent when nothing has verified the save stored now. A
   * typed outcome and a time; never vendor text.
   */
  verification?: UiVerification;
  /**
   * Drift the last catalog refresh saw *in this runtime*
   * ([#343](https://github.com/zackbart/connecta/issues/343)). Four counts and
   * a timestamp: no tool name, no schema, no payload ever rides this field.
   * Absent means this process has observed no refresh — not that nothing
   * drifted — which is why the UI renders that as its own state rather than as
   * a clean one.
   */
  /** Last agent-facing catalog read in this runtime; never persisted. */
  catalogAccess?: CatalogAccessObservation;
  resourceTemplateRefusals?: ResourceTemplateRefusalCode[];
}

export type CredentialManagementCapability = "available" | "requires_operator" | "vault_not_configured" | "no_slots";

export interface UiData {
  /** Opaque admitted viewer partition, present on HTTP summaries. */
  viewerKey?: string;
  accessTokenManagement?: "available" | "requires_operator";
  serverInfo: Pick<ConnectaConfigDescription["server"], "name" | "version">;
  /** Version of the installed @zackbart/connecta package. */
  connectaVersion: ConnectaConfigDescription["connectaVersion"];
  connectors: UiConnector[];
  activityEnabled: boolean;
  credentialManagement: CredentialManagementCapability;
  /** True when this interactive human may manage any visible OAuth connector. */
  oauthManagement: boolean;
  /**
   * Names of the pools this identity's grant admits. A pool
   * whose grant refuses or throws is absent, exactly as the endpoint answers
   * it with a 404, so the page never enumerates a pool its reader cannot open.
   */
  pools?: string[];
}

interface FilteredUiConnector {
  connector: UiConnector;
  tools: UiTool[];
}

/**
 * Filter by connector identity/description or tool name/description. A
 * connector-level match stays visible even when it currently exposes no tools
 * (for example while authorization is required).
 */
export function filterUiConnectors(connectors: UiConnector[], query: string): FilteredUiConnector[] {
  const q = query.trim().toLowerCase();
  const filtered: FilteredUiConnector[] = [];
  for (const connector of connectors) {
    const connectorText = [connector.id, connector.title, connector.description, connector.status]
      .join(" ")
      .toLowerCase();
    const connectorMatches = Boolean(q && connectorText.includes(q));
    const tools = connector.tools.filter(
      (tool) => !q || connectorMatches || `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(q),
    );
    if (q && tools.length === 0 && !connectorMatches) continue;
    filtered.push({ connector, tools });
  }
  return filtered;
}
