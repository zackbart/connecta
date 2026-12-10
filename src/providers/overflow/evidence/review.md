# Overflow review

Overflow publishes its OpenAPI 3.0 document only on staging:
<https://server.stage.overflow.co/api/docs/openapi.json>. The declarations in
`api.ts` correct these errors in it:

- The create-donor response references an empty `NonprofitDonorProfileEntity`.
- The donor-scoped subscription list references that entity as its path `donorId`; it is a string id.
- Array query parameters are named without brackets, but the working wire framing repeats bracketed keys (`statusBucket[]`, `locationIds[]`, `types[]`).
- The old webhook fixture carries a `secret` absent from the response schema, so webhook operations drop keys matching `/secret|signing|hmac/i` at any depth.

Subscription creation spells frequencies `month`; update spells them `monthly`.
Refund initiation documents a JSON string, and a NestJS server can acknowledge
it as `text/plain`.

The [authentication page](https://docs.overflow.co/api-reference/authentication)
lists `x-client-id` as "Public identifier" and `x-api-key` as "Secret key", but
keeps both out of logs, so the whole client id stays matched in output.
