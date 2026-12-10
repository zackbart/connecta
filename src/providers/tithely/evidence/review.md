# Tithe.ly review

The [API reference](https://docs.tithe.ly/reference/introduction) documents one
operation per page, and each page's `.md` embeds a one-operation OpenAPI 3.1
snippet; `drift.json` names the page of every operation in `api.ts`.

- The reference documents no error shape. Refusals arrive as HTTP 200 `{status: "fail", reason}` with no code, as the recorded fixtures of the third-party [Omnipay driver](https://github.com/elvanto/omnipay-tithely) show; they also confirm the charge envelope and form-encoded bodies.
- Writes are form-encoded: every curl sample and the Omnipay driver send `-d field=value`, though each snippet declares an `application/json` body (ReadMe's default).
- Lists answer `{status, type, data: []}`, single reads and writes `{status, <kind>_id, type, object}`. Charges answer either the bare record, as the reference shows, or the single-record envelope.
- Lists page by id with `starting_after` or `ending_before`, `limit` (default 10; charges document a maximum of 100) and `order_by`. No `has_more` is returned. Payment methods come back in one unpaged response.
- Charges and recurring gifts are listed only for a donor or an organization.
- Nothing documents whether an id outside the key's reach answers 404, so a 404 proves no absence. No conflict status is documented.
- Keys carry `pub_` and `pri_` prefixes, but Tithe.ly has never promised them, so only a swapped pair is refused.
- An undocumented, non-public v2 exists at `https://tithe.ly/api/v2`; the client is confined below `/api/v1`.
- The v1 reference documents no idempotency key for any write, charges and refunds included ([create a charge](https://docs.tithe.ly/reference/create-a-charge), [refund a charge](https://docs.tithe.ly/reference/refund-a-charge)).
