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
