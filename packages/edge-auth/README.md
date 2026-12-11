# @zackbart/edge-auth

Token verification for Workers and Node: Cloudflare Access application tokens,
Clerk session and OAuth access tokens, and any RS256 JWT, over WebCrypto, with
one JWKS cache shared by every verifier in the isolate. Plain TypeScript, no
runtime dependencies, no Effect; runs on Cloudflare Workers and Node 22+.
[Connecta](https://github.com/zackbart/connecta) builds its Access, Vercel
workload and Google ID-token checks on it.

```sh
npm install @zackbart/edge-auth
```

| Export                                                                            | What                                                                                           |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `createAccessVerifier(options)`                                                   | `{ verify(token) }` for one Access team and application(s)                                     |
| `accessTokenFromRequest(request, { cookie? })`                                    | The `Cf-Access-Jwt-Assertion` header, else (with `cookie: true`) the `CF_Authorization` cookie |
| `verifyClerkSessionToken(token, config)`                                          | A Clerk session token (`iss`, `exp`/`nbf`, `azp`, a `user_` subject; never an OAuth token)     |
| `verifyClerkOAuthToken(token, config)`                                            | A Clerk OAuth JWT access token for one endpoint (`typ: at+jwt`, `aud` its exact URL)           |
| `verifyRs256Jwt(token, config)`                                                   | Any RS256 JWT: signature, `exp` and `nbf`; every other claim is returned for the caller        |
| `fetchJwks(url, options?)`, `importJwks(body)`                                    | One bounded JWKS read, and the key rules, for a caller that keeps its own cache                |
| `accessCertsUrl`, `normalizeEmail`, `decodeJwt`, `looksLikeJwt`, `clearJwksCache` | Helpers (`clearJwksCache` is for tests)                                                        |

Token-verification calls resolve to `{ ok: true, … }` or
`{ ok: false, reason, message }`. **`reason: "keys_unavailable"` is a 503**
(the signing keys could not be fetched: retry); every other reason is a 401.
`message` is for logs.

## An Access-protected Worker

```ts
import { type AccessVerifier, accessTokenFromRequest, createAccessVerifier } from "@zackbart/edge-auth";

interface Env {
  ACCESS_TEAM_DOMAIN?: string; // example.cloudflareaccess.com (https:// optional)
  ACCESS_AUD?: string; // the Access application's AUD tag; several, comma-separated, while moving apps
}

let verifier: AccessVerifier | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    verifier ??= createAccessVerifier({ teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD?.split(",") });
    const result = await verifier.verify(accessTokenFromRequest(request, { cookie: true }));
    if (!result.ok) {
      const status = result.reason === "keys_unavailable" ? 503 : 401;
      return Response.json({ error: result.reason }, { status, headers: status === 503 ? { "retry-after": "30" } : {} });
    }
    if (result.identity.kind !== "user") return new Response(null, { status: 403 });
    return new Response(`Hello ${result.identity.name ?? result.identity.email}`);
  },
};
```

`createAccessVerifier({ teamDomain, audience, allowServiceTokens?, clockSkewSeconds?, fetch?, timeoutMs?, now?, keys? })`:

- **Fail closed.** A missing or empty `audience` (`undefined`, `""`, `[]`), a
  list with any blank entry (`"a,,b".split(",")`, a trailing comma), a missing
  team domain or one that isn't a hostname, or a `clockSkewSeconds` that isn't a
  finite number of at least 0 refuses every token (`not_configured`) without
  fetching keys. An unset binding is enough: nothing throws. Entries are
  trimmed, so `"a, b".split(",")` is two audiences.
- **Checks**, in order: RS256 with a `kid` from the team's
  `https://<team>/cdn-cgi/access/certs` (never a key the token names) and no
  `crit` or `b64` header, the signature, `iss` `https://<team>`, `exp`/`nbf`
  (finite numbers; `nbf` optional; `exp` with no leeway, so an expired token
  never mints anything downstream; `nbf` with `clockSkewSeconds` of leeway,
  default **30**), `aud` containing any of `audience` (exact strings, every
  entry a non-empty string), `type === "app"`, then the identity.
- **Users** have an `email`: `{ kind: "user", email, sub, name?, claims }`, the
  email NFC-normalized, trimmed and lowercased, `sub` required.
- **Service tokens** (no email, a `common_name`) are refused (`service_token`)
  unless `allowServiceTokens: true`: then `{ kind: "service", commonName, claims }`.
  Check `identity.kind` before treating a caller as a person.
- **The cookie.** Access sends the header only on paths it protects; on paths
  it bypasses, browsers still send `CF_Authorization`. Read the cookie only where
  that is what you want (`{ cookie: true }`).

Reasons: `not_configured`, `missing_token`, `malformed`, `unsupported_algorithm`,
`unknown_key`, `bad_signature`, `wrong_issuer`, `expired`, `not_yet_valid`,
`wrong_audience`, `wrong_type`, `no_email`, `no_subject`, `service_token`,
`keys_unavailable`.

## Clerk

```ts
const session = await verifyClerkSessionToken(token, {
  issuer: "https://clerk.example.com",
  jwksUrl: "https://clerk.example.com/.well-known/jwks.json",
  authorizedParties: ["https://app.example.com"], // empty: azp not checked
});
if (session.ok) session.userId; // user_…, and session.sessionId when the token has `sid`
```

`verifyClerkOAuthToken(token, { issuer, jwksUrl, resource })` takes only a JWT
access token (`typ` `at+jwt` or `application/at+jwt`) whose `aud` contains
`resource` exactly (and whose `resource` claim, if any, does too), and answers
`{ ok: true, userId, clientId? }`. A session never passes there, and an OAuth
token (`typ` `at+jwt`, or a `client_id` claim) never passes as a session, with
or without authorized parties. Clerk's leeway is **5 s** (`clockSkewSeconds`);
a skew that isn't a finite non-negative number answers `expired`; a clock that
isn't a finite number is handled as described under The JWKS cache.
Reasons: `malformed`, `wrong_token_kind`, `unsupported_algorithm`, `unknown_key`,
`bad_signature`, `wrong_issuer`, `expired`, `not_yet_valid`, `wrong_party`,
`wrong_audience`, `no_user`, `keys_unavailable`.

## Any RS256 JWT

```ts
const result = await verifyRs256Jwt(token, { jwksUrl: "https://issuer.example.com/.well-known/jwks" });
if (result.ok && result.claims.iss === "https://issuer.example.com" && result.claims.aud === "my-api") {
  // admitted
}
```

`verifyRs256Jwt(token, { jwksUrl | keys, clockSkewSeconds?, fetch?, timeoutMs?, now? })`
checks the header, the signature against a key for its `kid`, `exp` with no
leeway and `nbf` with `clockSkewSeconds` (default **30**). It checks no issuer,
audience or subject: they are the caller's, from `result.claims`. Reasons:
`not_configured` (no key source, or a bad skew), `malformed`,
`unsupported_algorithm`, `unknown_key`, `bad_signature`, `expired`,
`not_yet_valid`, `keys_unavailable`.

## Your own key source

Every verifier takes `keys: (kid) => Promise<KeyLookup>` in place of the shared
cache: `{ kind: "key", key }`, `{ kind: "unknown" }` when the keys in hand have
no such `kid`, or `{ kind: "unavailable" }` when they could not be read. A
resolver that throws, rejects or answers anything else is `unavailable`. A
returned `key` verifies only if it is a public `RSASSA-PKCS1-v1_5` key with hash
`SHA-256`, usage `verify` and a 2048- to 4096-bit modulus; any other key is
`bad_signature`, so a resolver cannot make RS256 accept another digest. With
`keys`, `fetch` and `timeoutMs` go unused. Build such a cache on
`fetchJwks(url, { fetch?, timeoutMs?, waitUntil? })`, which makes one bounded
read and resolves the imported keys or `undefined`. It answers at its deadline
even while a `fetch` that ignores the abort is still pending; `waitUntil`
receives a promise that settles only once that fetch and any body cancellation
have, so a Worker can pass `waitUntil: (promise) => ctx.waitUntil(promise)`, or another runtime can keep that work counted until it settles. Whatever `waitUntil` returns or throws is
ignored, a rejected promise included.

## The JWKS cache

One cache per isolate, keyed by JWKS URL, shared by every verifier:

- keys serve for 10 minutes (`jwksTtlMs`); a `kid` they lack (a rotation)
  refetches at most every 30 s (`jwksRefetchAfterMs`);
- each cache period here (key lifetime, held keys, both hold-offs and a
  running refetch) ends after its length on `performance.now()`, or sooner
  once `now` passes its end; the fetch deadline is a timer, and token claims
  are checked against `now` alone;
- each fetch has a 5 s deadline over the response and its body (`timeoutMs`,
  `defaultJwksTimeoutMs`), aborted when it passes, even if the `fetch` ignores
  the signal; a body still streaming then is cancelled; a `NaN` `timeoutMs`
  takes the default, and others are clamped to 0 through 2³¹−1 ms;
- a fetch follows no redirect, reads at most 64 KiB (`maxJwksBytes`) and
  accepts at most 16 keys (`maxJwksKeys`);
- a key is usable only as an RS256 signature key: `kty` `RSA`, `alg` absent or
  `RS256`, `use` absent or `sig`, `key_ops` absent or including `verify`, no
  private part (`d`), and a modulus of 2048 to 4096 bits; unusable keys are
  skipped, and two usable keys with one `kid` fail the whole set;
- after a failed fetch (error status, redirect, timeout, network, an oversized
  body, a keyset with no usable key) the next waits 30 s (`jwksRetryAfterMs`),
  and keys fetched in the last hour (`jwksMaxStaleMs`) keep verifying; older
  keys, or none, are `keys_unavailable`, never `unknown_key`;
- an empty keyset is a failed fetch, not a withdrawal of every key: Access and
  Clerk always publish their current signing key, so an empty answer is a
  broken response, and treating it as authoritative would sign everyone out
  during it. A rotation (a keyset without the old `kid`) is authoritative and
  retires the old key at once;
- overlapping fetches are ordered: an older answer never replaces newer keys,
  and a failed fetch answers from the newest keys in the cache, not the ones it
  started with.

Concurrent requests each fetch rather than awaiting one shared fetch: workerd
can cancel a request that waits on I/O another request started ("The script
will never generate a response"). A refetch for an unknown `kid` is recorded
before it starts, so concurrent unknown `kid`s on a warm isolate cause one fetch
per 30 s; while it runs they are `keys_unavailable` (retry), after it
`unknown_key`. How long a refetch counts as running is set by the timeout of
the caller that started it, so callers with different `timeoutMs` never cut
each other's refetch short or wait on one past its own deadline.

Tokens longer than 16 KiB (`maxJwtLength`) are `malformed`, and `decodeJwt`
returns `undefined` for them. `looksLikeJwt` checks only the three-part
base64url shape, at any length, as in 0.1.2. A `now` that throws or returns
anything but a finite number counts as a `NaN` clock: the token is refused,
never a rejection. With `keys` it is `expired`; with the shared cache it is
`keys_unavailable`, and the cache neither reads nor records anything for that
call, so throttling holds once the clock recovers.

The types need `Request`, `Response` and `CryptoKey` (`@cloudflare/workers-types`
or the DOM lib).

## History

In 0.2.2 every JWKS cache period (key lifetime, keys held through failed
fetches, both fetch hold-offs and a running refetch) ends after its length on
`performance.now()`, or sooner once `now` passes its end. The API is unchanged.

0.2.1 corrects this README only; the code is unchanged. It no longer claims
that nothing throws or rejects, since only the token-verification calls
resolve to `{ ok, … }` results, and the `fetchJwks` example now passes
`waitUntil: (promise) => ctx.waitUntil(promise)` instead of an unbound
`ctx.waitUntil`.

0.2.0 is the first npm release. Earlier versions shipped as the private
tarball `@seraphim/edge-auth`; 0.2.0 moves from `@seraphim/edge-auth` 0.1.2
with the same API, so a consumer changes only the import name. It adds
`verifyRs256Jwt`, the `keys` option, `fetchJwks`, `importJwks`, `decodeJwt`
and their types, and these changes:

- an audience list with a blank entry refuses every token, instead of dropping
  the entry;
- a refetch counts as running until the deadline of the caller that started
  it, instead of the deadline of whichever caller asks, so a shorter `timeoutMs`
  no longer ends another caller's refetch early;
- a JWKS fetch refuses redirects, reads at most 64 KiB and 16 keys, cancels a
  body still streaming at its deadline, and rejects a set that names one `kid`
  twice; keys with a private part or a modulus over 4096 bits are skipped;
- tokens with a `crit` or `b64` header, a `kid` over 256 characters, or a length
  over 16 KiB are `malformed`.
