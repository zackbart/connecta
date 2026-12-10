// Credential reads through one request's memo (src/runtime/request-reads.ts).
// The built-in vault registers a reader that shares its stored envelope, with
// the base class's own read methods as their canonical identities. The memo
// answers only for an instance whose read method is exactly that method; a
// subclass or instance override is always called itself, as is any other vault.
import type { CredentialBindings, CredentialVault } from "./credential-contract.js";
import { ConnectorCallError } from "./errors.js";
import type { RequestReads } from "./runtime/request-reads.js";
import type { ConnectorCredentialValues } from "./types.js";

type Snapshot = NonNullable<Awaited<ReturnType<NonNullable<CredentialVault["snapshot"]>>>>;
type Reads = Pick<CredentialVault, "getAll" | "metadata"> & {
  snapshot: (connectorId: string, owner?: string) => Promise<Snapshot | null>;
};
type MemoReads = {
  [K in keyof Reads]: (...args: [...Parameters<Reads[K]>, reads: RequestReads, fresh: boolean]) => ReturnType<Reads[K]>;
};

const readers = new WeakMap<object, { canonical: Reads; memo: MemoReads }>();

/** `canonical` is the base class's own prototype methods, never the instance's. */
export function registerCredentialReads(vault: CredentialVault, canonical: Reads, memo: MemoReads): void {
  readers.set(vault, { canonical, memo });
}

/** Whether this vault stores bindings: it writes them and reads them back with one save. */
export function offersReferences(
  vault: CredentialVault | undefined,
): vault is CredentialVault & Required<Pick<CredentialVault, "snapshot" | "setBound">> {
  return typeof vault?.setBound === "function" && typeof vault.snapshot === "function";
}

/** A `fresh` reader always reads storage and records what it saw. */
export function credentialReads(vault: CredentialVault, reads: RequestReads, fresh = false): Reads {
  const reader = readers.get(vault);
  return {
    getAll: (connectorId, owner) =>
      reader && vault.getAll === reader.canonical.getAll
        ? reader.memo.getAll(connectorId, owner, reads, fresh)
        : vault.getAll(connectorId, owner),
    metadata: (connectorId, owner) =>
      reader && vault.metadata === reader.canonical.metadata
        ? reader.memo.metadata(connectorId, owner, reads, fresh)
        : vault.metadata(connectorId, owner),
    snapshot: async (connectorId, owner) =>
      reader && vault.snapshot === reader.canonical.snapshot
        ? reader.memo.snapshot(connectorId, owner, reads, fresh)
        : ((await vault.snapshot?.(connectorId, owner)) ?? null),
  };
}

export interface StoredCredential {
  values: ConnectorCredentialValues;
  bindings: CredentialBindings;
}

/**
 * The stored values and bindings of one save. A vault without bindings
 * answers through `getAll`. A vault that offers references answers through
 * `snapshot`, except that a built-in vault whose `getAll` is overridden
 * answers an unbound credential through that override, once a fresh
 * snapshot taken after it shows no save in between.
 */
export async function readStoredCredential(
  vault: CredentialVault,
  reads: RequestReads,
  connectorId: string,
  owner: string | undefined,
  fresh = false,
): Promise<StoredCredential | null> {
  const reader = credentialReads(vault, reads, fresh);
  if (!offersReferences(vault)) {
    const values = await reader.getAll(connectorId, owner);
    return values && { values, bindings: {} };
  }
  const registered = readers.get(vault);
  const overridden = registered !== undefined && vault.getAll !== registered.canonical.getAll;
  let snapshot = await reader.snapshot(connectorId, owner);
  for (let attempt = 1; ; attempt++) {
    const bindings = snapshot?.bindings ?? {};
    if (!overridden || Object.keys(bindings).length > 0) return snapshot && { values: snapshot.values, bindings };
    if (attempt > OVERRIDE_READ_ATTEMPTS) {
      throw new ConnectorCallError("unavailable", "The stored credential kept changing while it was read.", {
        retryable: true,
      });
    }
    const values = await reader.getAll(connectorId, owner);
    const after = await credentialReads(vault, reads, true).snapshot(connectorId, owner);
    if (after?.metadata.revision === snapshot?.metadata.revision) return values && { values, bindings: {} };
    snapshot = after;
  }
}

/** A built-in vault's `getAll` override is read between two snapshots until both describe one save. */
const OVERRIDE_READ_ATTEMPTS = 3;

const candidates = new WeakMap<object, StoredCredential>();

/** Make every credential read in `request` answer `candidate` instead of the vault: a credential under test. */
export function readCandidateIn(request: object, candidate: StoredCredential): void {
  candidates.set(request, candidate);
}

export function candidateIn(request: object): StoredCredential | undefined {
  return candidates.get(request);
}

/** Every stored field name, a bound one counting as present without being resolved. */
export function storedFields(stored: StoredCredential | null): Record<string, unknown> | null {
  return stored && { ...stored.values, ...stored.bindings };
}
