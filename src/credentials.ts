import { advanceCatalogRevision } from "./catalog-revision.js";
import type {
  CredentialBinding,
  CredentialBindings,
  CredentialMetadata,
  CredentialVault as Vault,
} from "./credential-contract.js";
import type { ConnectorCredentialValues, KVStorage } from "./types.js";

import { deriveOAuthHandoffKey, deriveRequestStateKey, deriveStorageDigestKey } from "./oauth-sealing.js";
import { credentialKeys } from "./storage/keys.js";
import type { RequestReads } from "./runtime/request-reads.js";
import { registerCredentialReads } from "./credential-reads.js";

export { checkSecretSource, type SecretSourceConformanceCases } from "./secret-source-conformance.js";
export { SecretSourceError } from "./secret-source.js";
export type { SecretSource, SecretSourceFailure, SecretReferenceCheck, SecretResolveOptions } from "./secret-source.js";
export type { CredentialBinding, CredentialBindings } from "./credential-contract.js";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const MAX_CREDENTIAL_BYTES = 16_384;
const MAX_REFERENCE_CHARS = 2_048;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const SOURCE_ID = /^[a-z0-9_-]{1,64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Envelope {
  version: 1;
  algorithm: "AES-GCM";
  iv: string;
  ciphertext: string;
}

interface CredentialPlaintext {
  values: ConnectorCredentialValues;
  updatedAt: string;
  updatedBy: string;
  /**
   * Random and unique to the save, sealed with the values. A row written
   * before revisions existed reads its envelope's random IV instead, which
   * is just as unique to that save and bound to it by AES-GCM.
   */
  revision: string;
  /**
   * Fields read from a secret source, beside `values` and never inside it.
   * A build that predates bindings ignores this key, finds the bound fields
   * missing from `values`, and reports a credential mismatch.
   */
  bindings?: CredentialBindings;
}

type Snapshot = { values: ConnectorCredentialValues; metadata: CredentialMetadata; bindings?: CredentialBindings };

/** Version tag of the compact `seal` output: `v1.<iv>.<ciphertext>`. */
const SEALED_VERSION = "v1";

/**
 * Binds sealed OAuth state to its connector, owner, and physical storage key
 * (which carries the authorization epoch), so ciphertext copied anywhere else
 * does not open. Connector ids cannot contain `|`, and the owner is a hash.
 */
function oauthStateAdditionalData(connectorId: string, purpose: string, owner?: string): Uint8Array {
  return encoder.encode(`connecta:oauth-state:v1|${connectorId}|${owner ?? ""}|${purpose}`);
}

function storageKey(connectorId: string, owner?: string): string {
  return credentialKeys.credential(connectorId, owner);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error("The credential vault encryption key must be a base64-encoded 32-byte key");
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function parseEnvelope(raw: string): Envelope {
  try {
    const parsed = JSON.parse(raw) as Partial<Envelope>;
    if (
      parsed.version !== 1 ||
      parsed.algorithm !== "AES-GCM" ||
      typeof parsed.iv !== "string" ||
      typeof parsed.ciphertext !== "string"
    ) {
      throw new Error("invalid envelope");
    }
    return parsed as Envelope;
  } catch {
    throw new Error("Stored credential is invalid or corrupted");
  }
}

function parsePlaintext(raw: string, iv: string): CredentialPlaintext {
  try {
    const parsed = JSON.parse(raw) as Partial<CredentialPlaintext> & {
      value?: unknown;
    };
    const values = typeof parsed.value === "string" ? { value: parsed.value } : parsed.values;
    if (
      !isRecord(values) ||
      !Object.entries(values).every(([field, value]) => FIELD_NAME.test(field) && typeof value === "string") ||
      typeof parsed.updatedAt !== "string" ||
      typeof parsed.updatedBy !== "string"
    ) {
      throw new Error("invalid plaintext");
    }
    const bindings = parsed.bindings === undefined ? undefined : parsedBindings(parsed.bindings, values);
    return {
      values: { ...values },
      updatedAt: parsed.updatedAt,
      updatedBy: parsed.updatedBy,
      revision: typeof parsed.revision === "string" ? parsed.revision : iv,
      ...(bindings && Object.keys(bindings).length ? { bindings } : {}),
    };
  } catch {
    throw new Error("Stored credential is invalid or corrupted");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isBinding(value: unknown): value is CredentialBinding {
  return (
    isRecord(value) &&
    typeof value.source === "string" &&
    SOURCE_ID.test(value.source) &&
    typeof value.reference === "string" &&
    value.reference.length > 0 &&
    value.reference.length <= MAX_REFERENCE_CHARS &&
    value.reference.trim() === value.reference
  );
}

function parsedBindings(raw: unknown, values: Record<string, unknown>): CredentialBindings {
  if (!isRecord(raw)) throw new Error("invalid bindings");
  const bindings: CredentialBindings = {};
  for (const [field, binding] of Object.entries(raw)) {
    if (!FIELD_NAME.test(field) || Object.hasOwn(values, field) || !isBinding(binding)) {
      throw new Error("invalid binding");
    }
    bindings[field] = { source: binding.source, reference: binding.reference };
  }
  return bindings;
}

function validateCredential(
  values: ConnectorCredentialValues,
  bindings: CredentialBindings = {},
): { values: ConnectorCredentialValues; bindings: CredentialBindings } {
  const entries = Object.entries(values);
  const bound = Object.entries(bindings);
  if (entries.length === 0 && bound.length === 0) throw new Error("Credential cannot be empty");
  const normalized: ConnectorCredentialValues = {};
  for (const [field, value] of entries) {
    if (!FIELD_NAME.test(field)) {
      throw new Error(`Invalid credential field "${field}"`);
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Credential field "${field}" cannot be empty`);
    }
    normalized[field] = value;
  }
  const references: CredentialBindings = {};
  for (const [field, binding] of bound) {
    if (!FIELD_NAME.test(field)) throw new Error(`Invalid credential field "${field}"`);
    if (Object.hasOwn(normalized, field)) {
      throw new Error(`Credential field "${field}" cannot hold both a value and a reference`);
    }
    if (!isBinding(binding)) throw new Error(`Credential field "${field}" has an invalid reference`);
    references[field] = { source: binding.source, reference: binding.reference };
  }
  if (encoder.encode(JSON.stringify([normalized, references])).byteLength > MAX_CREDENTIAL_BYTES) {
    throw new Error(`Credential cannot exceed ${MAX_CREDENTIAL_BYTES} bytes`);
  }
  return { values: normalized, bindings: references };
}

type MemoRead = { reads: RequestReads; fresh: boolean };

function metadataOf(credential: CredentialPlaintext | null): CredentialMetadata | null {
  if (!credential) return null;
  const fields = Object.fromEntries([
    ...Object.entries(credential.values).map(([field, value]) => [
      field,
      {
        configured: true as const,
        // Only reveal the tail on values comfortably longer than four chars;
        // for a short secret those four would be half of it.
        ...(value.length >= 12 ? { lastFour: value.slice(-4) } : {}),
        updatedAt: credential.updatedAt,
      },
    ]),
    ...Object.entries(credential.bindings ?? {}).map(([field, binding]) => [
      field,
      { configured: true as const, updatedAt: credential.updatedAt, binding: { ...binding } },
    ]),
  ]);
  const single = fields.value;
  return {
    configured: true,
    ...(single?.lastFour ? { lastFour: single.lastFour } : {}),
    updatedAt: credential.updatedAt,
    revision: credential.revision,
    fields,
  };
}

/**
 * Encrypted, connector-scoped credential vault over the deployment's existing
 * KVStorage. Only ciphertext enters storage; the AES-GCM key remains an environment
 * secret outside the store. The same key seals downstream OAuth state, which
 * the OAuth provider stores itself.
 */
export class CredentialVault implements Vault {
  private readonly key: Promise<CryptoKey>;
  private readonly handoffKey: Promise<CryptoKey>;
  private readonly retryKey: Promise<Uint8Array>;
  private readonly digestKey: Promise<CryptoKey>;

  constructor(
    private readonly storage: KVStorage,
    encryptionKey: string,
  ) {
    const raw = base64ToBytes(encryptionKey.trim());
    if (raw.byteLength !== KEY_BYTES) {
      throw new Error("The credential vault encryption key must be a base64-encoded 32-byte key");
    }
    this.handoffKey = deriveOAuthHandoffKey(raw);
    this.retryKey = deriveRequestStateKey(raw);
    this.digestKey = deriveStorageDigestKey(raw);
    this.key = crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    // The base class's original methods, so an override is never replaced.
    registerCredentialReads(this, canonicalReads, {
      getAll: async (connectorId, owner, reads, fresh) => {
        const credential = await this.read(connectorId, owner, { reads, fresh });
        return credential ? { ...credential.values } : null;
      },
      metadata: async (connectorId, owner, reads, fresh) =>
        metadataOf(await this.read(connectorId, owner, { reads, fresh })),
      snapshot: async (connectorId, owner, reads, fresh) =>
        snapshotOf(await this.read(connectorId, owner, { reads, fresh })),
    });
  }

  async signOAuthHandoff(payload: string): Promise<string> {
    return bytesToBase64(
      new Uint8Array(await crypto.subtle.sign("HMAC", await this.handoffKey, encoder.encode(payload))),
    );
  }

  async requestStateKey(): Promise<Uint8Array> {
    return new Uint8Array(await this.retryKey);
  }

  storageDigestKey(): Promise<CryptoKey> {
    return this.digestKey;
  }

  async verifyOAuthHandoff(payload: string, signature: string): Promise<boolean> {
    try {
      return await crypto.subtle.verify(
        "HMAC",
        await this.handoffKey,
        base64ToBytes(signature),
        encoder.encode(payload),
      );
    } catch {
      return false;
    }
  }

  private additionalData(connectorId: string, owner?: string): Uint8Array {
    return encoder.encode(
      owner ? `connecta:credential:principal:${owner}:${connectorId}:v1` : `connecta:credential:${connectorId}:v1`,
    );
  }

  private async read(connectorId: string, owner?: string, memo?: MemoRead): Promise<CredentialPlaintext | null> {
    const key = storageKey(connectorId, owner);
    const raw = memo
      ? await memo.reads.readPromise(this.storage, key, () => this.storage.get(key), memo.fresh)
      : await this.storage.get(key);
    if (!raw) return null;
    const envelope = parseEnvelope(raw);
    try {
      const plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: base64ToBytes(envelope.iv),
          additionalData: this.additionalData(connectorId, owner),
        },
        await this.key,
        base64ToBytes(envelope.ciphertext),
      );
      return parsePlaintext(decoder.decode(plaintext), envelope.iv);
    } catch {
      throw new Error("Stored credential could not be decrypted");
    }
  }

  async get(connectorId: string, field = "value", owner?: string): Promise<string | null> {
    const values = (await this.read(connectorId, owner))?.values;
    return values && Object.hasOwn(values, field) ? values[field]! : null;
  }

  async getAll(connectorId: string, owner?: string): Promise<ConnectorCredentialValues | null> {
    const credential = await this.read(connectorId, owner);
    return credential ? { ...credential.values } : null;
  }

  async metadata(connectorId: string, owner?: string): Promise<CredentialMetadata | null> {
    return metadataOf(await this.read(connectorId, owner));
  }

  /** The values, bindings and metadata of one save, from a single envelope read. */
  async snapshot(connectorId: string, owner?: string): Promise<Snapshot | null> {
    return snapshotOf(await this.read(connectorId, owner));
  }

  async set(connectorId: string, value: string, updatedBy: string, owner?: string): Promise<CredentialMetadata> {
    // `await` (not a bare promise return) so a validation throw inside setAll
    // never sits handler-less for the thenable-adoption microtask — workerd
    // reports that gap as an unhandled rejection.
    return await this.setAll(connectorId, { value }, updatedBy, owner);
  }

  async setAll(
    connectorId: string,
    values: ConnectorCredentialValues,
    updatedBy: string,
    owner?: string,
  ): Promise<CredentialMetadata> {
    return await this.write(connectorId, validateCredential(values), updatedBy, owner);
  }

  async setBound(
    connectorId: string,
    values: ConnectorCredentialValues,
    bindings: CredentialBindings,
    updatedBy: string,
    owner?: string,
  ): Promise<CredentialMetadata> {
    return await this.write(connectorId, validateCredential(values, bindings), updatedBy, owner);
  }

  private async write(
    connectorId: string,
    credential: { values: ConnectorCredentialValues; bindings: CredentialBindings },
    updatedBy: string,
    owner?: string,
  ): Promise<CredentialMetadata> {
    const plaintext: CredentialPlaintext = {
      values: credential.values,
      updatedAt: new Date().toISOString(),
      updatedBy,
      revision: crypto.randomUUID(),
      ...(Object.keys(credential.bindings).length ? { bindings: credential.bindings } : {}),
    };
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: this.additionalData(connectorId, owner),
      },
      await this.key,
      encoder.encode(JSON.stringify(plaintext)),
    );
    const envelope: Envelope = {
      version: 1,
      algorithm: "AES-GCM",
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    };
    await this.storage.set(storageKey(connectorId, owner), JSON.stringify(envelope));
    advanceCatalogRevision(this);
    // What this write stored, never a re-read: a concurrent save may already
    // have replaced it, and its revision must not be reported as this one's.
    return metadataOf(plaintext)!;
  }

  async delete(connectorId: string, owner?: string): Promise<void> {
    await this.storage.delete(storageKey(connectorId, owner));
    advanceCatalogRevision(this);
  }

  /** Encrypt downstream OAuth state under the vault key; nothing is stored. */
  async seal(connectorId: string, purpose: string, plaintext: string, owner?: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: oauthStateAdditionalData(connectorId, purpose, owner),
      },
      await this.key,
      encoder.encode(plaintext),
    );
    return `${SEALED_VERSION}.${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(ciphertext))}`;
  }

  /** Decrypt what `seal` produced for this connector, purpose, and owner. */
  async open(connectorId: string, purpose: string, sealed: string, owner?: string): Promise<string> {
    const [version, iv, ciphertext, ...rest] = sealed.split(".");
    if (version !== SEALED_VERSION || iv === undefined || ciphertext === undefined || rest.length > 0) {
      throw new Error("Sealed OAuth state is invalid or corrupted");
    }
    try {
      const plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: base64ToBytes(iv),
          additionalData: oauthStateAdditionalData(connectorId, purpose, owner),
        },
        await this.key,
        base64ToBytes(ciphertext),
      );
      return decoder.decode(plaintext);
    } catch {
      throw new Error("Sealed OAuth state could not be decrypted");
    }
  }
}

// Captured once at definition: a later subclass, instance or prototype
// override of either method is always called itself (credential-reads.ts).
const canonicalReads = {
  getAll: CredentialVault.prototype.getAll,
  metadata: CredentialVault.prototype.metadata,
  snapshot: CredentialVault.prototype.snapshot,
};

function snapshotOf(credential: CredentialPlaintext | null): Snapshot | null {
  return (
    credential && {
      values: { ...credential.values },
      metadata: metadataOf(credential)!,
      ...(credential.bindings
        ? {
            bindings: Object.fromEntries(
              Object.entries(credential.bindings).map(([field, binding]) => [field, { ...binding }]),
            ),
          }
        : {}),
    }
  );
}

export function encryptedCredentialVault(storage: KVStorage, encryptionKey: string): Vault {
  return new CredentialVault(storage, encryptionKey);
}
