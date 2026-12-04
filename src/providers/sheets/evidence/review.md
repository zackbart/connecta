# Sheets step 2 review

The exact archived official Discovery bytes are SHA-256
94799a4eedbb5115c6a656bb96c9d6af73167b9980b91586ce3e45cfd2c630f3,
revision 20261019. The normalized OpenAPI document and compact index are
reproducible offline. Inventory: 17 source methods, 17 indexed, seven explicit
reads and ten writes; no method omitted. Named dispatches are a subset.

Read POST reviews: spreadsheets.getByDataFilter returns matching spreadsheet
metadata/grid data, values.batchGetByDataFilter returns matched cell values,
and developerMetadata.search returns matched metadata. Their documented
contracts describe reads without mutation. They keep source read verdicts;
POST alone grants no credential replay. The only Sheets product scope is `spreadsheets`.

The Request schema contains 74 kinds. Exactly 64 ordinary spreadsheet kinds
are admitted, with 1–100 requests and one kind per request. Five preview comment
kinds (insertComment, addCommentReply, updateCommentPost, deleteComment,
deleteCommentReply) and five external data-source kinds (addDataSource,
updateDataSource, deleteDataSource, refreshDataSource,
cancelDataSourceRefresh) are refused locally on named and hatch batches.
External data-source configuration via creation payloads is also refused.
Nested vendor request contracts remain recoverable in details; their compact
checker does not replace the independent kind/size guards.

## Value safety and S6

Reviewed every newly reachable response schema. Cells, formulas, notes,
comments' read metadata, developer metadata, data-source read descriptions,
spreadsheet URLs and rich-text links are requested user content. They are not
a configurable personal-data set. No sensitiveFields option is introduced.
The flagged scorecard keyValueData is a chart's cell-data range, not a secret.
The metadata search operation is a safe lookup, not credential discovery.
No response schema declares a vendor-issued access token or temporary media
capability destination. Embedded signed URLs: none found in the vendor's
response descriptions; global signing-name defense covers free text. Ordinary
user-authored links remain available. Sent-secret safety precedes projection,
field selection and truncation on every named and hatch reply.

## Local path policy

Only colons in the range segment under /spreadsheets/<safe-id>/values/ are
normalized. Literal :append/:clear suffixes are preserved. Encoded trailing
actions, encoded unreserved bytes and encoded ids retain the shared refusal.
Resolution and transport use the normalized path through googleHatchBinding;
there is no alternate origin, raw fetch or subject selector.

## Errors and held items

Standard googleErrors retains reviewed reason vocabulary and numeric retry
facts. Unknown ids remain ambiguous and prove no absence. H5 uses standard
incomplete-read wording; H9 is characterized without increasing deadlines.
No revision/idempotency guarantee or 401-before-execution evidence is claimed.
H1 core behavior is already in the baseline; other held items are not Sheets
changes. Batch-wrapper retirement needs eval evidence and an orchestrator
ruling; all nine named tools remain.

Sheets declares no stored vendor-credential response family. Reviewed error
bodies may echo requested user content or request credentials, so the table
retains vendor error details through `vendorErrors`; sent-secret redaction
runs before error mapping. The [HTTP kit fault probes](../../../../test/http-kit.test.ts) exercise the redacted error path, and [sent-secret tests](../../../../test/sent-secrets.test.ts) cover encoded echoes. A benign chart-range candidate must not silently remove
all diagnostic prose from metadata errors.

## Follow-up verification

The legacy `get_values` positional cursor uses a signed codec bound to read arguments, deployment, connection and caller. Modified and unsigned cursors fail before dispatch; this is content paging, not a vendor token or revision guarantee. Both named reads validate fields before sending, apply projections and retain `truncated`; cell reads also retain their content page. Named create, add and append operations retain `destructiveHint:false` annotations.

The [Sheets provider tests](../provider.test.ts) cover signed cursors and read projections. The [named tool declarations](../tools.ts) define the write annotations. The [step-2 evaluation notes](../../../../eval/baselines/notes-google-sheets-step2.md) record measurements, trials and historical verification.

### Historical H9 timing samples

H9 characterization on bigserv, Node 22.23.3, source imports through tsx,
no deadline changes: at baseline 008251a8 import/factory were 3,784/51 ms,
first call to first send/total 187/312 ms; warm reads 15–18/24–30 ms.
The product sample was 2,969/94 ms, first send/total 137/235 ms,
warm reads 13–17/24–25 ms, first operation search 80 ms. Heap delta
including construction and three reads was 52.3 → 56.2 MB. These are
single local samples under concurrent host load, not latency guarantees.

## OAuth mode (#1375)

Besides domain-wide delegation, a connection may select OAuth mode with
`{ oauth: { clientId, clientSecret }, authScope }`. The grant follows Google's
web-server authorization-code flow
(https://developers.google.com/identity/protocols/oauth2/web-server): consent at
`https://accounts.google.com/o/oauth2/v2/auth`, code exchange and refresh at
`https://oauth2.googleapis.com/token` with the client credentials in the request
body, S256 PKCE, and the product's delegation scope, plus the identity scopes described below when `accounts` is configured. The access token
is sent only to the product's API origin. No revocation endpoint is configured:
Google's revocation ends every grant the person gave the Google Cloud project,
including its other OAuth clients, so revoking one connector's token would also
end other connectors' and other clients' grants. A read
answered 401 renews once and replays once; a write answered 401 is never resent
and keeps the downstream authorization handoff. Google's granular consent lets
a person decline a requested scope; the resulting `insufficientPermissions`
refusal tells them to reconnect and allow every requested permission. Tool
classification, value safety, confinement and the operation index are the same
in both modes; only the token source and error advice differ.

## Allowed accounts (#1381)

An OAuth-mode connection may set `accounts`, which restricts the Google account
a consent may bind. It adds `openid` and `email` to the product's scopes and
`prompt=select_account consent` to consent, and nothing else. At the callback,
before the grant is stored, the account comes from the ID token in Google's
token response, validated as
https://developers.google.com/identity/openid-connect/openid-connect#validatinganidtoken
describes: an RS256 signature by a key from `https://www.googleapis.com/oauth2/v3/certs`,
issuer `https://accounts.google.com` or `accounts.google.com`, the client id as
`aud`, and a current lifetime. Both rule types require an ID token with a verified `email`. Address rules match that email. Domain rules match the `hd` claim because a consumer account may carry a verified address at any domain. A refused account stores nothing and revokes nothing.
