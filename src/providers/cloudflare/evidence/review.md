# Cloudflare review

- GraphQL Analytics is documented outside the REST OpenAPI document. `graphql.document.json` is a hand-written OpenAPI description of only its JSON request and response envelopes, from the [GraphQL Analytics API reference](https://developers.cloudflare.com/analytics/graphql-api/); it describes no dataset, field or filter.
- A GraphQL `zoneTag` that is a domain name can be answered with analytics rather than refused, so tags are held to the 32-hex shape of REST zone ids.
- v4 replies can report `success: false` with HTTP 200.
- An ownership reply names its owner only in `result.account.id`.
- Lists page through `result_info.cursor`, `result_info.cursors.after` or page numbers ([DNS records](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/), [KV keys](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/subresources/keys/methods/list/), [R2 buckets](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/list/), [R2 objects](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/objects/methods/list/)). Some APIs page outside `result_info`, such as Cloudforce One's `pagination.cursor`.
- The documented rate limit is 1,200 requests per five minutes.
- The Global API Key scheme sends the account email in `X-Auth-Email` and proves it with `X-Auth-Key` ([List Accounts](https://developers.cloudflare.com/api/resources/accounts/methods/list/)), so only `x-auth-email` is a public identifier.
- Three raw Worker content operations label their success media with the literal `string` and can return any non-JSON media.

Regenerate the non-JSON success inventory behind [lib/response-media.ts](../lib/response-media.ts) with
`node scripts/audit-provider-media.mjs cloudflare <exact-pin-document>`.

## Errors and pin repairs

- Cloudflare publishes no table of error codes. On a 400, codes 1001, 6003, 6111, 9103, 9106 and 9107 are credential failures, from community reports and probing. 10000 ("Authentication error") is also reused for validation, so it means authentication only on a 401 or 403. Authentication failures have their own rate limit (429, code 10502).
- Pin 843eae2f declares 16 integer path ids with `minimum: 0` and `exclusiveMinimum: true`; [lib/path-bounds.ts](../lib/path-bounds.ts) holds them to 1 or more.

## Embedded URLs

Pin 843eae2f: build log lines, Pages deployment log lines and Workers Observability event messages, errors and sources are raw log text, so URLs in them are scanned. DNS TXT content, KV values, Access custom HTML, Waiting Room pages and other operator content keep their query parameters. The review found no Cloudflare-minted link in other free text, AI Search item and job logs included, and no reason for a Cloudflare-, R2- or S3-wide file-host policy.
