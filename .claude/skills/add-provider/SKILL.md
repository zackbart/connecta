---
name: add-provider
description: Add or change a maintained connecta provider (a vendor API under src/providers/), write its agent guide, review the vendor contract and value safety, or review vendor contract drift with providers:check.
---

# Add or change a maintained provider

Read `PRINCIPLES.md`, `ARCHITECTURE.md` (Providers)
and `documentation/providers.md`. Copy the shape of a reference provider:
Granola (`src/providers/granola/`) for a vendor with a published OpenAPI
document, Tithe.ly (`src/providers/tithely/`) for one without. The commands
below state each layout, evidence, drift, guide and surface rule with its fix:
run them early and follow their messages.

Maintained providers wrap vendor HTTP APIs only. A vendor's hosted MCP server is
a deployment's generic `remoteMcp()` entry, never a provider.

## Order of work

1. Review the vendor contract before writing tools (see
   [Vendor review](#vendor-review)).
2. Create `src/providers/<name>/` with `index.ts` (one `defineApiProvider` from
   `src/http/provider.ts`), `api.ts`, `tools.ts`, the guide `SKILL.md` (see
   [The provider guide](#the-provider-guide)), `drift.json`, `fixtures.ts` and
   `provider.test.ts`, then run `pnpm run providers:generate`. It names missing
   files and definition problems, writes `skill.generated.ts`, every derived
   list and `drift.json`'s `generated` block, and refuses drift and guide
   problems before writing anything. Never hand-edit what it writes. From here
   on, run
   `pnpm exec vitest run --config vitest.config.node.ts test/provider-standard.node.test.ts test/provider-conventions.test.ts`
   and `pnpm run typecheck` after each step.
3. With an OpenAPI document, pin it in `evidence/openapi.json` (pin options are
   documented at the top of `scripts/generate-openapi.mjs`) and run
   `pnpm run providers:spec --provider <name>`. Use `--record` only to accept a
   new ordinary pin deliberately. `providers:spec` prints the largest
   operation: shrink details before accepting a larger bundle. Without one,
   declare the index with `vendorIndex`.
4. Declare value safety. With a pin, set `options.valueSafety`, write the
   reviewed table in `safety.ts` and rerun `providers:spec` after every table
   edit until it passes. With `vendorIndex`, return the reviewed safety from the
   definition's `safety` (Tithe.ly's `tithelySafety`) and cover it with
   behavioral probes. A finite set of named tools may omit the hatch.
5. Replace the generated skeleton of the provider's `## <display name>` section
   in `documentation/providers.md` with its operator setup.
6. Add one `{ "operation": "<METHOD /path>" }` row per operation in
   `drift.json`'s `generated.operations` to an `endpoints` check, then fill
   their contracts with `pnpm run providers:check --record --provider <name>`.
   A `manual` check's `reason` says why the comparison cannot be automated and
   what a reviewer compares.
7. Put a tool's own argument checks (what its input schema cannot express) in
   its `check(args, problems)`, recording every problem with
   `problems.add(path, expected)`, never as throws inside `run`. An
   `_api_upload` tool admits only reviewed indexed upload operations: refuse
   those operations on the JSON hatch and name the upload tool for them in
   `hatch.named`. Before sending an auxiliary request inside an admitted tool call, await
   `chargeConnectorCall(ctx)` from `src/call-admission-context.ts` and
   propagate its refusal.
8. Cover the provider's workflows in its `eval/` folder
   ([provider-local eval wiring](../../../eval/README.md#provider-local-eval-wiring)):
   grade independent fake state, physical requests, final answers, identity
   and secrecy, and prove no-op and fabricated answers fail. Add focused vendor
   fault probes to `provider.test.ts`, not characterization goldens.
9. Run the provider's own suites, `test/provider-standard.node.test.ts`,
   `test/provider-conventions.test.ts`, `pnpm run check:static`,
   `pnpm run eval:outcomes` and `pnpm run eval:smoke --targets node-<name>`.
10. Add a `.changes/` fragment ([AGENTS.md](../../../AGENTS.md#conventions)).
    For a breaking tool, argument, envelope or guide change, map the old shape
    to the new one in the fragment and update the installed migration
    instructions.

## The provider guide

The provider's `SKILL.md` body is what an agent reads before calling its tools.
It holds only what an agent needs and no schema carries:

- the domain model and identity joins, including which identifier is
  human-readable and which is an id;
- vendor semantics: units, time zones, consistency, what a status means;
- required sequences;
- disqualifiers no refusal enforces: if misuse already gets a typed refusal or
  reaches an absent operation before any side effect, leave it out;
- result reduction advice where the domain requires it.

Keep these out of it:

- operator setup (options, credentials, scopes, allowlists, admission sizing):
  `documentation/providers.md`;
- generic paging, hatch, write, `fields` and withheld-value rules: the kit's
  schemas, descriptions and errors already carry them for every provider;
- connection facts (purpose, mode, region, account, `sensitiveFields`,
  `readOnly`, excluded products): the context `index.ts` passes to
  `ProviderContext.usageGuide`. Two accounts share a guide only when the plain
  strings match, so wrap only what identifies an account, such as a purpose or
  id, as `{ account, rule?, text? }`;
- value-safety internals: `safety.ts` and its tests;
- anything a schema states, INV ids and repository paths.

Lead with the routing fact. Rules a read-only connection cannot use go in a
`writes` when-block selected by `blocks: { keys: ["writes"], select }` in the
definition. Money units, account or environment selection, sensitive-data
reduction and "absence does not prove" rules stay in the unconditional body:
they are the silent wrong answers no refusal catches.

## Vendor review

These verdicts need the vendor's documentation and a reviewer; no check can
decide them. Keep each verdict's reason beside it in code (`safety.ts`, the
`VendorErrors` declaration). The optional `evidence/review.md` holds only
vendor documentation links, vendor facts no pin, drift check or test shows,
and media-audit reproduction commands.

- **Classification.** Annotate every read and write explicitly. Never infer
  safety from a tool name or an HTTP method: a read-only POST is a reviewed read
  verdict, and a write is destructive whatever its method.
- **`publicIdentifierHeaders`.** Declare a header only when the vendor's
  contract shows it names the account rather than proving it, and cite that
  contract. A header's name is never evidence.
- **`authBeforeExecution`.** Declare it on the active `VendorErrors` only where
  the vendor's documentation says it authenticates a request before acting on
  it. Cite the page and its words in the declaration's `evidence`, list the
  headers it reads in `headers`, and match only on status, those
  headers, and the canonical operation method and template. Prove the refusal
  against an ambiguous committed write through an outcome journey or a vendor
  fault probe. Without such a page, leave it out.
- **Value safety.** No response returns a credential or stored secret unless a
  reviewed named tool exists to return it. Give each candidate in
  `evidence/value-safety.json` one verdict with a reason, using `refuse`,
  `redact` and `safe` from `src/providers/_shared/rest/value-safety.ts`.
  Prefer refusing whole secret families (minting, rotation, decrypted values,
  login and onboarding links) and route legitimate needs to value-safe named
  tools. Return a URL verbatim only under a `guest` condition. Wrap a verdict in
  `vendorErrors()` only when the review shows its errors cannot echo a stored
  secret. Review free-text response fields for embedded vendor-minted signed
  URLs and record `none found`, `reviewed paths` or `global` beside the table,
  with the fields and any missing evidence. Cover each secret family the review
  found with a behavioral probe in `provider.safety.node.test.ts`, through
  `describeValueSafety` from `test/fixtures/value-safety.ts`.
- **Errors.** Declare `meanings` from the vendor's documentation only: whether
  its not-found code proves absence and each documented source of `conflict`.
  Body-fact, header and numeric classifier rules need a reviewed source each.
- **Hatch paging.** Opt an operation into `hatch.pages` only after fixture
  vendors cover its last page, malformed paging metadata, binding to the
  original call and credential echoes.

## Moving a pin

A vendored, composed or Discovery-derived pin moves only by review of its
retained evidence, never by `--record` or `--file`. A Google Discovery pin
move fails the frozen measurements on purpose: in the same PR, re-measure and
update the product's entry in `test/fixtures/google-discovery/manifest.json`
and the Forms #1009 drift-check digests where they apply, or retire the
measurement. Never update those baselines without a pin move. Switching an
established provider's `specification.contractAlgorithm`, or regenerating an
index with new pin options, is a separately reviewed evidence change: measure
index and bundle growth and review the effect on the published surface.

## `providers:check`

`pnpm run providers:check` reads public API contracts only. Report parser
failures as provider-local findings alongside API drift and standing manual
reviews. Never fetch credentials, call operational tools or file issues, and
never accept a new baseline silently: recording endpoint evidence is an
explicit `--record` in a reviewed PR. A manual check's `lastVerified` moves
only when someone actually compared the source.
