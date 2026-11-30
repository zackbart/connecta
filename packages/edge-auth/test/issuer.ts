import type { FetchLike } from "../src/index.js";

const base64Url = (data: Uint8Array | string): string => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

export interface SigningKey {
  readonly kid: string;
  readonly jwk: JsonWebKey & { readonly kid: string };
  readonly privateKey: CryptoKey;
}

export const makeKey = async (kid: string): Promise<SigningKey> => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    jwk: { kty: "RSA", n: exported.n!, e: exported.e!, alg: "RS256", use: "sig", kid },
    privateKey: pair.privateKey,
  };
};

export const sign = (
  key: SigningKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> => signPayload(key, JSON.stringify(claims), header);

export const signPayload = async (
  key: SigningKey,
  payload: string,
  header: Record<string, unknown> = {},
): Promise<string> => {
  const data = `${base64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid, ...header }))}.${base64Url(payload)}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, new TextEncoder().encode(data)),
  );
  return `${data}.${base64Url(signature)}`;
};

export type KeysBehavior = "serve" | "fail" | "hang";

export interface FakeKeysServer {
  readonly url: string;
  readonly fetch: FetchLike;
  readonly fetches: () => number;
  keys: ReadonlyArray<SigningKey>;
  behavior: KeysBehavior;
}

export const keysServer = (url: string, keys: ReadonlyArray<SigningKey>): FakeKeysServer => {
  let count = 0;
  const server: FakeKeysServer = {
    url,
    keys,
    behavior: "serve",
    fetches: () => count,
    fetch: (input, init) => {
      if (input !== url) return Promise.resolve(new Response("not found", { status: 404 }));
      count++;
      if (server.behavior === "fail") return Promise.resolve(new Response("down", { status: 503 }));
      if (server.behavior === "hang") {
        return new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        );
      }
      return Promise.resolve(Response.json({ keys: server.keys.map((key) => key.jwk) }));
    },
  };
  return server;
};

export const clock = (start = Date.UTC(2026, 10, 29, 12)) => {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => void (current += ms),
    seconds: () => Math.floor(current / 1000),
  };
};
