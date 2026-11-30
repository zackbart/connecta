export type Claims = Readonly<Record<string, unknown>>;

export interface DecodedJwt {
  readonly header: Claims;
  readonly claims: Claims;
  readonly signature: Uint8Array<ArrayBuffer>;
  readonly signingInput: Uint8Array<ArrayBuffer>;
}

export const maxJwtLength = 16_384;

const maxKeyIdLength = 256;

export const looksLikeJwt = (credential: string): boolean =>
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(credential);

const base64UrlBytes = (part: string): Uint8Array<ArrayBuffer> | undefined => {
  let binary: string;
  try {
    binary = atob(
      part
        .replaceAll("-", "+")
        .replaceAll("_", "/")
        .padEnd(Math.ceil(part.length / 4) * 4, "="),
    );
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const decodeJsonObject = (part: string): Claims | undefined => {
  const bytes = base64UrlBytes(part);
  if (bytes === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Claims) : undefined;
  } catch {
    return undefined;
  }
};

const utf8 = (text: string): Uint8Array<ArrayBuffer> => {
  const encoded = new TextEncoder().encode(text);
  const bytes = new Uint8Array(new ArrayBuffer(encoded.length));
  bytes.set(encoded);
  return bytes;
};

export const decodeJwt = (token: string): DecodedJwt | undefined => {
  if (token.length > maxJwtLength || !looksLikeJwt(token)) return undefined;
  const [headerPart, payloadPart, signaturePart] = token.split(".") as [string, string, string];
  const header = decodeJsonObject(headerPart);
  const claims = decodeJsonObject(payloadPart);
  const signature = base64UrlBytes(signaturePart);
  if (header === undefined || claims === undefined || signature === undefined) return undefined;
  return { header, claims, signature, signingInput: utf8(`${headerPart}.${payloadPart}`) };
};

export type HeaderCheck = "ok" | "unsupported_algorithm" | "malformed";

/** RS256 with a usable `kid`, and no `crit` or unencoded-payload (`b64`) extension, which this verifier does not implement. */
export const checkHeader = (header: Claims): HeaderCheck => {
  if (header.alg !== "RS256") return "unsupported_algorithm";
  if (typeof header.kid !== "string" || header.kid === "" || header.kid.length > maxKeyIdLength) return "malformed";
  return header.crit === undefined && header.b64 === undefined ? "ok" : "malformed";
};

export const minRsaModulusBits = 2048;

export const maxRsaModulusBits = 4096;

const bitLength = (bytes: Uint8Array): number => {
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i++;
  if (i === bytes.length) return 0;
  return (bytes.length - i - 1) * 8 + (32 - Math.clz32(bytes[i]!));
};

const usableRsaParameters = (jwk: { readonly n?: unknown; readonly e?: unknown }): boolean => {
  const n = typeof jwk.n === "string" ? base64UrlBytes(jwk.n) : undefined;
  const e = typeof jwk.e === "string" ? base64UrlBytes(jwk.e) : undefined;
  if (n === undefined || e === undefined || e.length === 0 || e.length > 8) return false;
  const bits = bitLength(n);
  if (bits < minRsaModulusBits || bits > maxRsaModulusBits || (n[n.length - 1]! & 1) === 0) return false;
  let exponent = 0n;
  for (const byte of e) exponent = (exponent << 8n) | BigInt(byte);
  return exponent >= 3n && exponent % 2n === 1n;
};

const usableKeyOps = (keyOps: unknown): keyOps is ReadonlyArray<string> | undefined =>
  keyOps === undefined ||
  (Array.isArray(keyOps) &&
    keyOps.every((op) => typeof op === "string") &&
    new Set(keyOps).size === keyOps.length &&
    keyOps.includes("verify"));

export const importRs256Key = async (jwk: unknown): Promise<readonly [string, CryptoKey] | undefined> => {
  if (typeof jwk !== "object" || jwk === null) return undefined;
  const { kid, kty, alg, use, key_ops } = jwk as {
    readonly kid?: unknown;
    readonly kty?: unknown;
    readonly alg?: unknown;
    readonly use?: unknown;
    readonly key_ops?: unknown;
  };
  if ("d" in jwk) return undefined;
  if (
    typeof kid !== "string" ||
    kid === "" ||
    kid.length > maxKeyIdLength ||
    kty !== "RSA" ||
    (alg !== undefined && alg !== "RS256") ||
    (use !== undefined && use !== "sig")
  )
    return undefined;
  if (!usableKeyOps(key_ops)) return undefined;
  if (!usableRsaParameters(jwk as { readonly n?: unknown; readonly e?: unknown })) return undefined;
  const { n, e } = jwk as { readonly n: string; readonly e: string };
  const constraints = {
    ...(use === undefined ? {} : { use }),
    ...(key_ops === undefined ? {} : { key_ops: [...key_ops] }),
  };
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n, e, alg: "RS256", ...constraints },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    return undefined;
  }
  const modulusLength = (key.algorithm as { readonly modulusLength?: unknown }).modulusLength;
  if (typeof modulusLength === "number" && (modulusLength < minRsaModulusBits || modulusLength > maxRsaModulusBits))
    return undefined;
  return [kid, key];
};

const rs256VerifyKey = (key: CryptoKey): boolean => {
  const algorithm = key.algorithm as {
    readonly name?: unknown;
    readonly hash?: { readonly name?: unknown };
    readonly modulusLength?: unknown;
  };
  return (
    key.type === "public" &&
    algorithm.name === "RSASSA-PKCS1-v1_5" &&
    algorithm.hash?.name === "SHA-256" &&
    typeof algorithm.modulusLength === "number" &&
    algorithm.modulusLength >= minRsaModulusBits &&
    algorithm.modulusLength <= maxRsaModulusBits &&
    Array.isArray(key.usages) &&
    key.usages.includes("verify")
  );
};

export const verifyRs256 = async (key: CryptoKey, jwt: DecodedJwt): Promise<boolean> => {
  try {
    if (!rs256VerifyKey(key)) return false;
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, jwt.signature, jwt.signingInput);
  } catch {
    return false;
  }
};

export const bindsTo = (claim: unknown, accepted: ReadonlyArray<string>): boolean => {
  const values = Array.isArray(claim) ? claim : [claim];
  return (
    values.length > 0 &&
    values.every((value) => typeof value === "string" && value !== "") &&
    values.some((value) => accepted.includes(value as string))
  );
};

export type TimeCheck = "ok" | "expired" | "not_yet_valid";

export const validClockSkew = (skewSeconds: unknown): skewSeconds is number =>
  typeof skewSeconds === "number" && Number.isFinite(skewSeconds) && skewSeconds >= 0;

const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export const checkTime = (
  claims: Claims,
  nowMs: number,
  skewSeconds: number,
  expirySkewSeconds: number = skewSeconds,
): TimeCheck => {
  if (!Number.isFinite(nowMs) || !validClockSkew(skewSeconds) || !validClockSkew(expirySkewSeconds)) return "expired";
  const nowSeconds = nowMs / 1000;
  if (!finiteNumber(claims.exp) || claims.exp <= nowSeconds - expirySkewSeconds) return "expired";
  if (claims.nbf !== undefined && (!finiteNumber(claims.nbf) || claims.nbf > nowSeconds + skewSeconds))
    return "not_yet_valid";
  return "ok";
};

export const readClock = (now: () => number): number => {
  try {
    const value = now();
    return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
  } catch {
    return Number.NaN;
  }
};
