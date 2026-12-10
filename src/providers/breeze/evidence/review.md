# Breeze review

Breeze publishes only the HTML [API reference](https://app.breezechms.com/api);
`openapi.document.json` is a hand conversion of it. Giving, funds and pledges
left that reference around September 2023 and come from the
[2023-06-07 archive](https://web.archive.org/web/20230607234759/https://app.breezechms.com/api).

- Every operation, writes included, is a GET, so only an explicit verdict makes an operation a read.
- The reference's optional and default columns are inconsistent. Required parameters follow each endpoint's argument table and PHP example. The archive does not say which giving-add fields are required, so all stay optional.
- Calendar `address` (a keyless private feed) and `embed_key` grant access and are always withheld.
- Successes are JSON whatever their Content-Type.
- A bare `false` from a destructive operation reports a failure.
- Parameters ending in `_json` take JSON-encoded strings.
- Breeze documents no conflict, idempotency or authentication-before-execution contract.
- Lists return no total, so only a short page ends one.
- The 2023 giving table spells dates DD-MM-YYYY while its example sends `2022-1-15`; the server parses both, so tools send ISO days.
- Keys are account-wide with no scopes: 401 and 403 both mean the key, and 404 is an absent endpoint or record.
