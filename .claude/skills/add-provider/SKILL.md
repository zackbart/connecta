---
name: add-provider
description: Add or change a maintained connecta provider under the provider standard (API layout, fixed evidence, generated drift and guide sections, one agent-facing shape), with classification, value safety, fixtures, bundle baselines, and vendor-contract drift evidence, or review vendor contract drift with providers:check.
---

# Add or change a maintained provider

Read `PRINCIPLES.md`, `documentation/architecture.md` (Providers and reviewed
classification; Contributor provider kit), and `documentation/providers.md`.
This skill describes the current provider workflow. Decisions
[0010](../../../decisions/0010-effect-provider-kit.md),
[0011](../../../decisions/0011-provider-standard.md) and
[0012](../../../decisions/0012-hosted-mcp-runtime-discovery.md) record its design history.

`test/provider-standard.node.test.ts` enforces layout (L), evidence (E),
drift (D), guide (G) and surface (S) rules on every provider folder;
`test/provider-conventions.test.ts` applies the tool conventions on Node.
The generator refuses D or G violations before writing any output.

## Workflow

1. Use the standard folder below and `defineApiProvider` from
   `src/http/provider.ts` for an API implementation. It builds on
   `defineProvider`, validates construction and derives generation facts.
   Import internal kit modules by explicit source path. Deployment factories
   return ordinary Connectors; published declarations name no Effect type.
2. Review the vendor contract, classification, credential withholding and
   paging before implementing tools. Declare `publicIdentifierHeaders` only for
   a header the vendor's contract shows names the account rather than proving
   it, and cite that in `evidence/review.md`; a header's name is never evidence.
   Reviewed path calls need an indexed safety resolver; caller-supplied
   templates never establish policy. An explicit global review applies only
   where unindexed paths are permitted.
3. Reuse compact stateful provider outcomes through published deployment
   adapters. Grade independent fake state, physical requests, final answers,
   identity and secrecy; prove no-op and fabricated answers fail. Cover native
   Workers boundaries where applicable and keep focused vendor fault probes.
   Do not add characterization goldens or migration exemptions.
4. Generate indexes, evidence and guides, run the verification below, and
   record changed outcomes for each affected provider. For breaking tool,
   argument, envelope or guide changes, map the changes in a fragment following
   [AGENTS.md](../../../AGENTS.md#conventions) and update installed migration instructions.

## API providers only

Maintained providers vendor APIs only,
with `kind: "api"`. Hosted MCP servers use generic `remoteMcp()` deployment
entries; never add provider presets, review maps, schema pins, hosted captures,
hosted drift checks, or hosted guide blocks. The installed operator procedure
is `documentation/hosted-mcp-migration.md`.

Remote source classification uses only fail-closed server annotations. Deployment
policy belongs in `ConnectaConfig.classification`; `classify` is rejected at
construction. Legacy hosted selectors must name that generic replacement and
must never silently select an API credential.

## The folder (L)

| Path                                              | Kinds | Holds                                                                                                                                                                                                      |
| ------------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                                        | `api` | One `defineProvider` (directly or through the kit's `defineApiProvider`): options, kind, guide context, wiring                                                                                             |
| `api.ts`                                          | `api` | The vendor: operations, `VendorErrors`, authentication, `result`, probe, page size, hatch verdicts                                                                                                         |
| `tools.ts`                                        | `api` | Kit tools and projections; it may import area modules from `lib/`                                                                                                                                          |
| `safety.ts`                                       | `api` | Optional: the reviewed value-safety table, its `absent` acknowledgements, the embedded-URL review                                                                                                          |
| `SKILL.md`                                        | `api` | Agent-facing domain guidance (G)                                                                                                                                                                           |
| `drift.json`                                      | `api` | Version 2 (D)                                                                                                                                                                                              |
| `evidence/`                                       | `api` | Fixed names (E)                                                                                                                                                                                            |
| `fixtures.ts`                                     | `api` | `fixture`: name, credential-free options, mode cases, `create()`, and convention data (allowed verbs, justified nested-description exceptions, auth category); runs on Node and against the packed tarball |
| `provider.test.ts`                                | `api` | Focused provider-specific logic/fault regressions; use shared stateful outcome journeys for workflows. `provider.node.test.ts` only when Node is required                                                  |
| `provider.<topic>.test.ts`                        | `api` | Optional further suites, such as `provider.safety.node.test.ts`                                                                                                                                            |
| `skill.generated.ts`, `openapi.generated.ts`      |       | Generated; never edit                                                                                                                                                                                      |
| `lib/*.ts`                                        | `api` | Any other implementation module                                                                                                                                                                            |
| `eval/fake.ts`, `eval/tasks.ts`, `eval/deploy.ts` | `api` | Optional, together: unshipped eval wiring (the fake vendor, its tasks and outcome/smoke enrollment, its Node-free connector). See [Eval wiring](#eval-wiring)                                              |
| `eval/worker.ts`                                  | `api` | Optional: the dedicated `worker-<name>` smoke composition                                                                                                                                                  |

- `eval/` holds only the four names above and never ships: the build
  excludes it and the package smoke refuses it. Eval files import connecta by
  its published names, like `eval/`; nothing else in the folder may.
- `index.ts` never uses `asProviderFactory`, defines a tool, calls
  `remoteMcp()`, or builds guide text. Preserve the public
  `@zackbart/connecta/providers/<name>` import. Imports stay relative.
- `src/providers/_shared/` holds shared implementation and never becomes a
  public provider.
- A Node-only suite starts with `// Node-only: <reason>`. Tests and fixtures do
  not ship; generated skill strings do.
- Every fixture exports `createAuthored()` returning a connector whose nonempty
  `staticTools` catalog contains every Connecta-authored tool, offline. The
  generator imports `fixtures.ts` and calls `createAuthored().staticTools` to
  derive paging names and continuation locations from input/output schemas.
  Missing `createAuthored`, absent `staticTools`, or an empty catalog fails
  generation before any output is written. This is required
  even without H-convention metadata. The S rules check it structurally on
  Node; workerd runs focused cases for native fetch, streams, Web Crypto,
  request lifetimes and provider bytes. Provider registration does not require
  characterization snapshots or harness enrollment.

## Evidence (E)

| Name                             | Holds                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| `evidence/openapi.json`          | The OpenAPI pin: `url`, `revision`, `digest`, optional `latest`, `options`, `vendored`       |
| `evidence/openapi.document.json` | The reviewed document for `vendored: true` pins without a deterministic Discovery conversion |
| `evidence/value-safety.json`     | Candidates written by `providers:spec`; never edit                                           |
| `evidence/pages/`                | `recording.json` and the public pages a drift parser reads offline                           |
| `evidence/review.md`             | Contributor narrative: verdict reasons, gaps, documentation-derived facts                    |

Supplemental vendored contracts use a simple `<slug>.json` pin and a sibling
`<slug>.document.json` in the provider's `evidence/` directory. An `endpoints`
check names the pin with `specification.pin`; both files are hashed in
`generated.evidence`. Slugs use lowercase letters, digits and hyphens, start
with a letter, and cannot be `openapi` or `value-safety`; paths, dots and
reserved primary evidence names are refused. The pin requires https `url`
and `documentation`, `vendored: true`, and the exact document `digest`.
The checker reads that document offline from this provider's evidence only,
checks its digest, and never fetches the pin's URL. Keep dataset semantics
that the envelope does not describe in a separate manual check.

Google indexes explicitly construct `OperationIndex` with
`pathMatching: "uri-template"` for decoded literal precedence and embedded
action parameters. Omit this option for existing providers: exact literal
matching and its refusal ordering remain the default. Matching mode is part
of an opt-in index's discovery cursor binding.
`googleClient` and `googleHatchBinding` reject other matching modes at
construction. Pass that same index to the binding; a hatch refuses a binding
constructed for another index. Google bindings also reject encoded unreserved
characters and encoded action separators before dispatch.
`googleClient(connection, index)` always requires an index. Each product's hatch uses
`googleHatchBinding(connection, { index, review })` with the same connection
and index as the hatch; the provider-standard suite checks actual hatch
construction through every Google product fixture, through the kit.

Google Discovery conversions declare `discovery: { pin: "discovery.json",
format: "google-discovery-v1", summaries?: { [methodId]: summary } }` on the
vendored OpenAPI pin. Retain exact official bytes in
`evidence/discovery.document.json`, with their supplemental `discovery.json`
pin. The primary pin repeats that source URL, revision and digest. Generation
and offline freshness derive the OpenAPI document in memory with
`normalizeDiscovery` from `scripts/google-discovery.mjs`, serialized with
two-space indentation and a terminal newline for its digest. Do not retain
`openapi.document.json` for these pins. Both paths refuse changed original
bytes or a mismatched primary pin; the generated module separately records
the conversion's digest, so normalizer or summary changes make it stale.
This supersedes Decision 0011's retained-conversion requirement for Discovery.
Frozen measurements read the provider-owned original and validate it against
`test/fixtures/google-discovery/manifest.json`. A pin move fails these checks
by design. In the same reviewed PR, re-measure and update the product's
manifest entry and the Forms #1009 drift-check digests when applicable, or
retire the measurement. Never update those baselines independently of a pin
move. No live URL is an immutable revision; archived bytes and SHA-256 establish the pin.
Use `options.formats: true` to retain parameter formats,
`options.numericBounds: true` for numeric bounds, and `options.requestGraph: true` to retain a complete referenced request
schema for details, independently of the bounded compact admission checker.
Execution still requires reviewed literal operation verdicts and independent
batch-kind guards. Compiler availability does not migrate a product.
Use `options.deprecations: true` to retain structured deprecation facts in
compact details. `options.allSuccessResponses: true` opts into response fields
from every JSON 2xx; absent keeps the first-success contract, including for
existing Cloudflare indexes. Review any provider regeneration separately.
Discovery method-specific required annotations become specialized input graphs;
flat-path parameter aliases must match the template variables exactly. Live
Discovery drift compares sorted-key JSON and revision, while archived original
bytes remain verified against their raw SHA-256. Bounds present only in prose
still need product-owned reviewed guards; do not infer them from arbitrary text.

For a vendor with several public OpenAPI documents, `evidence/openapi.json`
may instead declare `{ revision, documents: [{ pin, prefix }], options? }`.
Each `pin` names one supplemental sibling pin/document; each literal `prefix`
matches that document's one HTTPS server path, and all servers share an origin.
Do not invent a combined public URL. The compiler namespaces local component
references, prefixes paths and rejects collisions before `buildOperationIndex`.
It derives source and document digests from the retained evidence; generation
and freshness need no scratch files. A composition moves only by review, never
`--record` or `--file`. Keep product version and endpoint drift checks as well.

Nothing else goes in `evidence/`. Never fetch credentials or call operational
tools to capture evidence.

## `drift.json` (D)

Humans write sources, reasons, and dates; tools write lists and digests.

- `version: 2` and `provider: "<name>"`.
- `generated` (`operations` from the definition's `kit.operations`, the kit's
  `manifest(vendor)`; one `sha256` per `evidence/` pin, document and candidates file) is
  written by `providers:generate`. Never edit it: `check:providers-generated`
  fails a hand edit, and evidence bytes that moved since the last run. Tools
  own the whole file's formatting (two-space JSON, `generated` after
  `provider`); the formatter skips it.
- `checks` keep the types `scripts/drift-check.mjs` knows. A `manual` check
  needs an https `source`, a one-paragraph `reason` (why it cannot be
  automated, and what to compare), and `lastVerified` (`YYYY-MM-DD`).
  `evidence` holds facts only (URLs, digests, counts, names); narrative goes
  to `evidence/review.md`.
- No hand-kept lists: no `reviewed` names, and `endpoints` and
  `versioned-endpoints` rows are `{ operation, page?, specRevision, deprecated?, contract }`,
  keyed by an `operation` from `generated.operations`, with digests and `deprecated` written by
  `providers:check --record` in that spelling. ReadMe operation pages name
  their `page` on each row, not in `specification.pages`. A manifest
  operation no row records is an `operation-unrecorded` finding for the
  provider, with or without an endpoint check. To add one, write its row
  without `contract`: `providers:generate` accepts a row awaiting its digest,
  `providers:check --record --provider <name>` writes it, and the standard
  suite refuses a committed row without one.
- A record must also be one `providers:check` can read:
  `scripts/drift-validate.mjs` is the one offline validator, shared by
  `providers:check`, `providers:generate` and the standard suite, which
  report what it rejects as `D3: providers:check rejects …`.
- Very large shared/recursive OpenAPI contracts may declare
  `specification.contractAlgorithm: "ref-graph-v1"` before their initial endpoint
  recording. It hashes the full canonical reference graph with strongly connected
  cycles as units, rather than expanding it exponentially. Keep existing endpoint
  digests on the default inline algorithm; switching an established baseline is
  a separately reviewed evidence change.
- `providers:check` reports each manual check last verified more than 180
  days ago as `manual-stale`. No test fails as the calendar moves.

## The guide (G)

The rendered guide is the heading, the connection context `index.ts` passes to
`ProviderContext.usageGuide`, `SKILL.md`'s body, the generated
`## Conventions`, then deployment instructions. That renderer is the only one.

`SKILL.md` frontmatter is JSON with exactly `name` and `instructionsHeading`.
The body starts at `##` and holds only what an agent needs and no schema
carries:

- the domain model and identity joins, including which identifier is
  human-readable and which is an id;
- vendor semantics: units, time zones, consistency, what a status means;
- required sequences;
- disqualifiers no refusal enforces: if misuse already gets a typed refusal or
  hits an absent operation before any side effect, leave it out;
- result reduction advice where the domain requires it.

Keep these out of it:

- **operator setup** (imports, options, credentials, scopes, allowlists,
  admission sizing) → the provider's `## <display name>` section in
  `documentation/providers.md`;
- **generic paging, hatch, write, `fields` and withheld-value rules** → the
  schemas, hatch descriptions and error messages that already carry them;
  never restate them. The kit's `cursor`, `page`, `fields` and
  `write_outcome_unknown` text is shared by every provider;
- **connection facts** (purpose, mode, region, account, `sensitiveFields`,
  `readOnly`, excluded products) → context in `index.ts`. A plain string must
  match before two accounts share a guide, so it holds anything about what the
  connection may do or return. Wrap only what identifies an account, such as a
  purpose or id, as `{ account, rule?, text? }`;
- **value-safety internals** → `safety.ts` and `evidence/review.md`;
- anything a schema states, INV ids, and repository paths.

Text that differs by implementation or option goes in unnested
`<!-- when: <key> -->` … `<!-- end -->` blocks, each marker alone on its line.
The definition declares the closed key set and a pure selector,
`blocks: { keys, select(options) }`,
and `usageGuide` renders the selected blocks; `defineProvider` and
`providers:generate` refuse an undeclared key. Never interpolate values into
guide text. The guide leads with the routing fact, keeps its summary within
120 characters after whitespace normalization (JavaScript string length), and never restates a schema (H13).

Write rules a read-only connection cannot use go in a `writes` when-block,
selected with `blocks: { keys: ["writes"], select: (options) => (options.readOnly ? [] : ["writes"]) }`
(QuickBooks defaults to read-only, so it selects on `readOnly === false`). Money
units, account or environment selection, sensitive-data reduction and "absence
does not prove" rules always stay in the unconditional body: they are the
silent-wrong-answer risks no refusal catches.

`providers:generate` appends `## Conventions` to `skill.generated.ts` from the
definition, and only provider-specific facts render: the vendor envelope root
(`kit.hatch.fieldsRoot`); the hatch's tools and nonzero refusal count from
`kit.hatch`; the `idempotencyKey` rule where the provider declares one (checked
against the kit write builders at construction); and the Errors line from
`VendorErrors.meanings` (the code an unknown id fails with, whether it proves
absence, and each documented conflict source). A standard provider must declare
both `idempotencyKey` and `meanings`, even when no line renders for the key.

## The agent-facing surface (S)

- **S1 hatch:** none, or `<prefix>_api_search` (the operation index only),
  `_api_details`, and `_api_read`, plus `_api_write` where the index has write
  verdicts. `_api_write` is always destructive. An optional destructive
  `_api_upload` is separately authored in `tools.ts` and admits only reviewed
  indexed upload operations. Refuse those operations on the JSON hatch and use
  `hatch.named` to point to the upload tool. A data
  search is a named `search_<object>` read. Never `_api_get` or
  `_api_mutate`. Declare it through `defineApiProvider`'s `hatch` (the kit's
  `src/http/hatch.ts`, with 0014's discovery budgets); a vendor without a
  pinned OpenAPI document derives its index with `vendorIndex`, declaring
  request contracts with `form()`, `Summary` annotations and lenient success
  schemas. Name the authored tool serving an operation in `named`.
- **S2 paging:** a paged `list_*` or `search_*` takes `limit` and `cursor`; a
  page is `{ hasMore, nextCursor?, total? }`. Never `page`, `perPage`,
  `page_size`, `offset`, `start_cursor`, or `maxRows`.
- **S3 envelope:** lists return `{ items, page }`; gets return the projected
  record; hatch calls return `{ status, data, page? }`. Size cuts are
  reported as `truncated: string[]` (dot paths).
- **S4 errors:** the closed taxonomy and the write-outcome rules of 0010 B.3
  and #902, from the kit's `VendorErrors`. Reviewed bounded body-fact and
  allowlisted-header rules run before the vendor status table and fallback
  defaults (Google revision-guarded batchUpdate 400 precondition and Stripe
  429 lock_timeout are `conflict`). An ambiguous served write is non-retryable and requires reconciliation.
  See [architecture’s write-outcome contract](../../../documentation/architecture.md) for direct keyed calls.
  Declare each value-keyed body rule's closed public values in `factVocabulary`,
  sharing constants with the rule so classification survives sent-secret
  redaction while diagnostic facts and text stay redacted. Declare
  each numeric classifier or retry source through `numericFacts` with an exact
  body path or lowercase header, a review and its integer/delay format; name
  the standard Retry-After fact `retryAfterMs`. `headers` values over 128 characters
  stay invisible unless a reviewed `maxHeaderChars` admits them; rules parse such a
  value strictly and repeat only a checked name, and a send's `context` carries
  provider-confined values such as a bound repository for wording. Rules receive parsed bounded
  numbers from before redaction; wording receives only redacted sources. Enable
  `inBandRefusals` only when a result hook needs the whole response's declared
  facts to classify a refusal on a successful response.
- **S5 `fields`:** every named read and `_api_read`/`_api_write` take
  `fields`, dot paths that only narrow.
- **S6 privacy:** no `raw` or any argument that widens what value safety or
  the privacy projection drops. A sensitive set is controlled only by the
  deployment's `sensitiveFields: "drop" | "return"` option.
- **S7 route names:** never spell a meta-tool name in provider code, and
  never splice a tool name into a sentence other surfaces share. Choose whole
  phrases from `RoutePhrases` in `src/agent-routes.ts`: `routePhrases(ctx)`
  where a `ConnectorContext` is in hand, `routePhrases(yield* Routes)` inside a
  call's Effect (an `authenticate` program), `routePhrases(routes)` with the
  `routes` argument of a vendor table's `words(detail, routes)`, and
  `routeDescription((phrases) => ...)` for a static schema description, whose
  meta text is the default. Branch on `phrases.program`, undefined on a native
  pool without programs, rather than describing a program it cannot run.
  Comments, `SKILL.md`, `eval/` wiring and generated files may name tools.
- **A1 argument refusals:** a tool's own argument checks (those its input
  Schema cannot express) report every problem in one `invalid_args`. Declare
  them in the tool's `check(args, problems)`, never as throws inside `run`:
  record each problem with `problems.add(path, expected, received?)`, stating
  the actual bound, allowed values or selector shape in `expected`. A refusal
  holds only schema-declared names, fixed text and JSON types: never a
  submitted string or key, so a path names declared properties and indices
  (`<key>` for any other key) and a rejected selector or `fields` entry is
  described by its shape. The kit attaches the schema's synthesized example; a
  tool whose schema cannot describe its arguments, such as a hatch, passes a
  withheld reason instead. `fieldsIssues` records every bad `fields` path. The
  standard probes every tool taking `fields` with two bad paths and requires
  both findings, no request, an example and no echoed entry; its sentinel
  sweep (A2) sends a unique string as every value, key, map key, array item
  and `fields` entry of every authored tool through `call_tool`,
  `call_destructive_tool` and `execute_code` and requires it never returns.

Names stay snake_case `verb_object`, with the safety class as the verb (H2),
and H1–H14 otherwise apply. Recover omitted data through a wider projection or
S1's hatch within the same privacy boundary. Hatch reads use explicit reviewed
verdicts, including read-only POST; writes remain destructive regardless of
method. Projection/truncation, confinement and the safety split still apply.

## Sent-secret text safety (INV-5)

Redact downstream values before cutting, trimming, collapsing whitespace,
normalizing, or extracting text from them. Use `redactSentSecrets(ctx, …)` from
`src/sent-secrets.ts`; Workspace products use `clampText(ctx, …)` for bounded
fields. Redact a joined text value before deriving titles, summaries, previews,
or other copies. The kit's failure mapper and `result` hook receive a
redacted body; preserve that ordering in vendor hooks.

Text read only up to a bound, or that the vendor stopped listing, takes
`redactBoundedRead(ctx, …)` on the original text. It merges complete matches
and unfinished-tail matches before replacing anything, including one-unit
prefixes. Shared-prefix tails can therefore be conservatively withheld.
Protect every representation, including raw branches. If extraction's source
changed under redaction, return the marker rather than extracting from it.
Bind paging cursors to the redacted representation when offsets count its
units, even when the vendor also supplies a revision. A cursor an agent decodes
holds downstream values only redacted: pass each vendor token or id through
`redactSentSecrets(ctx, …)` before placing it, a value it only compares through
a digest, and encode the claims with `encodeForAgent(ctx, json, { url: true,
claims: true })`. Every string in the claims is checked under payload rules, so
one placed raw withholds the cursor; keep Connecta's own counts as numbers.

The output boundary matches whole forms and every eight-unit run across adjacent
leaves, so it cannot see a value split into pieces shorter than eight with other
fields between them, as rich-text runs or styled text runs are. Match such a
lane by completeness. For a complete lane, call
`requestSentSecrets(ctx).parts(pieces)` before copying and write each returned
piece back. If the read stopped inside the lane, join the original pieces, apply
`redactBoundedRead(ctx, joinedText)`, and derive every returned representation
of the lane from that sanitized text. Return binary content as
`{ format: "base64", content }` (or MCP `blob`/`data`) so the boundary decodes it;
never base64-encode bytes into another field.

## Value safety

Value safety is required for every API provider at runtime. Providers using the
pinned-schema candidate workflow keep the reviewed table in `safety.ts`, candidates
in `evidence/value-safety.json`, acknowledged absences in the table’s `absent`
field, and probes in `provider.safety.node.test.ts`. Other providers declare
canonical indexed safety and focused behavioral probes, with a documented global
review only where the design permits unindexed paths.

No response may return a credential or a stored secret value unless a
reviewed named tool exists to return it (architecture, "Value safety for REST
vendors"). For the pinned-schema candidate workflow, follow these steps:

1. Set `options.valueSafety` in the OpenAPI pin, `evidence/openapi.json` (`true`, or
   `{ "operationWords": "<regex>" }` for a vendor's own secret families,
   `{ "expansions": false }` for an API that answers ids unless expanded,
   `{ "dataRoot": "result" }` for an envelope) so `providers:spec` writes the
   candidates from `scripts/value-safety.mjs`. Never edit the candidates file
   by hand. Rerun `pnpm run providers:spec --provider <name>` after every table edit.
   Append `--file <path>` only for a single non-vendored, non-composed pin
   with a local copy of the pinned bytes. The command checks each reviewed path
   against the pinned response schema and stamps the ones that resolve. A path
   the schema lacks fails it; fix the path, or, for a shared verdict or a
   field the schema leaves undeclared, acknowledge it in the table's
   `absent: { reason, operations?, resources? }`, keyed like the table. A
   vendor that publishes no JSON document pins its published bytes with
   `vendored: true` and keeps the reviewed JSON conversion in
   `evidence/openapi.document.json`, except deterministic Discovery conversions
   derived from their pinned originals as described above. `providers:spec`
   compiles these retained documents offline, and the pin moves only by review,
   never by `--record`. The generated
   index states that document's digest, so `check:providers-generated` reads
   it as stale once the document changes: rerun `providers:spec`.
2. Write the table with the shared `refuse`, `redact`, and `safe` helpers
   from `../_shared/rest/value-safety.ts`: one verdict per candidate, each with
   a reason, `fields` for names reviewed once across the API, and, when
   objects carry a type discriminator and can be expanded into other
   responses, `resources` rules that follow each object wherever it appears.
   A rule returns a URL verbatim only under a `guest` condition (deny by
   default) that lists every binding field `providers:spec` derives from the
   schema. Prefer refusing whole secret families (minting, rotation,
   decrypted values, login and onboarding links) and route legitimate needs
   to value-safe named tools. Every flagged response field needs a redact
   path, a `keep`, a reviewed `urls` entry, or a field review. Wrap a verdict
   in `vendorErrors()` only when a review shows its errors cannot echo a
   stored secret.
3. Review free-text response fields for embedded vendor-minted signed URLs
   against the pinned spec. Record `none found`, `reviewed paths`, or
   `global` beside the table, naming the reviewed fields and any missing
   evidence. Use `embeddedUrls` with reviewed operation/resource paths for
   generic credential-named URL parameters in diagnostics, and global
   signing-name defense. Preserve ordinary code/key/token URLs in
   customer/operator data, including whole URL strings. Use
   `withholdEmbeddedUrlsIn` before mapping vendor errors and cover named
   transports before projection/truncation. Enforce `refuseWithheldLinks` on
   every write path and `refuseWithheldUpload` on decoded upload
   bytes/multipart parts, before any dispatch. Inspect documented
   vendor-decoded base64 JSON fields with `refuseWithheldBase64` too.
   Admission traverses JSON keys and values iteratively within the host's
   accepted request size, without separate depth or node-count ceilings.
   Base64 decoding is single-pass and bounded by the field's encoded length
   and any documented operation value limit. Refuse malformed encodings and
   cyclic direct arguments. Embedded-URL operation keys must exist in the
   pinned index; the shared review harness guards this. Do not allow agents
   to store withheld destinations. Record exact reviewed paths and evidence,
   false positives and binary/base64 exclusions. Generic hosted MCP
   connections do not inherit vendored API safety rules.
4. Build the reviewed engine with `valueSafety(TABLE, () => index)`. Set the
   kit’s `safety` callback to return `{ reviewed: restSafety(engine, index),
   sensitiveFields }`, using `restSafety` from `src/http/safety.ts`. The adapter
   resolves the canonical operation and applies the table’s error withholding
   before named tools or hatch projections read the result.
5. Run `describeValueSafety` from `test/fixtures/value-safety.ts` in the
   safety suite with the verdict counts, a connector, a vendor-shaped error
   body, the absences, and examples for conditional resource rules, plus
   independent behavioral regressions for secret families the review found,
   expansions and events included. Reuse surviving public-edge journeys and
   safety probes; do not duplicate the table in expected catalog/schema matrices.

## Hatch admission and paging

1. Use the standard hatch's withheld-scalar admission. Hatch request paths, query keys/values and
   bodies reject whole `[redacted]` values (including decoded spellings) and
   withheld links with `invalid_args` before dispatch; paths and queries reject
   any containment. Longer prose may mention the marker. Kit write builders
   apply whole-value/link admission to named-write arguments; typed kit requests
   also check actual path/query inputs. Bodies composed later from internal reads
   are not rescanned as a whole. Do not add a provider opt-out or
   claim this admission for arbitrary non-kit tools or encoded bytes.
   Bound discovery cursors authenticate their payload with the root store's
   lazy compare-and-set signing key, bind the connection/personal owner and an
   index content hash, and validate
   offsets and piece boundaries. Use the same store for successive calls;
   never supply a process-local key or log signing material. Error meanings
   and declared kit codes must pass runtime ConnectorCallErrorCode membership
   at construction. Fold regression cases into existing kit/hatch/standard rows.
2. A hatch over a compiled REST pin declares response fields in its index
   (`OpenApiData.fields`) before `fields` can narrow it; operations without a
   declared response refuse `fields`.
   `providers:spec` emits shared, bounded response paths independently of
   request-depth shrinking; rerun `providers:generate` afterward and measure
   index and bundle growth without moving the pin. Review metadata changes
   for their effect on the published surface.
3. Opt paged hatch reads into `hatch.pages` by indexed operation. Select a
   declared adapter from `src/http/hatch-paging.ts`, or supply one with the
   vendor's exact cursor parameter, location, decoder and continuation rule.
   Preserve paging metadata through the result hook; adapters read safe data
   before `fields` selection. The hatch returns bound `nextCursor` bytes in
   `{ hasMore, nextCursor?, param, in }` and decodes them before dispatch.
   By default, callers pass `page.nextCursor` in `query[page.param]` or
   `body[page.param]`, according to `page.in`. With `pageCursor: "argument"`,
   callers pass it as top-level `cursor` and omit raw paging anchors. In that
   mode, `param` and `in` name the restored vendor parameter. Continue only when
   `nextCursor` is present. When `hasMore` is true and `nextCursor` is absent,
   report the result as incomplete.
   Preserve the cursor value's scalar type, canonicalize nested argument key
   order, and refuse redacted cursor values before minting and after decoding.
   Request only required protocol headers. Link adapters extract a cursor
   from a confined URL without following it. Cover last pages, malformed
   metadata, binding to the original call and credential echoes with fixture
   vendors before switching a maintained provider's surface.

## Transport and authentication

- Every maintained API provider uses the kit. A finite authored surface may
  omit the hatch. Any hatch uses the reviewed operation index. Shared
  REST call shapes and pinned-schema conversion live in
  `src/providers/_shared/rest/kit.ts`; use those shared implementations. Rejected hosted selectors remain
  construction guards pointing to generic `remoteMcp()` connections.
- For a compiled OpenAPI index, pin the vendor's document in `evidence/openapi.json`, compile
  `openapi.generated.ts` with `pnpm run providers:spec --provider <name>`,
  and record its digest in `drift.json`. Shrink details (depth, descriptions,
  long enums; for very large documents `operationIds: false`,
  `pathParams: "typed"`, and an `opBudget`) before accepting a larger bundle.
  `providers:spec` prints the largest operation. Use `--record` only when
  deliberately accepting a new ordinary, non-vendored, non-composed pin;
  vendored and composed pins move by review of their retained evidence. For
  hand-authored endpoint contracts, follow S1 under [The agent-facing surface](#the-agent-facing-surface-s)
  and use `vendorIndex`.
- Before sending a sequential auxiliary request inside an admitted tool call,
  await `chargeConnectorCall(ctx)` from `src/call-admission-context.ts` and
  propagate its refusal. It charges the enclosing call's admission partition
  and rolling budget while keeping its concurrency slot, and does nothing
  outside registry invocation. Keep any narrower provider limits.
- Writes use the owned transport and kit write capacity. Connecta never
  automatically resends a dispatched write.
- An ambiguous write answered 401 stays unknown and keeps its auth handoff
  while unrenewed. Declare `authBeforeExecution` on the active `VendorErrors` only
  where the vendor's documentation says it authenticates a request before
  acting on it: cite the page and its words in `evidence` and in the
  provider's `evidence/review.md`, list needed headers in its reviewed allowlist,
  and use only status, those headers, and canonical operation method and template
  in `matches`. Prove the refusal versus an ambiguous committed write through
  an existing outcome journey or focused vendor fault probe. Do not copy a
  provider declaration into a source-scanned exemption list. Without such a page, leave it out.
- A provider that renews its credential after a 401 (a login, a refresh, a
  minted token) records it with `renewedAfterUnauthorized(request, sent,
  fresh)`: the one request that 401 answered (`refusalRequest(error)` after
  a guarded mapper throws an authorization refusal), the credential it sent, and the renewed one. Never mark
  any other request, and a renewal that hands back the sent credential
  renewed nothing. A provider only records these facts; it never decides a
  write's 401 itself. `settleWrite` does, once per call.

## Definition and behavior

These hold on every path.

- Declare the closed option shape with `optionsOf<Options>()`; there is no
  per-provider classification override option. Supply `name`, `title`,
  `kind: "api"`, `skill`, `options`, `create` (or the kit's equivalents), and
  reviewed `bundle` facts (`baselineGzip`, optional `note`). The optional
  `readme` field is the display name in the README inventory and the
  provider's `documentation/providers.md` heading. Bundle baselines are
  review facts, reported and never capped, and stay out of `drift.json`.
- Require a non-empty purpose. Refuse structural mistakes at construction
  (INV-11), naming the provider and connector id.
- API tools annotate reads and writes explicitly (on the kit, through the
  builders), declare output schemas, confine transport, and fail with
  `ConnectorCallError`. Do not infer safety from names or HTTP methods. Keep
  secret-bearing configuration out of `describe()`.

## Derived lists

Run `pnpm run providers:generate`. Folder discovery derives provider exports,
Knip entries, bundle membership and baselines, packed smoke fixtures, portable
convention imports, the bounded README inventory, a missing setup section's
skeleton, the eval registrations, `skill.generated.ts` with its Conventions,
and `drift.json`'s `generated` block. It refuses D and G
violations in every provider before writing anything, using the shared checks
in `test/provider-standard.ts`. Do not
hand-edit generated membership lists. Knip generation owns provider entrypoints;
explicit fixture entrypoints used by dynamic generator hooks remain intact. Run it again after `providers:spec`, so
the evidence digests follow the files.

`pnpm run check:providers-generated` compares expected outputs without
writing. Adding a folder must require no central provider list edit. Public
export names and non-provider entries must remain unchanged.

## Eval wiring

Give a new provider its stateful fake, tasks and deployment wiring in its own
`eval/` folder; [eval/README.md](../../../eval/README.md#provider-local-eval-wiring)
and the contract in `eval/support/provider-eval.ts` define each export
(`evalFake`, `evalTasks`, `evalDeploy`). `providers:generate` registers them
with the world, saved grading inputs, Node and workerd compositions, the task
index, grading, `eval:outcomes`, the gateway control and, for provider-local smoke enrollment, a `node-<name>`
smoke target. For provider-local smoke enrollment, a `worker-<name>` target is
added only when both `smoke.worker` and `eval/worker.ts` exist. Do not edit those shared eval files for a new
provider. The fake routes its own credentials through
`eval/fakes/transport.ts` (`routeFakeVendor`) and records ledger calls under
`service: "<name>"`. Granola is the reference; providers whose eval wiring
predates the layout stay hand-wired in `eval/` until they move.

Never enroll a provider suite in `WORKERS_SUITES` (`vitest.config.ts`) for
fetch, stream, timer or Web Crypto parity; generation does not touch that list.
Only a suite that needs real Workers bindings or isolates qualifies, by a
deliberate hand edit.

A new provider touches these files outside its folder:

- Hand-written: its `.changes/` fragment, and the setup prose of its
  `## <display name>` section in `documentation/providers.md`.
  `providers:generate` appends a skeleton (heading and construction import)
  when the section is missing; G7 fails until the setup replaces its marker.
- Generated by `providers:generate`, never hand-edited: `package.json`
  exports, `knip.jsonc`, `scripts/bundle-budget.json`, `README.md`,
  `documentation/providers.md` (inventory and skeleton),
  `test/providers.generated.ts`, `scripts/provider-smoke.generated.mjs`, and
  `eval/{fakes,tasks,deploy}/providers.generated.ts`.

## Verification

Run provider-local tests, `test/provider-standard.node.test.ts`, conventions,
registry, purity and package-boundary suites on Node. Reuse the existing
stateful fake vendors, deployment adapters and outcome tasks for affected
behavior; `pnpm run eval:outcomes` checks representative real workflows, and
`pnpm run eval:smoke --targets node-<name>` runs a configured Node smoke
journey. A provider-local `worker-<name>` target exists only when both
`smoke.worker` and `eval/worker.ts` exist. Hand-wired targets such as
`worker-quickbooks` and the shared journeys are listed in
[eval/README.md](../../../eval/README.md).
Follow [AGENTS.md](../../../AGENTS.md#tests) for Node/workerd selection and
focused-probe conventions.

`pnpm run providers:check` reads public API contracts only. Parser failures are
provider-local findings; report them alongside API drift and standing manual
reviews. Never fetch credentials, call operational tools, file issues, or
silently accept a new baseline. Recording endpoint evidence is explicit.

Follow [AGENTS.md](../../../AGENTS.md#verification) for local, release and
advisory workflow checks, and its [conventions](../../../AGENTS.md#conventions)
and [agent policy](../../../AGENTS.md#agent-policy) for fragments and review.
