import type { ConnectorCredentialValues } from "./types.js";

export class CredentialInputError extends Error {}

/** A credential field read from a configured secret source instead of stored. */
export interface CredentialBinding {
  /** The `id` of a source in `secretSources`. */
  source: string;
  /** A reference in that source's syntax, such as `deadbolt://crm/api/credential`. */
  reference: string;
}

/** Field name to binding. A field is either a stored value or a binding, never both. */
export type CredentialBindings = Record<string, CredentialBinding>;

interface CredentialFieldMetadata {
  configured: true;
  /** Only emitted when the value is long enough that four chars don't leak much. Never on a binding. */
  lastFour?: string;
  updatedAt: string;
  /** Set when the field is bound to a secret source; no value of it is stored. */
  binding?: CredentialBinding;
}

export interface CredentialMetadata {
  configured: true;
  /** Backward-compatible metadata for the reserved single credential field. */
  lastFour?: string;
  updatedAt: string;
  /**
   * Opaque and unique to the save this metadata describes. Credential
   * verification is recorded only against it, so a vault that omits it
   * stores credentials that are never shown as verified.
   */
  revision?: string;
  /** Per-field masked metadata for named multi-value credentials. */
  fields?: Record<string, CredentialFieldMetadata>;
}

/** One save's values, metadata and bindings, read together. */
export interface CredentialSnapshot {
  values: ConnectorCredentialValues;
  metadata: CredentialMetadata;
  bindings?: CredentialBindings;
}

export interface CredentialVault {
  get(connectorId: string, field?: string, owner?: string): Promise<string | null>;
  getAll(connectorId: string, owner?: string): Promise<ConnectorCredentialValues | null>;
  metadata(connectorId: string, owner?: string): Promise<CredentialMetadata | null>;
  set(connectorId: string, value: string, updatedBy: string, owner?: string): Promise<CredentialMetadata>;
  setAll(
    connectorId: string,
    values: ConnectorCredentialValues,
    updatedBy: string,
    owner?: string,
  ): Promise<CredentialMetadata>;
  delete(connectorId: string, owner?: string): Promise<void>;
  /**
   * The values and metadata of one save, read together so neither can come
   * from a later save. Without it, a Test of the stored credential records
   * no verification.
   */
  snapshot?(connectorId: string, owner?: string): Promise<CredentialSnapshot | null>;
  /**
   * Store `values` and `bindings` as one save, the bindings beside the values
   * and never inside them. `getAll` and `get` keep returning stored values
   * only. A vault offers secret references only when it implements this and
   * returns the bindings from `snapshot`.
   */
  setBound?(
    connectorId: string,
    values: ConnectorCredentialValues,
    bindings: CredentialBindings,
    updatedBy: string,
    owner?: string,
  ): Promise<CredentialMetadata>;
  /**
   * Encrypt downstream OAuth state (tokens, a registered client, a PKCE
   * verifier) before it enters storage. `purpose` is the storage key the value
   * is written under, so the result is bound to one connector, owner, and key.
   * Construction refuses a vault without both `seal` and `open` when any
   * connector has `startAuth`, so that state is never left plaintext beside
   * credentials this vault encrypts.
   */
  seal?(connectorId: string, purpose: string, plaintext: string, owner?: string): Promise<string>;
  /** Sign browser OAuth handoffs with a purpose-specific key; nothing is stored. */
  signOAuthHandoff?(payload: string): Promise<string>;
  /** Verify a browser OAuth handoff signature without exposing the key. */
  verifyOAuthHandoff?(payload: string, signature: string): Promise<boolean>;
  /**
   * Host-only key for the MCP request-state codec. Must be a stable,
   * purpose-specific deployment key of at least 32 bytes. The registry never
   * exposes the vault or this key through a connector context or guest API.
   */
  requestStateKey?(): Promise<Uint8Array>;
  /**
   * Host-only HMAC-SHA-256 signing key for stored remote catalog,
   * negotiation-verdict and connector-health keys, so those partitions are
   * deployment-keyed. Must be stable across the deployment's processes,
   * purpose-specific, and never stored. Without it, those keys use a random
   * per-process key, and such entries are reused only within one process.
   */
  storageDigestKey?(): Promise<CryptoKey>;
  /** Reverse `seal` for the same connector, purpose, and owner; rejects otherwise. */
  open?(connectorId: string, purpose: string, sealed: string, owner?: string): Promise<string>;
}
