import assert from "node:assert/strict";
import { beforeEach, test } from "vitest";
import {
  clearJwksCache,
  createAccessVerifier,
  decodeJwt,
  type JwtResult,
  type KeyResolver,
  looksLikeJwt,
  maxJwtLength,
  verifyClerkSessionToken,
  verifyRs256Jwt,
} from "../src/index.js";
import { clock, keysServer, makeKey, sign } from "./issuer.js";

const jwksUrl = "https://issuer.example/.well-known/jwks";
const keyA = await makeKey("generic-a");
const keyB = await makeKey("generic-b");

beforeEach(() => clearJwksCache());

const reason = (result: JwtResult): string => (result.ok ? "ok" : result.reason);

const setup = () => {
  const time = clock();
  const server = keysServer(jwksUrl, [keyA]);
  const config = { jwksUrl, fetch: server.fetch, now: time.now, timeoutMs: 100 };
  const token = (claims: Record<string, unknown> = {}, key = keyA, header: Record<string, unknown> = {}) =>
    sign(key, { iss: "https://issuer.example", aud: "anyone", sub: "s", exp: time.seconds() + 60, ...claims }, header);
  return { time, server, config, token };
};

test("a signed, current token returns its header and claims unchecked", async () => {
  const { config, token } = setup();
  const result = await verifyRs256Jwt(await token({ aud: ["x", 1], custom: true }), config);
  assert.ok(result.ok);
  assert.equal(result.header.kid, keyA.kid);
  assert.deepEqual(result.claims.aud, ["x", 1]);
  assert.equal(result.claims.custom, true);
});

test("signature, key, header and shape failures", async () => {
  const { config, token } = setup();
  const good = await token();
  assert.equal(reason(await verifyRs256Jwt(`${good.slice(0, -4)}AAAA`, config)), "bad_signature");
  assert.equal(reason(await verifyRs256Jwt(await token({}, keyB), config)), "unknown_key");
  assert.equal(reason(await verifyRs256Jwt(await token({}, keyA, { alg: "RS512" }), config)), "unsupported_algorithm");
  assert.equal(reason(await verifyRs256Jwt(await token({}, keyA, { crit: ["b64"] }), config)), "malformed");
  assert.equal(reason(await verifyRs256Jwt("a.b", config)), "malformed");
});

test("exp has no leeway; nbf honours the clock skew", async () => {
  const { config, token, time } = setup();
  const now = time.seconds();
  assert.equal(reason(await verifyRs256Jwt(await token({ exp: now }), config)), "expired");
  assert.equal(reason(await verifyRs256Jwt(await token({ exp: undefined }), config)), "expired");
  assert.equal(reason(await verifyRs256Jwt(await token({ nbf: now + 30 }), config)), "ok");
  assert.equal(reason(await verifyRs256Jwt(await token({ nbf: now + 31 }), config)), "not_yet_valid");
  assert.equal(
    reason(await verifyRs256Jwt(await token({ nbf: now + 5 }), { ...config, clockSkewSeconds: 0 })),
    "not_yet_valid",
  );
});

test("no key source or an invalid skew refuses without fetching; a resolver replaces the cache", async () => {
  const { config, token, server } = setup();
  const good = await token();
  assert.equal(reason(await verifyRs256Jwt(good, { ...config, jwksUrl: "" })), "not_configured");
  assert.equal(reason(await verifyRs256Jwt(good, { ...config, clockSkewSeconds: -1 })), "not_configured");
  assert.equal(server.fetches(), 0);
  const key = await crypto.subtle.importKey("jwk", keyA.jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const keys: KeyResolver = async (kid) => (kid === keyA.kid ? { kind: "key", key } : { kind: "unknown" });
  assert.equal(reason(await verifyRs256Jwt(good, { keys, now: config.now })), "ok");
  assert.equal(reason(await verifyRs256Jwt(await token({}, keyB), { keys, now: config.now })), "unknown_key");
  assert.equal(
    reason(await verifyRs256Jwt(good, { keys: async () => ({ kind: "unavailable" }), now: config.now })),
    "keys_unavailable",
  );
  assert.equal(server.fetches(), 0);
  assert.equal(reason(await verifyRs256Jwt(good, config)), "ok");
  assert.equal(server.fetches(), 1);
});

test("looksLikeJwt is shape-only, as in 0.1.2; decoding and verification enforce maxJwtLength", async () => {
  const { config, token } = setup();
  const oversized = await token({ padding: "p".repeat(maxJwtLength) });
  assert.ok(oversized.length > maxJwtLength);
  assert.equal(looksLikeJwt(oversized), true);
  assert.equal(looksLikeJwt("a.b"), false);
  assert.equal(decodeJwt(oversized), undefined);
  assert.equal(reason(await verifyRs256Jwt(oversized, config)), "malformed");
});

test("a resolver's key verifies only as an RSASSA-PKCS1-v1_5 SHA-256 public key of 2048 to 4096 bits", async () => {
  const time = clock();
  const pair = async (hash: string, modulusLength = 2048) =>
    (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength, publicExponent: new Uint8Array([1, 0, 1]), hash },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
  const claims = { sub: "s", exp: time.seconds() + 60 };
  const signedBy = (keys: CryptoKeyPair) =>
    sign({ kid: "k", jwk: { kty: "RSA", kid: "k" }, privateKey: keys.privateKey }, claims);
  const using =
    (key: CryptoKey): KeyResolver =>
    async () => ({ kind: "key", key });
  const sha256 = await pair("SHA-256");
  assert.equal(
    reason(await verifyRs256Jwt(await signedBy(sha256), { keys: using(sha256.publicKey), now: time.now })),
    "ok",
  );
  const sha384 = await pair("SHA-384");
  assert.equal(
    reason(await verifyRs256Jwt(await signedBy(sha384), { keys: using(sha384.publicKey), now: time.now })),
    "bad_signature",
  );
  const short = await pair("SHA-256", 1024);
  assert.equal(
    reason(await verifyRs256Jwt(await signedBy(short), { keys: using(short.publicKey), now: time.now })),
    "bad_signature",
  );
  const odd = { type: "public", algorithm: { name: "RSASSA-PKCS1-v1_5" }, usages: ["verify"] } as unknown as CryptoKey;
  assert.equal(
    reason(await verifyRs256Jwt(await signedBy(sha256), { keys: using(odd), now: time.now })),
    "bad_signature",
  );
});

test("a clock that throws refuses the token as a NaN clock does; no verifier rejects", async () => {
  const { config, server, token } = setup();
  const good = await token({ iss: "https://clerk.test", sub: "user_1", aud: "aud-1", type: "app", email: "a@b.co" });
  const now = (): number => {
    throw new Error("clock");
  };
  const key = await crypto.subtle.importKey("jwk", keyA.jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const keys: KeyResolver = async () => ({ kind: "key", key });
  assert.equal(reason(await verifyRs256Jwt(good, { keys, now })), "expired");
  assert.equal(reason(await verifyRs256Jwt(good, { ...config, now })), "keys_unavailable");
  assert.equal(server.fetches(), 0);
  const access = await createAccessVerifier({ teamDomain: "clerk.test", audience: "aud-1", keys, now }).verify(good);
  assert.equal(access.ok, false);
  const clerk = await verifyClerkSessionToken(good, {
    issuer: "https://clerk.test",
    jwksUrl: "https://clerk.test/.well-known/jwks.json",
    authorizedParties: [],
    keys,
    now,
  });
  assert.equal(clerk.ok, false);
});
