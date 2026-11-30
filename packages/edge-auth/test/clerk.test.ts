import assert from "node:assert/strict";
import { beforeEach, test } from "vitest";
import {
  type ClerkSessionConfig,
  clearJwksCache,
  verifyClerkOAuthToken,
  verifyClerkSessionToken,
} from "../src/index.js";
import { clock, keysServer, makeKey, sign } from "./issuer.js";

const issuer = "https://clerk.test";
const jwksUrl = `${issuer}/.well-known/jwks.json`;
const resource = "https://api.test/cms/mcp";
const sub = "user_abc123";
const key = await makeKey("clerk-1");

beforeEach(() => clearJwksCache());

const setup = (authorizedParties: ReadonlyArray<string> = []) => {
  const time = clock();
  const server = keysServer(jwksUrl, [key]);
  const session: ClerkSessionConfig = { issuer, jwksUrl, authorizedParties, fetch: server.fetch, now: time.now };
  const oauth = { issuer, jwksUrl, resource, fetch: server.fetch, now: time.now };
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: issuer,
    sub,
    sid: "sess_1",
    iat: time.seconds(),
    nbf: time.seconds() - 1,
    exp: time.seconds() + 60,
    ...extra,
  });
  const token = (extra: Record<string, unknown> = {}, header: Record<string, unknown> = {}) =>
    sign(key, claims(extra), header);
  return { time, server, session, oauth, token };
};

const reason = (result: { readonly ok: boolean; readonly reason?: string }): string =>
  result.ok ? "ok" : (result.reason ?? "");

test("a session token: user, session id, issuer, time and authorized parties", async () => {
  const { session, token, time } = setup(["https://app.test"]);
  const result = await verifyClerkSessionToken(await token({ azp: "https://app.test" }), session);
  assert.ok(result.ok);
  assert.equal(result.userId, sub);
  assert.equal(result.sessionId, "sess_1");
  const now = time.seconds();
  const cases: ReadonlyArray<[string, Record<string, unknown>]> = [
    ["wrong_party", { azp: "https://evil.test" }],
    ["wrong_party", {}],
    ["wrong_issuer", { azp: "https://app.test", iss: "https://other.test" }],
    ["expired", { azp: "https://app.test", exp: now - 6 }],
    ["not_yet_valid", { azp: "https://app.test", nbf: now + 6 }],
    ["no_user", { azp: "https://app.test", sub: "mch_abc" }],
  ];
  for (const [expected, extra] of cases)
    assert.equal(reason(await verifyClerkSessionToken(await token(extra), session)), expected, JSON.stringify(extra));
  assert.equal(
    reason(await verifyClerkSessionToken(await token({ azp: "https://app.test", exp: now - 4 }), session)),
    "ok",
  );
});

test("an OAuth access token is never a session, and a session never an OAuth token", async () => {
  const { session, oauth, token } = setup();
  const accessToken = await token({ aud: resource, client_id: "client_1" }, { typ: "at+jwt" });
  const result = await verifyClerkOAuthToken(accessToken, oauth);
  assert.ok(result.ok);
  assert.equal(result.clientId, "client_1");
  assert.equal(reason(await verifyClerkSessionToken(accessToken, session)), "wrong_token_kind");
  assert.equal(
    reason(await verifyClerkSessionToken(await token({}, { typ: "application/AT+JWT" }), session)),
    "wrong_token_kind",
  );
  assert.equal(reason(await verifyClerkSessionToken(await token({ client_id: "c" }), session)), "wrong_token_kind");
  assert.equal(reason(await verifyClerkOAuthToken(await token({ aud: resource }), oauth)), "wrong_token_kind");
});

test("the OAuth audience is the endpoint's exact URL, and a resource claim binds too", async () => {
  const { oauth, token } = setup();
  const withAudience = (aud: unknown) => token({ aud }, { typ: "at+jwt" });
  assert.equal(reason(await verifyClerkOAuthToken(await withAudience(["https://other.test", resource]), oauth)), "ok");
  for (const aud of [undefined, "", [], `${resource}/`, resource.toUpperCase(), `${resource}?x=1`, [resource, 1]]) {
    assert.equal(
      reason(await verifyClerkOAuthToken(await withAudience(aud), oauth)),
      "wrong_audience",
      JSON.stringify(aud),
    );
  }
  assert.equal(
    reason(
      await verifyClerkOAuthToken(
        await token({ aud: resource, resource: "https://api.test/forms/mcp" }, { typ: "at+jwt" }),
        oauth,
      ),
    ),
    "wrong_audience",
  );
});

test("keys: unknown, unavailable, bad signature, malformed", async () => {
  const { session, oauth, token, server } = setup();
  const good = await token();
  assert.equal(reason(await verifyClerkSessionToken(`${good.slice(0, -4)}AAAA`, session)), "bad_signature");
  assert.equal(
    reason(
      await verifyClerkSessionToken(
        await sign(await makeKey("other"), { iss: issuer, sub, exp: Date.now() / 1000 + 60 }),
        session,
      ),
    ),
    "unknown_key",
  );
  for (const credential of ["sk_abcdefghijklmnop", "oat_abcdefghijklmnop", ""]) {
    assert.equal(reason(await verifyClerkSessionToken(credential, session)), "malformed", credential);
    assert.equal(reason(await verifyClerkOAuthToken(credential, oauth)), "malformed", credential);
  }
  clearJwksCache();
  server.behavior = "fail";
  const down = await verifyClerkSessionToken(good, session);
  assert.equal(reason(down), "keys_unavailable");
  assert.equal(down.ok ? "" : down.message, "The session signing keys could not be fetched");
});

test("a clock skew or clock that is not a finite number fails closed", async () => {
  const { session, oauth, token } = setup();
  const good = await token();
  assert.equal(reason(await verifyClerkSessionToken(good, session)), "ok");
  for (const clockSkewSeconds of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(
      reason(await verifyClerkSessionToken(good, { ...session, clockSkewSeconds })),
      "expired",
      String(clockSkewSeconds),
    );
    assert.equal(
      reason(
        await verifyClerkOAuthToken(await token({ aud: resource }, { typ: "at+jwt" }), { ...oauth, clockSkewSeconds }),
      ),
      "expired",
      String(clockSkewSeconds),
    );
  }
  assert.equal(reason(await verifyClerkSessionToken(good, { ...session, now: () => Number.NaN })), "keys_unavailable");
});
