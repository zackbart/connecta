import type { CredentialVault } from "./credential-contract.js";
import { Context } from "effect";
import { bytesToHex } from "./bytes.js";
import { serviceFor, setViewService } from "./runtime/call.js";
import type { ConnectorContext } from "./types.js";

class StorageDigestKey extends Context.Service<StorageDigestKey, () => Promise<CryptoKey>>()(
  "connecta/operation/StorageDigestKey",
) {}

const importHmac = (raw: Uint8Array) =>
  crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

let processBytes: Uint8Array | undefined;
let processKey: Promise<CryptoKey> | undefined;
const fallbackKey = () => (processKey ??= importHmac((processBytes ??= crypto.getRandomValues(new Uint8Array(32)))));

const vaultKeys = new WeakMap<CredentialVault, () => Promise<CryptoKey>>();

/** Bind the vault's storage digest key to a registry-built context, when it has one. */
export function attachStorageDigestKey(ctx: ConnectorContext, vault: CredentialVault | undefined): void {
  const derive = vault?.storageDigestKey;
  if (typeof derive !== "function") return;
  let key = vaultKeys.get(vault!);
  if (!key) {
    let pending: Promise<CryptoKey> | undefined;
    key = () => (pending ??= derive.call(vault));
    vaultKeys.set(vault!, key);
  }
  setViewService(ctx, StorageDigestKey, key);
}

/** Whether every process of this deployment digests alike. Without a vault's key, each has its own. */
export const hasStorageDigestKey = (ctx: ConnectorContext): boolean => serviceFor(ctx, StorageDigestKey) !== undefined;

/**
 * `hmac:<hex>` of a secret-bearing value, for a stored key only. Stable for one
 * deployment key, so equal inputs still address the same entry.
 */
export function secretDigest(ctx: ConnectorContext, value: string): Promise<string> {
  return secretDigester(ctx)(value);
}

/** {@link secretDigest} for later use, holding the key alone and nothing else of `ctx`. */
export function secretDigester(ctx: ConnectorContext): (value: string) => Promise<string> {
  const key = serviceFor(ctx, StorageDigestKey) ?? fallbackKey;
  return async (value) => hmacDigest(await key(), value);
}

/** {@link secretDigest} under the vault's storage digest key directly, for code that holds no connector context. */
export async function vaultSecretDigest(vault: CredentialVault | undefined, value: string): Promise<string> {
  const derive = vault?.storageDigestKey;
  let key = typeof derive === "function" ? vaultKeys.get(vault!) : undefined;
  if (typeof derive === "function" && !key) {
    let pending: Promise<CryptoKey> | undefined;
    key = () => (pending ??= derive.call(vault));
    vaultKeys.set(vault!, key);
  }
  return hmacDigest(await (key ?? fallbackKey)(), value);
}

async function hmacDigest(key: CryptoKey, value: string): Promise<string> {
  return `hmac:${bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))))}`;
}
