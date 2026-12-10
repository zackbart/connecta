# Stripe review

Connected-account routing uses `Stripe-Account` on v1 and `Stripe-Context` on
v2. Organization keys stay refused.

Regenerate the non-JSON success inventory with
`node scripts/audit-provider-media.mjs stripe <exact-pin-document>`.

Stripe's [content-error guidance](https://docs.stripe.com/error-low-level#content-errors)
says an invalid API key fails before execution begins, and its
[request ID reference](https://docs.stripe.com/api/request_ids) puts the request
id in `Request-Id`. That is the `authBeforeExecution` evidence for a `/v1/`
write answered 401 with a nonempty `Request-Id`.

## Value safety

- `POST /v1/tax/calculations` persists a Calculation that a later Tax Transaction can reference, and Stripe bills each call, so it is never a read.
- Stripe's OAuth endpoints (connect.stripe.com) are not in the pinned spec; the generic tools refuse them as unknown paths.
- Client secrets are publishable-side: with the account's publishable key they confirm, complete or read their object from a browser. They are redacted and their operations stay.
- Embedded URLs, v2555: `charge.failure_message` and `charge_outcome.seller_message` are Stripe-written text, scanned wherever a charge appears. Descriptions, metadata, price nicknames, invoice footers and notes are customer data and keep their bytes. The review found no vendor-minted link in other free text.
