# Google Slides step 2 contract review

Contributor evidence for the archived official Slides v1 Discovery revision 20261019. The exact source SHA-256 is
`ed0b6619e9f776a4c9c4094a303dbaaa47a79e90ceada26ae0c7c2986ee30fea`.
The primary pin records the original and its deterministic `google-discovery-v1` conversion relation;
the generated index names both source and normalized-document digests.

All five source methods remain searchable. Four generic JSON routes are
admitted by literal key: presentations.get, pages.get, presentations.create
and presentations.batchUpdate. presentations.get's single required path
parameter is `presentationsId`, reconciled from Discovery's flatPath; the
other presentation operations use `presentationId`. Every index uses
`pathMatching: "uri-template"`, and the named client validates its declared
template against the same index before authentication/dispatch.

The generic thumbnail operation is explicitly refused. Its `contentUrl` is a
capability that opens as the requester for about 30 minutes. Only the existing
named `get_slide_thumbnail` workflow may return it. The same source contract
states that `Image.contentUrl`, `SheetsChart.contentUrl`, and
`StretchedPictureFill.contentUrl` carry this capability. Structural responses
withhold `contentUrl` throughout the recursive presentation/page graph;
field selection cannot restore it. Ordinary user-authored `Link.url`,
`Image.sourceUrl`, and the permission-dependent `Video.url` remain data.
No credential, resource/access key or minted service token is returned by the
remaining five-method response schemas. Split rich-text lanes are checked
before style objects can separate fragments of a sent credential.

The complete archived Request schema has 49 kinds. The named batch and hatch
retain exactly the existing reviewed set, with one kind per request and a
1–100 request bound. The hatch requires a nonempty
`writeControl.requiredRevisionId`, independently of schema compaction. The
existing five comment request kinds are retained from the shipped surface;
public comment documentation's preview wording does not authorize another
method or kind. No comment capability was newly admitted. Deck and comment mutations save separately. The hatch preserves vendor replies and ids after safety and subject to `fields`. If comments were requested and Google supplies no save state, `warnings` says `commentUpdateState: not reported`. Other unsettled states also add reconciliation advice. Named workflows retain their bounded, id-preserving projections and use `COMMENT_UPDATE_STATE_UNSPECIFIED` when a requested comment update has no reported state.

Google structured revision preconditions remain conflicts. HTTP 404 cannot
prove absence, and revision ids are not replay keys. No
`authBeforeExecution` claim or new sensitive-field option is introduced.
Standard mode activates H5's incomplete-body wording. H9 cold/warm timings
are local characterization only; no deadline changes or SLA are implied.

## Named surface retention

All 15 existing tools stay. Deck/page reading preserves reading order,
groups, placeholders and cross-tool text/notes continuation; layout/comment
lists preserve joins and anchors; thumbnail retrieval is a reviewed exception;
creation/replacement helpers preserve workflow semantics; six comment writes
preserve thread/post identity and independent save outcomes. The batch wrapper
stays until BEFORE evidence and a later orchestrator ruling authorize any
retirement. Paid eval results are recorded in `eval/baselines/notes-google-slides-step2.md`.
Reviewed first sentences retain all eval-write action words within the compiler’s
120-character limit. Refused thumbnail discovery carries its reason in that
first sentence. Natural-query rows check writes with and without a method
filter, and named-read field selection retains truncation disclosures.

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
