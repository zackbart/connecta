# Stripe API review (contributor)

The API-only provider retains the v2555 OpenAPI pin and compact-index options.
`../safety.ts` contains the reviewed verdicts, acknowledged absences and embedded-URL policy; `value-safety.json` records candidates from the full pinned document, independently of compact request schemas.

Refuse credential-minting operations and secret/card expansions before dispatch. Redact client secrets, signing secrets, stored secret payloads and bearer links before paging or projection, including expanded resources and events. Connected account routing uses Stripe-Account on v1 and Stripe-Context on v2; organization keys remain refused.

Stripe's [API v1 content-error guidance](https://docs.stripe.com/error-low-level#content-errors) names ‘an invalid API key’ among errors that occur ‘before execution begins’. Its [request ID reference](https://docs.stripe.com/api/request_ids) places the request identifier in the `Request-Id` response header. Connecta treats a dispatched write's HTTP 401 as an authentication refusal only for a `/v1/` operation with a nonempty `Request-Id`. Other dispatched Stripe writes answered 401 keep the authentication handoff and have an unknown outcome. The live kit mapper retains the prototype's bounded facts, lock-timeout conflict rule and withheld error wording. Endpoint digests describe canonical vendor requests and full success responses, not compact or lenient kit declarations.

## Response-media hardening (#1000)

The byte-exact v2555 pin (sha256:9119e72c7ff8) declares exactly one
non-JSON success operation: GET /v1/quotes/{quote}/pdf, application/pdf.
Only that operation/media pair accepts binary bytes, still bounded and checked
for sent secrets before encoding. The pin declares no text, CSV, XML or NDJSON
successes. The previous blanket text/binary allowance had no operation evidence
and is removed. JSON reads and writes answered HTML/plain text or arbitrary
binary now fail as UnreadableBody. A dispatched write has an unknown outcome,
check-before-repeat guidance and one send.

Reproduce the complete inventory with
`node scripts/audit-provider-media.mjs stripe <exact-pin-document>`.
