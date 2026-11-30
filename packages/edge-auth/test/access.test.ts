import assert from "node:assert/strict";
import { beforeEach, test } from "vitest";
import {
  type AccessResult,
  type AccessVerifierOptions,
  accessCertsUrl,
  accessTokenFromRequest,
  clearJwksCache,
  createAccessVerifier,
  jwksRefetchAfterMs,
  jwksRetryAfterMs,
  jwksTtlMs,
} from "../src/index.js";
import { clock, keysServer, makeKey, type SigningKey, sign, signPayload } from "./issuer.js";

const teamDomain = "seraphim-studio.cloudflareaccess.com";
const issuer = `https://${teamDomain}`;
const audience = "aud-0123456789abcdef";
const certs = accessCertsUrl(teamDomain);

const keyA = await makeKey("access-a");
const keyB = await makeKey("access-b");

beforeEach(() => clearJwksCache());

const setup = (options: Partial<AccessVerifierOptions> = {}) => {
  const time = clock();
  const server = keysServer(certs, [keyA]);
  const verifier = createAccessVerifier({
    teamDomain,
    audience,
    fetch: server.fetch,
    now: time.now,
    timeoutMs: 100,
    ...options,
  });
  const userClaims = (claims: Record<string, unknown> = {}) => ({
    iss: issuer,
    aud: [audience],
    sub: "6b1d1a8e-0000-4000-8000-000000000001",
    email: "zack@seraphim.studio",
    type: "app",
    iat: time.seconds(),
    nbf: time.seconds(),
    exp: time.seconds() + 3600,
    ...claims,
  });
  const token = (claims: Record<string, unknown> = {}, key = keyA, header: Record<string, unknown> = {}) =>
    sign(key, userClaims(claims), header);
  return { time, server, verifier, token, userClaims };
};

const reason = (result: AccessResult): string => (result.ok ? "ok" : result.reason);

test("a current user token of this team and application", async () => {
  const { verifier, token } = await setup();
  const result = await verifier.verify(await token({ email: " Zack@Seraphim.Studio ", name: " Zack " }));
  assert.ok(result.ok);
  assert.equal(result.identity.kind, "user");
  if (result.identity.kind !== "user") return;
  assert.equal(result.identity.email, "zack@seraphim.studio");
  assert.equal(result.identity.sub, "6b1d1a8e-0000-4000-8000-000000000001");
  assert.equal(result.identity.name, "Zack");
  assert.equal(result.identity.claims.type, "app");
});

test("the email is NFC-normalized and lowercased", async () => {
  const { verifier, token } = await setup();
  const result = await verifier.verify(await token({ email: "José@Example.com" }));
  assert.ok(result.ok && result.identity.kind === "user");
  assert.equal(result.identity.email, "josé@example.com");
});

test("the team domain may carry https:// and a trailing slash; aud may be a string; audience may be a list", async () => {
  const { server, time, token } = await setup();
  const verifier = createAccessVerifier({
    teamDomain: `https://${teamDomain}/`,
    audience: ["old-aud", audience],
    fetch: server.fetch,
    now: time.now,
  });
  assert.equal(reason(await verifier.verify(await token({ aud: audience }))), "ok");
  assert.equal(reason(await verifier.verify(await token({ aud: ["old-aud"] }))), "ok");
  assert.equal(reason(await verifier.verify(await token({ aud: ["third"] }))), "wrong_audience");
});

test("wrong audience, issuer, type and malformed claims are refused", async () => {
  const { verifier, token } = await setup();
  const cases: ReadonlyArray<[string, Record<string, unknown>]> = [
    ["wrong_audience", { aud: ["another-aud"] }],
    ["wrong_audience", { aud: undefined }],
    ["wrong_audience", { aud: [] }],
    ["wrong_audience", { aud: [audience, 1] }],
    ["wrong_audience", { aud: audience.toUpperCase() }],
    ["wrong_issuer", { iss: "https://other.cloudflareaccess.com" }],
    ["wrong_issuer", { iss: teamDomain }],
    ["wrong_type", { type: undefined }],
    ["wrong_type", { type: "org" }],
    ["no_subject", { sub: "" }],
    ["no_email", { email: "not-an-email" }],
    ["no_email", { email: undefined }],
  ];
  for (const [expected, claims] of cases)
    assert.equal(reason(await verifier.verify(await token(claims))), expected, JSON.stringify(claims));
});

test("expiry has no leeway; not-before honours the clock skew", async () => {
  const { verifier, token, time, server } = await setup();
  const now = time.seconds();
  assert.equal(reason(await verifier.verify(await token({ exp: now - 60 }))), "expired");
  assert.equal(reason(await verifier.verify(await token({ exp: now - 10 }))), "expired");
  assert.equal(reason(await verifier.verify(await token({ exp: now - 1 }))), "expired");
  assert.equal(reason(await verifier.verify(await token({ exp: now + 10 }))), "ok");
  assert.equal(reason(await verifier.verify(await token({ exp: "soon" }))), "expired");
  assert.equal(reason(await verifier.verify(await token({ exp: undefined }))), "expired");
  assert.equal(reason(await verifier.verify(await token({ nbf: now + 600 }))), "not_yet_valid");
  assert.equal(reason(await verifier.verify(await token({ nbf: now + 20 }))), "ok");
  assert.equal(reason(await verifier.verify(await token({ nbf: "later" }))), "not_yet_valid");
  const strict = createAccessVerifier({
    teamDomain,
    audience,
    fetch: server.fetch,
    now: time.now,
    clockSkewSeconds: 0,
  });
  assert.equal(reason(await strict.verify(await token({ nbf: now + 20 }))), "not_yet_valid");
  assert.equal(reason(await strict.verify(await token({ exp: now - 10 }))), "expired");
});

test("signatures, algorithms and shapes", async () => {
  const { verifier, token } = await setup();
  const good = await token();
  assert.equal(reason(await verifier.verify(`${good.slice(0, -4)}AAAA`)), "bad_signature");
  const [header, payload] = good.split(".");
  const forged = `${header}.${Buffer.from(JSON.stringify({ email: "eve@seraphim.studio" })).toString("base64url")}.${good.split(".")[2]}`;
  assert.equal(reason(await verifier.verify(forged)), "bad_signature");
  assert.equal(reason(await verifier.verify(await token({}, keyA, { alg: "HS256" }))), "unsupported_algorithm");
  assert.equal(reason(await verifier.verify(await token({}, keyA, { alg: "none" }))), "unsupported_algorithm");
  assert.equal(reason(await verifier.verify(await token({}, keyA, { kid: undefined }))), "malformed");
  assert.equal(reason(await verifier.verify(await token({}, keyB))), "unknown_key");
  for (const garbage of [
    "abc",
    `${header}.${payload}`,
    `${header}.${payload}.sig.extra`,
    "a.b.c",
    `${header}.W10.${good.split(".")[2]}`,
  ]) {
    assert.equal(reason(await verifier.verify(garbage)), "malformed", garbage);
  }
  for (const missing of [undefined, null, "", "  "])
    assert.equal(reason(await verifier.verify(missing)), "missing_token");
});

test("service tokens are refused unless allowed, then a distinct identity", async () => {
  const { verifier, server, time, userClaims } = await setup();
  const serviceToken = await sign(keyA, {
    ...userClaims({ email: undefined, sub: "" }),
    common_name: "client-id.access",
  });
  assert.equal(reason(await verifier.verify(serviceToken)), "service_token");
  const allowing = createAccessVerifier({
    teamDomain,
    audience,
    fetch: server.fetch,
    now: time.now,
    allowServiceTokens: true,
  });
  const result = await allowing.verify(serviceToken);
  assert.ok(result.ok);
  assert.deepEqual(
    {
      kind: result.identity.kind,
      commonName: result.identity.kind === "service" ? result.identity.commonName : undefined,
    },
    { kind: "service", commonName: "client-id.access" },
  );
  assert.equal(
    reason(
      await allowing.verify(
        await sign(keyA, {
          ...userClaims({ email: undefined, sub: "" }),
          common_name: "client-id.access",
          type: undefined,
        }),
      ),
    ),
    "wrong_type",
  );
  assert.equal(reason(await allowing.verify(await sign(keyA, userClaims({ email: undefined })))), "no_email");
});

test("an empty audience or team domain refuses every token without fetching keys", async () => {
  const { server, time, token } = await setup();
  const good = await token();
  for (const options of [
    { audience: "" },
    { audience: [] },
    { audience: ["  "] },
    { teamDomain: "" },
    { teamDomain: "https://" },
    { teamDomain: "evil.com/path" },
  ]) {
    const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, ...options });
    assert.equal(reason(await verifier.verify(good)), "not_configured", JSON.stringify(options));
  }
  assert.equal(server.fetches(), 0);
});

test("a keys fetch past its deadline is keys_unavailable, even when the fetch ignores the abort", async () => {
  const { server, verifier, token } = await setup();
  server.behavior = "hang";
  const started = Date.now();
  assert.equal(reason(await verifier.verify(await token())), "keys_unavailable");
  clearJwksCache();
  const deaf = createAccessVerifier({
    teamDomain,
    audience,
    fetch: () => new Promise<Response>(() => undefined),
    timeoutMs: 50,
  });
  assert.equal(reason(await deaf.verify(await token())), "keys_unavailable");
  assert.ok(Date.now() - started < 2_000);
});

test("an error status or a keyset with no usable key is keys_unavailable, and the next try waits", async () => {
  const { server, verifier, token, time } = await setup();
  server.behavior = "fail";
  assert.equal(reason(await verifier.verify(await token())), "keys_unavailable");
  server.behavior = "serve";
  assert.equal(reason(await verifier.verify(await token())), "keys_unavailable");
  assert.equal(server.fetches(), 1);
  time.advance(jwksRetryAfterMs);
  assert.equal(reason(await verifier.verify(await token())), "ok");
  assert.equal(server.fetches(), 2);
  clearJwksCache();
  server.keys = [{ ...keyA, jwk: { ...keyA.jwk, kty: "EC" } }];
  assert.equal(reason(await verifier.verify(await token())), "keys_unavailable");
});

test("cached keys serve for the TTL, then stale keys keep verifying while the refresh fails", async () => {
  const { server, verifier, token, time } = await setup();
  assert.equal(reason(await verifier.verify(await token())), "ok");
  time.advance(jwksTtlMs - 1);
  assert.equal(reason(await verifier.verify(await token())), "ok");
  assert.equal(server.fetches(), 1);
  time.advance(1);
  server.behavior = "fail";
  assert.equal(reason(await verifier.verify(await token())), "ok");
  assert.equal(server.fetches(), 2);
  assert.equal(reason(await verifier.verify(await token())), "ok");
  assert.equal(server.fetches(), 2);
  server.behavior = "hang";
  time.advance(jwksRetryAfterMs);
  assert.equal(reason(await verifier.verify(await token())), "ok");
  assert.equal(server.fetches(), 3);
  assert.equal(reason(await verifier.verify(await token({}, keyB))), "keys_unavailable");
});

test("a rotated key is fetched on its first use, at most once per refetch interval", async () => {
  const { server, verifier, token, time } = await setup();
  assert.equal(reason(await verifier.verify(await token())), "ok");
  time.advance(jwksRefetchAfterMs);
  server.keys = [keyA, keyB];
  assert.equal(reason(await verifier.verify(await token({}, keyB))), "ok");
  assert.equal(server.fetches(), 2);
  const keyC = await makeKey("access-c");
  assert.equal(reason(await verifier.verify(await token({}, keyC))), "unknown_key");
  assert.equal(reason(await verifier.verify(await token({}, keyC))), "unknown_key");
  assert.equal(server.fetches(), 2);
  time.advance(jwksRefetchAfterMs);
  server.keys = [keyB, keyC];
  assert.equal(reason(await verifier.verify(await token({}, keyC))), "ok");
  assert.equal(reason(await verifier.verify(await token({}, keyA))), "unknown_key");
  assert.equal(server.fetches(), 3);
});

test("verifiers of one team share a cache; different teams do not", async () => {
  const { server, time, token } = await setup();
  const first = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now });
  const second = createAccessVerifier({
    teamDomain: `https://${teamDomain}`,
    audience: "other",
    fetch: server.fetch,
    now: time.now,
  });
  assert.equal(reason(await first.verify(await token())), "ok");
  assert.equal(reason(await second.verify(await token({ aud: "other" }))), "ok");
  assert.equal(server.fetches(), 1);
  const otherTeam = keysServer(accessCertsUrl("other.cloudflareaccess.com"), [keyA]);
  const third = createAccessVerifier({
    teamDomain: "other.cloudflareaccess.com",
    audience,
    fetch: otherTeam.fetch,
    now: time.now,
  });
  assert.equal(reason(await third.verify(await token())), "wrong_issuer");
  assert.equal(otherTeam.fetches(), 1);
});

test("accessTokenFromRequest reads the header, and the CF_Authorization cookie only when asked", () => {
  const url = "https://onemany.dev/";
  assert.equal(
    accessTokenFromRequest(new Request(url, { headers: { "Cf-Access-Jwt-Assertion": " a.b.c " } })),
    "a.b.c",
  );
  const withCookie = new Request(url, { headers: { cookie: "theme=dark; CF_Authorization=x.y.z; other=1" } });
  assert.equal(accessTokenFromRequest(withCookie), undefined);
  assert.equal(accessTokenFromRequest(withCookie, { cookie: true }), "x.y.z");
  const both = new Request(url, { headers: { "cf-access-jwt-assertion": "a.b.c", cookie: "CF_Authorization=x.y.z" } });
  assert.equal(accessTokenFromRequest(both, { cookie: true }), "a.b.c");
  for (const cookie of ["CF_Authorization=", "XCF_Authorization=x.y.z", "cf_authorization=x.y.z", ""]) {
    assert.equal(
      accessTokenFromRequest(new Request(url, { headers: { cookie } }), { cookie: true }),
      undefined,
      cookie,
    );
  }
  assert.equal(
    accessTokenFromRequest(new Request(url, { headers: { cookie: "CF_Authorization=a=b" } }), { cookie: true }),
    "a=b",
  );
  assert.equal(accessTokenFromRequest(new Request(url)), undefined);
});

test("missing configuration or a clock skew that is not a finite non-negative number refuses every token without fetching keys", async () => {
  const { server, time, token } = await setup();
  const good = await token();
  const env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string } = {};
  const cases: ReadonlyArray<Partial<AccessVerifierOptions> & Record<string, unknown>> = [
    { teamDomain: env.ACCESS_TEAM_DOMAIN },
    { audience: env.ACCESS_AUD },
    { audience: env.ACCESS_AUD?.split(",") },
    { teamDomain: null },
    { audience: null },
    { audience: [undefined, 1, ""] as unknown as ReadonlyArray<string> },
    { clockSkewSeconds: Number.NaN },
    { clockSkewSeconds: Number.POSITIVE_INFINITY },
    { clockSkewSeconds: -1 },
    { clockSkewSeconds: "30" as unknown as number },
  ];
  for (const options of cases) {
    const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, ...options });
    assert.equal(reason(await verifier.verify(good)), "not_configured", String(Object.entries(options)));
  }
  assert.equal(server.fetches(), 0);
});

test("exp must be a finite number and nbf, when present, too", async () => {
  const { verifier, time, userClaims } = await setup();
  const raw = (exp: string, nbf?: string) => {
    const { exp: _exp, nbf: _nbf, ...rest } = userClaims();
    return signPayload(
      keyA,
      `${JSON.stringify(rest).slice(0, -1)},"exp":${exp}${nbf === undefined ? "" : `,"nbf":${nbf}`}}`,
    );
  };
  assert.equal(reason(await verifier.verify(await raw(String(time.seconds() + 60)))), "ok");
  assert.equal(reason(await verifier.verify(await raw("1e999"))), "expired");
  assert.equal(reason(await verifier.verify(await raw(String(time.seconds() + 60), "-1e999"))), "not_yet_valid");
  assert.equal(reason(await verifier.verify(await raw(String(time.seconds() + 60), "null"))), "not_yet_valid");
  const nanClock = createAccessVerifier({
    teamDomain,
    audience,
    fetch: setup().server.fetch,
    now: () => Number.NaN,
    timeoutMs: 100,
  });
  assert.equal(reason(await nanClock.verify(await raw(String(time.seconds() + 60)))), "keys_unavailable");
});

test("a key whose use or key_ops exclude verifying signatures is never used", async () => {
  const { server, verifier, token, time } = await setup();
  const good = await token();
  const keyOpsCases: ReadonlyArray<[unknown, string]> = [
    [["verify"], "ok"],
    [["sign", "verify"], "ok"],
    [["encrypt"], "keys_unavailable"],
    [["wrapKey", "encrypt"], "keys_unavailable"],
    [[], "keys_unavailable"],
    [["verify", "verify"], "keys_unavailable"],
    ["verify", "keys_unavailable"],
    [[1], "keys_unavailable"],
  ];
  for (const [keyOps, expected] of keyOpsCases) {
    clearJwksCache();
    server.keys = [{ ...keyA, jwk: { ...keyA.jwk, key_ops: keyOps } as SigningKey["jwk"] }];
    assert.equal(reason(await verifier.verify(good)), expected, JSON.stringify(keyOps));
    time.advance(jwksRetryAfterMs);
  }
  clearJwksCache();
  server.keys = [{ ...keyA, jwk: { ...keyA.jwk, use: "enc" } }];
  assert.equal(reason(await verifier.verify(good)), "keys_unavailable");
  clearJwksCache();
  const { use: _use, ...noUse } = keyA.jwk;
  server.keys = [{ ...keyA, jwk: noUse }];
  assert.equal(reason(await verifier.verify(good)), "ok");
});

test("a blank entry anywhere in the audience list refuses every token", async () => {
  const { server, time, token } = await setup();
  const good = await token();
  for (const audienceList of [
    [audience, ""],
    `${audience},,other`.split(","),
    [audience, "  "],
    `${audience},`.split(","),
  ]) {
    const verifier = createAccessVerifier({ teamDomain, audience: audienceList, fetch: server.fetch, now: time.now });
    assert.equal(reason(await verifier.verify(good)), "not_configured", JSON.stringify(audienceList));
  }
  const spaced = createAccessVerifier({
    teamDomain,
    audience: `other, ${audience}`.split(","),
    fetch: server.fetch,
    now: time.now,
  });
  assert.equal(reason(await spaced.verify(good)), "ok");
  assert.equal(server.fetches(), 1);
});

test("crit and b64 headers, an oversized kid and an oversized token are malformed", async () => {
  const { verifier, token } = await setup();
  assert.equal(reason(await verifier.verify(await token({}, keyA, { crit: ["exp"] }))), "malformed");
  assert.equal(reason(await verifier.verify(await token({}, keyA, { b64: false }))), "malformed");
  assert.equal(reason(await verifier.verify(await token({}, keyA, { kid: "k".repeat(257) }))), "malformed");
  assert.equal(reason(await verifier.verify(await token({ padding: "p".repeat(16_384) }))), "malformed");
});

test("a key resolver replaces the shared cache, and its failures are keys_unavailable", async () => {
  const { server, time, token } = await setup();
  const good = await token();
  const keyA_ = (await crypto.subtle.importKey("jwk", keyA.jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "verify",
  ])) as CryptoKey;
  const resolving = (lookup: () => Promise<unknown>) =>
    createAccessVerifier({ teamDomain, audience, now: time.now, keys: lookup as AccessVerifierOptions["keys"] & {} });
  const asked: Array<string> = [];
  const known = createAccessVerifier({
    teamDomain,
    audience,
    now: time.now,
    keys: async (kid) => {
      asked.push(kid);
      return kid === keyA.kid ? { kind: "key", key: keyA_ } : { kind: "unknown" };
    },
  });
  assert.equal(reason(await known.verify(good)), "ok");
  assert.equal(reason(await known.verify(await token({}, keyB))), "unknown_key");
  assert.deepEqual(asked, [keyA.kid, keyB.kid]);
  assert.equal(reason(await resolving(async () => ({ kind: "unavailable" })).verify(good)), "keys_unavailable");
  assert.equal(reason(await resolving(() => Promise.reject(new Error("down"))).verify(good)), "keys_unavailable");
  assert.equal(
    reason(
      await resolving(() => {
        throw new Error("down");
      }).verify(good),
    ),
    "keys_unavailable",
  );
  assert.equal(reason(await resolving(async () => ({ kind: "nonsense" })).verify(good)), "keys_unavailable");
  assert.equal(server.fetches(), 0);
});
