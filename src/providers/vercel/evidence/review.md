# Vercel review

## Vendor behavior

- Project environment reads can return decrypted values; the named metadata read sends `decrypt=false`.
- `GET /v8/artifacts/{hash}` serves binary bytes despite its JSON declaration, so it is refused.
- `application/stream+json` is framed JSON, not an ordinary `+json` document.
- An environment upsert can answer 2xx with a nonempty `failed[]` (`ENV_CONFLICT`, `ENV_ALREADY_EXISTS`), with or without created variables. `failed[].error.message` can quote sent or stored values.
- An audit event's `drainUrl` can carry credentials in path segments and `?token=`.
- `pagination.next`, `pagination.nextCursor` or a top-level `nextCursor` continue a list; `next` can be URL-shaped.

## Team pin

Sources: [team scoping](https://vercel.com/docs/rest-api/reference/welcome),
[project ownership](https://vercel.com/docs/rest-api/projects/find-a-project-by-id-or-name)
and [deployment ownership](https://vercel.com/docs/rest-api/deployments/get-a-deployment-by-id-or-url).
`teamId` names the team a request runs for; projects report `accountId` and
deployments `ownerId`. Public deployment metadata alone never proves ownership.

## Response media

Regenerate the success-media inventory from a local copy of the pinned bytes
with `node scripts/audit-vercel-media.mjs <retained-openapi.json>`; the script
checks the pinned SHA-256 first.

## Embedded URLs

Index sha256:5a702fd2dc76, reviewed 2026-10-19: deployment `errorMessage`, build event `payload.text` and `text`, and runtime log `message` are scanned. Deployment meta, descriptions and other application content keep their query parameters. No vendor-minted bearer link is documented elsewhere, CI `failureReason` and task recommendations included.
